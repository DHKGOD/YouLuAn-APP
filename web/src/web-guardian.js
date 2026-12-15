import { createFixFilter, createApproach, routeProgress } from './ride.js'
import { api } from './api.js'
import { alertPrefs, levelPasses } from './alerts.js'
import { elderMode } from './family.js'
import { L } from './map-utils.js'
import { LEVEL, toast } from './ui.js'
import { playAlertSound, prepareAlertSound, sameJunction, speak } from './walk.js'

const RISK_PRIORITY = { high: 12, medium: 6, low: 0 }
const SEARCH_RADIUS = 750
const REFRESH_DISTANCE = 120
const MIN_REQUEST_GAP = 5000
const MAX_POSITION_AGE = 10000
const ALERT_COOLDOWN = 10 * 60 * 1000

export function createWebGuardian({ onStatus, onPosition, onOpenReport, getNavigation, onInvalid = () => {} }) {
  let enabled = false
  let watchId = null
  let expiryTimer
  let filter
  let generation = 0
  let approach, watchdog
  let location = null
  let area = null
  let pending = false
  let lastRequest = -Infinity
  let lastAlert = -Infinity
  let lastAlertPoint
  const alerted = new Map()

  const active = (run) => enabled && !document.hidden && generation === run

  function checkHotspots() {
    if (!location || Date.now() - location.timestamp > MAX_POSITION_AGE) return
    const prefs = alertPrefs()
    const threshold = location.path.radius * prefs.distance * (elderMode() ? 1.5 : 1)
    const nav = getNavigation()
    const progress = nav && routeProgress([location.point.lat, location.point.lng], nav.route.points)
    const alongRoute = progress && progress.distance <= 25 && nav.hotspots.length > 0
    if (!alongRoute && (!area || location.point.distanceTo(area.center) + threshold > SEARCH_RADIUS)) return
    const now = Date.now()
    if (lastAlertPoint && (now - lastAlert < 2500 ||
        location.point.distanceTo(lastAlertPoint) < Math.max(8, Math.min(20, location.accuracy * 1.5)))) return
    for (const [id, zone] of alerted) {
      if (location.point.distanceTo(zone.point) > 100) zone.left = true
      if (now - zone.time >= ALERT_COOLDOWN && zone.left)
        alerted.delete(id)
    }
    let closest = null
    let nearest = threshold
    let bestScore = Infinity
    for (const road of alongRoute ? nav.hotspots : area.hotspots) {
      if (alongRoute && (road.distance_to_route_m > 24 ||
          road.along_m < progress.along - 8 || road.along_m > progress.along + threshold)) continue
      if (!levelPasses(road.level, prefs) || alerted.has(road.id) || !location.path.accepts(road)) continue
      const distance = location.point.distanceTo([road.lat, road.lon])
      const score = distance - (RISK_PRIORITY[road.level] ?? 0)
      if (distance <= threshold && score < bestScore &&
          !Array.from(alerted.values()).some(zone => sameJunction(zone.road, road))) {
        closest = road
        nearest = distance
        bestScore = score
      }
    }
    if (!closest) return
    lastAlert = now
    lastAlertPoint = location.point
    alerted.set(closest.id, { time: now, road: closest, point: L.latLng(closest.lat, closest.lon) })
    const meters = Math.max(0, Math.round(nearest / 10) * 10)
    const label = LEVEL[closest.level]?.label || '注意'
    toast(`附近${label}路口・${closest.name}・約 ${meters} 公尺`, {
      icon: 'warningFill', color: 'var(--red)', ms: 6500, onClick: () => onOpenReport(closest),
    })
    if (prefs.sound) playAlertSound()
    if (prefs.voice) speak(`注意，附近約${meters}公尺有${label}路口`)
  }

  async function onLocation(position, run) {
    if (!active(run)) return
    // 部分 WebKit 環境回傳微秒，先統一成毫秒再判斷新舊。
    if (position.timestamp > 1e14) {
      position = { coords: position.coords, timestamp: position.timestamp / 1000 }
    }
    const { latitude, longitude } = position.coords
    const quality = filter(position)
    if (quality === 'ignore' || quality === 'jump') return
    if (quality !== 'ok') {
      clearTimeout(expiryTimer)
      location = null
      onInvalid()
      onStatus('定位精度不足，暫停提醒')
      return
    }
    clearTimeout(expiryTimer)
    expiryTimer = setTimeout(() => {
      if (!active(run)) return
      location = null
      onInvalid()
      onStatus('定位逾時，等候新位置')
    }, Math.max(0, MAX_POSITION_AGE - (Date.now() - position.timestamp)))
    const point = L.latLng(latitude, longitude)
    const first = !location && !area && lastRequest === -Infinity
    location = { point, path: approach(position.coords, position.timestamp), timestamp: position.timestamp, accuracy: Math.ceil(position.coords.accuracy) }
    if (area) showAccuracy()
    onPosition(point, first, position)
    const moved = !area || area.center.distanceTo(point) >= REFRESH_DISTANCE
    const expired = area && Date.now() - area.loadedAt >= 60000
    checkHotspots()
    if (pending || (!moved && !expired) || Date.now() - lastRequest < MIN_REQUEST_GAP) return
    lastRequest = Date.now()
    pending = true
    onStatus('正在查詢附近路口')
    const query = new URLSearchParams({ lat: latitude, lon: longitude, radius: SEARCH_RADIUS, complete: 'true' })
    try {
      const data = await api(`/api/hotspots/near?${query}`, { timeout: 10000 })
      if (!active(run)) return
      area = { center: point, hotspots: data.hotspots, loadedAt: Date.now() }
      if (location) {
        showAccuracy()
        checkHotspots()
      }
    } catch {
      if (active(run)) onStatus('暫時無法查詢路口，稍後重試')
    } finally {
      if (active(run)) pending = false
    }
  }

  function showAccuracy() {
    onStatus(location.accuracy > 35 ? '定位精度不足，暫停提醒' : `前景提醒中・±${location.accuracy} m`)
  }

  function clearLocation() {
    clearInterval(watchdog)
    clearTimeout(expiryTimer)
    generation += 1
    if (watchId !== null) navigator.geolocation.clearWatch(watchId)
    watchId = null
    location = null
    area = null
    pending = false
    lastRequest = -Infinity
  }

  function stop() {
    enabled = false
    clearLocation()
    alerted.clear()
    lastAlert = -Infinity
    lastAlertPoint = null
    onStatus('未開啟')
  }

  function watch() {
    filter = createFixFilter()
    approach = createApproach()
    const run = generation
    onStatus('等候定位')
    // 有些瀏覽器走路時 watchPosition 久未回呼，補抓一次，不重複註冊監聽。
    let refreshing = false
    watchdog = setInterval(() => {
      if (!active(run) || refreshing || (location && Date.now() - location.timestamp < 2500)) return
      refreshing = true
      navigator.geolocation.getCurrentPosition(position => {
        refreshing = false
        onLocation(position, run)
      }, () => { refreshing = false }, { enableHighAccuracy: true, maximumAge: 0, timeout: 4000 })
    }, 1500)
    watchId = navigator.geolocation.watchPosition(
      (position) => onLocation(position, run),
      (error) => {
        if (!active(run)) return
        if (error.code === 1) {
          stop()
          onStatus('請允許網站定位')
        } else if (!location) {
          clearTimeout(expiryTimer)
          location = null
          onInvalid()
          onStatus('等候可用的定位訊號')
        }
      },
      { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 }
    )
  }

  document.addEventListener('visibilitychange', () => {
    if (!enabled) return
    if (document.hidden) {
      clearLocation()
      onStatus('網頁切到背景，提醒暫停')
    } else if (watchId === null) watch()
  })
  window.addEventListener('pagehide', () => {
    if (enabled) stop()
  })

  return {
    recheck: checkHotspots,
    get enabled() { return enabled },
    start(announce = true) {
      if (enabled) return
      if (!window.isSecureContext || !navigator.geolocation) {
        onStatus('此瀏覽器無法定位，仍可瀏覽地圖')
        return
      }
      enabled = true
      if (alertPrefs().sound) prepareAlertSound()
      if (announce && alertPrefs().voice) speak(getNavigation() ? '已開始導航' : '已開啟定位提醒')
      watch()
    },
    stop,
  }
}
