import { startZone, advance, leadMeters } from './stages.js'
import { createFixFilter, createApproach, routeProgress } from './ride.js'
import { api } from './api.js'
import { alertPrefs, levelPasses } from './alerts.js'
import { L } from './map-utils.js'
import { LEVEL, toast } from './ui.js'
import { showRiskBubble, playAlertSound, prepareAlertSound, sameJunction, playVoice, sayDistance, stopVoice } from './walk.js'

const RISK_PRIORITY = { high: 12, medium: 6, low: 0 }
const SEARCH_RADIUS = 750
const REFRESH_DISTANCE = 120
const MIN_REQUEST_GAP = 5000
const MAX_POSITION_AGE = 10000
const ALERT_COOLDOWN = 10 * 60 * 1000
const MIN_ACCIDENTS = 3 // 和地圖／導航一致，只提醒至少 3 件事故的路口
const MAX_RADIUS = 280
// 尊重使用者設定的提醒距離（不再依交通方式自動放大倍數）。
const MODE_FACTOR = { foot: 1, bike: 1, car: 1, moto: 1 }
export function travelMode(nav, speed) {
  if (nav && !nav.nearby && MODE_FACTOR[nav.route?.mode]) return nav.route.mode
  if (!(speed > 0) || speed < 2.5) return 'foot'
  return speed < 8 ? 'bike' : 'car'
}
export const alertRadius = (base, mode) => Math.min(MAX_RADIUS, Math.round(base * (MODE_FACTOR[mode] || 1)))

