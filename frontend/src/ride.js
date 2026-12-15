// 路線點採 [緯度, 經度]。投影到定位點附近的公尺座標，量到線段而非頂點。
export function distanceToRoute([lat, lon], points) {
  const scale = 111320 * Math.cos(lat * Math.PI / 180)
  let best = Infinity
  for (let i = 1; i < points.length; i++) {
    const [a, b] = points[i - 1], [c, d] = points[i]
    const x = (b - lon) * scale, y = (a - lat) * 111320
    const dx = (d - b) * scale, dy = (c - a) * 111320
    const t = Math.max(0, Math.min(1, -(x * dx + y * dy) / (dx * dx + dy * dy || 1)))
    best = Math.min(best, Math.hypot(x + t * dx, y + t * dy))
  }
  return best
}

const validPoint = p => Array.isArray(p) && Number.isFinite(p[0]) && Math.abs(p[0]) <= 90 &&
  Number.isFinite(p[1]) && Math.abs(p[1]) <= 180

// 突然跳到遠處時等下一筆確認，避免單筆飄移帶走地圖或觸發路口警報。
export function createFixFilter() {
  let previous, candidate
  function plausible(a, b) {
    const seconds = (b.time - a.time) / 1000
    const margin = a.accuracy + b.accuracy + 8
    return distanceToRoute(b.point, [a.point, a.point]) <= margin + 55 * seconds
  }
  return position => {
    const { latitude, longitude, accuracy } = position.coords
    const time = position.timestamp
    const fix = { point: [latitude, longitude], time, accuracy }
    if (!validPoint(fix.point) || !Number.isFinite(time) || !Number.isFinite(accuracy) ||
        accuracy < 0 || accuracy > 60 || Math.abs(Date.now() - time) > 10000) return 'invalid'
    if (previous && time <= previous.time) return 'ignore'
    if (previous && time - previous.time < 10000 && !plausible(previous, fix)) {
      if (!candidate || time <= candidate.time || !plausible(candidate, fix)) {
        candidate = fix
        return 'jump'
      }
    }
    candidate = null
    previous = fix
    return 'ok'
  }
}

export function createRide({ getRoute, request, apply, display, notify }) {
  let latestPoint, startPoint
  let generation = 0, pending = false, retryAt = 0, last = 0, since = null
  function interrupt() {
    since = null
    generation++
    pending = false
  }
  function reset() {
    interrupt()
    last = retryAt = 0
    startPoint = null
  }

  async function update(position) {
    const { latitude, longitude, accuracy } = position.coords
    const point = [latitude, longitude]
    const time = position.timestamp
    if (!validPoint(point) || !Number.isFinite(time) || !Number.isFinite(accuracy) ||
        accuracy < 0 || accuracy > 60 || Math.abs(Date.now() - time) > 10000) return interrupt()
    if (time <= last) return
    if (time - last > 10000) interrupt()
    last = time
    latestPoint = point
    display(point, accuracy)
    const route = getRoute()
    // 精準步行定位可較早發現走錯街口，精度較差時放寬容差。
    const threshold = Math.max(route?.mode === 'foot' ? 25 : 40, accuracy * 2)
    startPoint ??= point
    const moved = distanceToRoute(point, [startPoint, startPoint])
    if (moved < Math.max(10, accuracy) || !route || route.demo || accuracy > 30 || time < retryAt ||
        distanceToRoute(point, route.points) <= threshold ||
        distanceToRoute(point, [[route.end.lat, route.end.lon], [route.end.lat, route.end.lon]]) <= 50)
      return interrupt()

    since ??= time
    if (time - since < 5000 || pending) return
    const run = generation
    const current = () => run === generation && route === getRoute() && Date.now() - last <= 10000
    pending = true
    notify('已偏離路線，正在重新規劃…')
    try {
      const { end, mode } = route
      const result = await request(
        `/api/geo/route?from=${latitude},${longitude}&to=${end.lat},${end.lon}&mode=${mode}`,
        { timeout: 20000 }
      )
      if (!current()) return
      const { points, distance_m, duration_s } = result
      if (!Array.isArray(points) || points.length < 2 || !points.every(validPoint) ||
          !Number.isFinite(distance_m) || distance_m <= 0 || !Number.isFinite(duration_s) || duration_s < 0) throw Error('路線格式錯誤')
      // 路線服務可能把座標配到很遠的道路，或回傳時已經走過原轉角。
      const destination = [end.lat, end.lon]
      if (distanceToRoute(destination, [points.at(-1), points.at(-1)]) > 150 ||
          distanceToRoute(point, [points[0], points[0]]) > 100 ||
          distanceToRoute(latestPoint, points) > Math.max(50, threshold)) {
        throw Error('路線未接上目前位置或目的地')
      }
      apply({
        ...route, name: `目前位置 → ${end.name}`,
        start: { name: '目前位置', lat: latitude, lon: longitude },
        points, distance_m, duration_s,
      })
      notify('已更新路線，正在查詢沿途危險路口')
    } catch {
      if (current()) notify('重新規劃失敗，暫留原路線，持續偏離時會重試')
    } finally {
      if (run === generation) {
        pending = false
        since = null
        retryAt = Date.now() + 20000
      }
    }
  }
  return { update, reset, interrupt }
}