export function createWebGuardian({ onStatus, onPosition, onOpenReport, getNavigation, onInvalid = () => {} }) {
  let enabled = false
  let watchId = null
  let expiryTimer, approachTimer
  let filter
  let generation = 0
  let approach, watchdog
  let location = null
  let area = null
  let pending = false
  let lastRequest = -Infinity
  let lastAlert = -Infinity
  let zone
  let lastAlertPoint
  let offRoute = false
  const alerted = new Map()

  const active = (run) => enabled && !document.hidden && generation === run

  function checkHotspots(timer = false) {
    clearTimeout(approachTimer)
    if (!location || document.hidden || Date.now() - location.timestamp > 1500) return
    const basePrefs = alertPrefs()
    const nav = getNavigation()
    const baseRadius = alertRadius(basePrefs.distanceMeters, travelMode(nav, location.speed))
    const threshold = Math.min(360, baseRadius + Math.round(leadMeters(location.speed, baseRadius)))
    const prefs = { ...basePrefs, distanceMeters: baseRadius }
    const progress = nav && routeProgress([location.point.lat, location.point.lng], nav.route.points)
    const alongRoute = nav && !nav.nearby
    if (alongRoute && (!progress || progress.distance > 25)) {
      if (!offRoute) {
        offRoute = true
        onStatus('偏離路線，暫停沿路提醒')
      }
      return
    }
    if (offRoute) {
      offRoute = false
      showAccuracy()
    }
    if (!alongRoute && (!area || location.point.distanceTo(area.center) + threshold > SEARCH_RADIUS)) return
    const now = Date.now()
    const offset = road => [(road.lon - location.point.lng) * 111320 * Math.cos(location.point.lat * Math.PI / 180),
      (road.lat - location.point.lat) * 111320]
    const roads = alongRoute ? nav.hotspots : area.hotspots
    if (zone && (!levelPasses(zone.road.level, prefs) || !roads.some(r => r.id === zone.road.id))) zone = null
    if (zone && location.accuracy <= 20)
      zone.minimum = Math.min(zone.minimum, Math.hypot(...offset(zone.road)))
    if (lastAlertPoint && (now - lastAlert < 3000 ||
        location.point.distanceTo(lastAlertPoint) < Math.max(8, Math.min(20, location.accuracy * 1.5)))) return
    for (const [id, zone] of alerted) {
      if (location.point.distanceTo(zone.point) > 100) zone.left = true
      if (now - zone.time >= ALERT_COOLDOWN && zone.left)
        alerted.delete(id)
    }
    let closest = null
    let nearest = threshold
    let bestScore = Infinity, wait = Infinity
    for (const road of roads) {
      if (alongRoute && (road.distance_to_route_m > 24 ||
          road.along_m < progress.along - 8 || road.along_m > progress.along + threshold + 35)) continue
      if (!levelPasses(road.level, prefs) || alerted.has(road.id) || !location.path.accepts(road)) continue
      const candidate = location.path.warning(road, threshold, now)
      if (!candidate || Array.from(alerted.values()).some(zone => sameJunction(zone.road, road))) continue
      if (candidate.wait) wait = Math.min(wait, candidate.wait)
      const distance = candidate.distance
      const score = distance - (RISK_PRIORITY[road.level] ?? 0)
      if (distance <= threshold && score < bestScore) {
        closest = road
        nearest = distance
        bestScore = score
      }
    }
    if (!closest && !timer && Number.isFinite(wait)) {
      approachTimer = setTimeout(() => checkHotspots(true), wait)
    }
    if (closest) {
      const [x, y] = offset(closest)
      zone = startZone(closest, Math.hypot(x, y), now, prefs, x, y, location.speed)
      zone.prefs = prefs
    } else if (zone && !timer) {
      const [x,y] = offset(zone.road)
      const range = Math.hypot(x,y)
      const step = advance(zone, {range, ahead: x * zone.x + y * zone.y,
        accuracy: location.accuracy, speed: location.speed, now, sample: location.timestamp,
        approaching: location.path.accepts(zone.road)}, zone.prefs || prefs)
      if (step === 'warn') {
        closest = zone.road
        nearest = range
      } else if (step === 'pass' || step === 'reset') {
        const next = step === 'pass' && roads.find(road => road.id !== zone.road.id && !sameJunction(road, zone.road) &&
          levelPasses(road.level, prefs) && (alongRoute
            ? road.distance_to_route_m <= 24 && road.along_m >= progress.along - 8 && road.along_m <= progress.along + threshold + 30
            : location.path.accepts(road) && location.point.distanceTo([road.lat, road.lon]) <= threshold + 30))
        if (next && alerted.has(next.id)) {
          // 密集路口：下一個已提醒過，直接接續追蹤，整區通過才說「通過」
          zone = startZone(next, location.point.distanceTo([next.lat, next.lon]), now, prefs, ...offset(next))
          zone.prefs = prefs
        } else {
          if (step === 'pass' && !next && prefs.voice && prefs.passVoice !== false && prefs.style !== 'none') playVoice('pass', '通過')
          zone = null
        }
      }
    }
    if (!closest) return
    lastAlert = now
    lastAlertPoint = location.point
    alerted.set(closest.id, { time: now, road: closest, point: L.latLng(closest.lat, closest.lon) })
    const meters = Math.max(5, Math.round(nearest / 5) * 5)
    const label = LEVEL[closest.level]?.label || '注意'
    if (prefs.style === 'bubble') showRiskBubble(closest, meters, onOpenReport)
    else toast(`附近${label}路口・${closest.name}・約 ${meters} 公尺`, {
      icon: 'warningFill', color: 'var(--red)', ms: 6500, onClick: () => onOpenReport(closest),
    })
    if (prefs.sound) playAlertSound()
    if (prefs.voice) sayDistance(nearest, prefs.sound)
  }

  async function onLocation(position, run) {
    if (!active(run)) return
    // 部分 WebKit 環境回傳微秒，先統一成毫秒再判斷新舊。
    if (position.timestamp > 1e14) {
      position = { coords: position.coords, timestamp: position.timestamp / 1000 }
    }
    const { latitude, longitude } = position.coords
    const quality = filter(position)
    if (quality === 'ignore') return
    clearTimeout(approachTimer)
    if (quality === 'jump') return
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
    location = { point, speed: position.coords.speed || 0, path: approach(position.coords, position.timestamp), timestamp: position.timestamp, accuracy: Math.ceil(position.coords.accuracy) }
    if (area) showAccuracy()
    onPosition(point, first, position)
    if (!active(run)) return
    const moved = !area || area.center.distanceTo(point) >= REFRESH_DISTANCE
    const expired = area && Date.now() - area.loadedAt >= 60000
    checkHotspots()
    if (pending || (!moved && !expired) || Date.now() - lastRequest < MIN_REQUEST_GAP) return
    lastRequest = Date.now()
    pending = true
    onStatus('正在查詢附近路口')
    const query = new URLSearchParams({ lat: latitude, lon: longitude, radius: SEARCH_RADIUS, complete: 'true', min_accidents: MIN_ACCIDENTS })
    try {
      const data = await api(`/api/hotspots/near?${query}`, { timeout: 10000 })
      if (!active(run)) return
      // 舊版後端忽略 min_accidents 時在這裡補過濾。
      const hotspots = (data.hotspots || []).filter(h => (h.accident_count ?? h.filtered_count ?? 0) >= MIN_ACCIDENTS)
      area = { center: point, hotspots, loadedAt: Date.now() }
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
    if (offRoute) return onStatus('偏離路線，暫停沿路提醒')
    if (location.accuracy > 35) return onStatus('定位精度不足，暫停提醒')
    if (area && !area.hotspots.length && !getNavigation())
      return onStatus(`前景提醒中・±${location.accuracy} m・附近沒有危險路口`)
    onStatus(`前景提醒中・±${location.accuracy} m`)
  }

  function clearLocation() {
    zone = null
    stopVoice()
    clearInterval(watchdog)
    clearTimeout(approachTimer)
    clearTimeout(expiryTimer)
    generation += 1
    if (watchId !== null) navigator.geolocation.clearWatch(watchId)
    watchId = null
    location = null
    area = null
    pending = false
    offRoute = false
    lastRequest = -Infinity
  }

  function stop() {
    enabled = false
    clearLocation()
    // 手動停止就清掉去重紀錄：現場重跑同一條路線也會再次提醒。
    alerted.clear()
    lastAlertPoint = null
    lastAlert = -Infinity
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
    }, 2500) // 放寬補抓頻率，減少 iPhone 耗電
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
    recheck: () => checkHotspots(),
    get enabled() { return enabled },
    start(announce = true) {
      if (enabled) return
      if (!window.isSecureContext || !navigator.geolocation) {
        onStatus('此瀏覽器無法定位，仍可瀏覽地圖')
        return
      }
      enabled = true
      if (alertPrefs().sound || alertPrefs().voice) prepareAlertSound()
      if (announce && alertPrefs().voice && alertPrefs().style !== 'none') playVoice(getNavigation() ? 'start' : 'guard', getNavigation() ? '已開始導航' : '已開啟全方位守候')
      watch()
    },
    stop,
  }
}
