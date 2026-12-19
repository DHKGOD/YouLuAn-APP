import { enableRotation } from '../rotation.js'
// 地圖首頁（Apple 地圖版面）：全螢幕地圖、右上角控制鈕、底部抽屜（搜尋列＋天候時段膠囊＋危險路口清單）
import { createRide } from '../ride.js'
import { Geolocation } from '@capacitor/geolocation'
import { api, isWebsite } from '../api.js'
import { clearRouteCache, loadRouteCache, pruneExpiredRouteCache, saveRouteCache } from '../route-cache.js'
import { icon } from '../icons.js'
import { L, createMap, drawRoute, followPosition, hotspotIcon, meIcon, pinIcon, routeBubble } from '../map-utils.js'
import {
  DEMO,
  MODE_LABEL,
  PERIOD_HINT,
  PERIOD_OPTS,
  emit,
  on,
  setMode,
  setRoute,
  state,
} from '../store.js'
import { live, pickWeather } from '../weather.js'
import {
  $,
  $$,
  LEVEL,
  actionSheet,
  disclaimer,
  el,
  emptyState,
  esc,
  fmt,
  haptic,
  skeletonList,
  toast,
  toastError,
} from '../ui.js'
import {
  guardianAvailable,
  guardianState,
  openNavigation,
  overlayAllowed,
  startGuardian,
  stopGuardian,
} from '../guardian.js'
import { openPlanner as showPlanner } from './planner.js'
import { createWebGuardian } from '../web-guardian.js'

const WIDE = '(min-width: 900px) and (orientation: landscape), (min-width: 1100px)'
const BUFFER = { foot: 70, bike: 60, car: 45 }
const MODE_ICON = { foot: 'walk', bike: 'bike', car: 'car' }
const MODE_MPS = { foot: 1.25, bike: 4.5, car: 9 } // 沒有路線時間時用一般速度估算

/** 路線所需時間（「28 分鐘」「1 小時 12 分」）。 */
function routeTime(r) {
  const s = r.duration_s || r.distance_m / (MODE_MPS[r.mode] || 1.25)
  const m = Math.max(1, Math.round(s / 60))
  return m < 60 ? `${m} 分鐘` : `${Math.floor(m / 60)} 小時${m % 60 ? ` ${m % 60} 分` : ''}`
}

/** 路線長度一半的位置（放時間泡泡）。 */
function midpoint(points) {
  const d = (a, b) => Math.hypot(a[0] - b[0], (a[1] - b[1]) * Math.cos((a[0] * Math.PI) / 180))
  const total = points.slice(1).reduce((s, p, i) => s + d(points[i], p), 0)
  let acc = 0
  for (let i = 1; i < points.length; i++) {
    const seg = d(points[i - 1], points[i])
    if (acc + seg >= total / 2) {
      const t = seg ? (total / 2 - acc) / seg : 0
      return [
        points[i - 1][0] + (points[i][0] - points[i - 1][0]) * t,
        points[i - 1][1] + (points[i][1] - points[i - 1][1]) * t,
      ]
    }
    acc += seg
  }
  return points[0]
}

export function mapView({ openReport, startWalk }) {
  const page = el(`
    <section class="page map-page">
      <div id="map"></div>
      <div class="status-scrim"></div>
      <!-- Apple 地圖風格：左上天氣膠囊；抽屜上方左圓鈕、右直式膠囊（跟著抽屜移動） -->
      <button class="wx-pill" data-act="weather" aria-label="天候模式"></button>
      <button class="guardian-pill" data-act="guardian" hidden>
        <span class="g-ic">${icon('shield')}</span>
        <span class="g-text"><b>守護中</b><span class="g-sub"></span></span>
      </button>
      <div class="sheet-clip"><div class="sheet">
        <div class="sheet-ctrls">
          <div class="map-brand" aria-label="有路安"><span class="mb-t">有路安</span></div>
          <div class="fab-capsule">
            <button class="fab" data-act="fit" aria-label="顯示整條路線">${icon('map')}</button>
            <button class="fab" data-act="locate" aria-label="定位到我">${icon('location')}</button>
            <button class="fab fab-guard" data-act="live-location" aria-label="全方位守候" aria-pressed="false">${icon(
              'shield'
            )}</button>
          </div>
        </div>
        <button class="sheet-grabber" aria-label="收合面板"></button>
        <div class="sheet-body">
          <div class="search-field ap-search"><button class="ap-plan" data-act="plan">
            ${icon(
              'search'
            )}<span class="q route-q"></span><span class="ap-mode"></span></button>
            <button class="ap-clear" data-act="explore" aria-label="清除路線，自由瀏覽">
              <span>${icon('xmark')}</span>
            </button>
          </div>
          <div class="ap-sec nav-row"><span class="sec-sum">路線摘要</span>
            <button data-act="navigate" class="nav-start" aria-pressed="false" hidden>開始導航</button>
          </div>
          <div class="ap-card">
            <span class="ap-card-ic">${icon('warningFill')}</span>
            <span class="ap-card-main">
              <span class="ap-card-t"><b class="s-count">–</b> 個危險路口<span class="conn-wrap"><span class="pill conn high" hidden>${icon(
                'warning'
              )}離線</span></span></span>
              <span class="ap-card-s">事故 <b class="s-acc">–</b> 件</span>
            </span>
            <button class="ap-more" data-act="more" aria-label="更多">${icon('ellipsis')}</button>
          </div>
          <div class="ap-sec">快捷</div>
          <div class="ap-quick">
            <button data-act="walk"><span class="qi" style="background:var(--blue)">${icon(
              'walk'
            )}</span><b>模擬導航</b><small class="q-walk">沿路線</small></button>
            <button data-act="guardian"><span class="qi" style="background:var(--teal)">${icon(
              'shield'
            )}</span><b>背景守護</b><small class="q-guard">未開啟</small></button>
            <button data-act="period"><span class="qi" style="background:var(--orange)">${icon(
              'clock'
            )}</span><b>時段</b><small class="q-period">全天</small></button>
          </div>
          <div class="ap-sec sheet-head"><span class="sec-list">路線上的危險路口</span><span class="head-count"></span></div>
          <div class="hs-list">${skeletonList(5)}</div>
        </div>
      </div></div>
    </section>`)

  let webGuardian, resumeLive
  if (isWebsite()) {
    page.querySelectorAll('[data-act="guardian"]').forEach(button => button.remove())
    const quick = $('.ap-quick', page)
    const liveButton = el(`<button data-act="live-location" aria-pressed="false">
      <span class="qi" style="background:var(--teal)">${icon('shield')}</span>
      <b>全方位守候</b><small class="q-live" aria-live="polite">未開啟</small>
    </button>`)
    quick.insertBefore(liveButton, $('[data-act="period"]', quick))
    webGuardian = createWebGuardian({
      getNavigation: () => navigating && state.route ? { route: state.route, hotspots, nearby: keepNearby } : null,
      onStatus(status) {
        renderNearby(status)
        if (!webGuardian.enabled) {
          if (navigating && !resumeLive) setNavigating(false)
          stopTracking()
        }

      },
      onPosition(_point, _first, position) {
        if (map && !document.hidden && !walk) ride.update(position)
      },
      onInvalid: () => stopTracking(false),
      onOpenReport: openReport,
    })
  }
  const mapEl = $('#map', page)
  const sheet = $('.sheet', page)
  let map, routeLayer, pinsLayer, hsLayer, meMarker
  let walk
  let navigating = false
  let keepNearby = false
  const navButton = $('[data-act="navigate"]', page)
  function renderNearby(status = '守候中') {
    const active = webGuardian.enabled && (!navigating || keepNearby)
    $('.q-live', page).textContent = active ? status : '未開啟'
    page.querySelectorAll('[data-act="live-location"]').forEach(b => b.setAttribute('aria-pressed', String(active)))
    $('.fab-guard', page).classList.toggle('on', active)
  }
  function setNavigating(active) {
    navigating = active
    if (!active) restoreRoute()
    renderNearby()
    navButton.textContent = active ? '結束導航' : '開始導航'
    navButton.setAttribute('aria-pressed', String(active))
    if (!active) {
      ride.reset()
      if (snapIdx === MINI) setSnap(PEEK)
    }
  }
  let hotspots = []
  let selected = null
  let loadSeq = 0, moveTimer = 0
  let skipMove = false // 探索模式：點選路口造成的地圖移動不重新查詢
  const markers = new Map()

  /* 底部抽屜上方：路線與模式 */
  function renderHeader() {
    const r = state.route
    page.classList.toggle('exploring', !r)
    navButton.hidden = !r
    if (r) {
      $('.route-q', page).innerHTML = `${esc(r.start.name)} → ${esc(r.end.name)}`
      $('.ap-mode', page).innerHTML = `${icon(MODE_ICON[r.mode] || 'walk')}${fmt.dist(
        r.distance_m
      )}`
    } else {
      $('.route-q', page).innerHTML = '<span class="c-2">搜尋地點或規劃路線</span>'
      $('.ap-mode', page).innerHTML = ''
    }
    $('.nav-row', page).hidden = !r
    $('.ap-card', page).hidden = !r
    $('[data-act="fit"]', page).hidden = !r
    $('.sec-list', page).textContent = r ? '路線上的危險路口' : '附近危險路口'
    $('.q-walk', page).textContent = r ? '沿路線' : '需要路線'
    renderWeatherPill()
    $('.q-period', page).textContent = PERIOD_HINT[state.period]
    $('[data-act="period"] .qi', page).innerHTML = icon(state.period === 'night' ? 'moon' : 'clock')
  }

  /* 左上天氣膠囊（Apple 地圖風格）：氣溫＋天氣；篩選模式不是「全部」時多一個標籤 */
  function renderWeatherPill() {
    const d = live.data
    const w = state.weather
    const rainy = d?.raining || /雨/.test(d?.forecast?.weather || '')
    const ic = rainy || w === 'rain' ? 'rain' : 'sun'
    const temp =
      d?.temperature != null ? `${Math.round(d.temperature)}°` : d?.forecast?.weather || '天氣'
    const tag = state.weatherAuto
      ? `自動・${w === 'rain' ? '雨天' : '晴天'}`
      : w === 'rain'
      ? '雨天模式'
      : w === 'clear'
      ? '晴天模式'
      : ''
    const pill = $('.wx-pill', page)
    pill.className = `wx-pill${rainy ? ' rainy' : ''}${w !== 'all' ? ' filtered on' : ''}${
      w === 'rain' ? ' rain' : ''
    }`
    pill.innerHTML = `<span class="wx-ic">${icon(ic)}</span><span class="wx-t">${esc(temp)}</span>${
      tag ? `<span class="wx-tag">${esc(tag)}</span>` : ''
    }`
  }

  /* 地圖 */
  let accuracyCircle
  let tracking = false, autoRoute = false, lastPoint = null, resumeTimer
  let paused = false, firstFix = true, lastExplore = null
  let lastTrackedAt = 0
  const locateButton = $('[data-act="locate"]', page)
  let motionFrame, lastDrawTime
  // 動畫只控制畫面，警示和偏航判定直接使用原始有效定位。
  function moveDot(point, accuracy) {
    cancelAnimationFrame(motionFrame)
    const from = meMarker?.getLatLng()
    const started = performance.now()
    const gap = started - lastDrawTime
    lastDrawTime = started
    const distance = from?.distanceTo(point)
    const smooth = tracking && distance < 85 && gap < 3000 &&
      !matchMedia('(prefers-reduced-motion: reduce)').matches
    const duration = smooth ? Math.min(850, Math.max(100, gap * 0.9)) : 0
    function draw(now) {
      const t = duration ? Math.min(1, Math.max(0, (now - started) / duration)) : 1
      const pos = t === 1 ? point : [
        from.lat + (point[0] - from.lat) * t,
        from.lng + (point[1] - from.lng) * t,
      ]
      showMyPosition(pos)
      accuracyCircle.setLatLng(pos).setRadius(accuracy)
      if (t < 1) motionFrame = requestAnimationFrame(draw)
    }
    draw(started)
  }

  let latestFix
  function openPlanner() {
    const current = () => tracking && latestFix && Date.now() - latestFix.time < 5000
      ? { ...latestFix.place } : null
    return showPlanner({ navigating, current })
  }

  function trimRoute(point, index) {
    routeLayer?.trim(point, index)
    // 原起點和原估時不再代表剩餘路程。
    const pins = pinsLayer?.getLayers()
    pins?.[0]?.remove()
    pins?.[2]?.remove()
  }
  function restoreRoute() {
    if (!state.route || !routeLayer) return
    routeLayer.trim()
    pinsLayer?.eachLayer(pin => { if (!map.hasLayer(pin)) pin.addTo(map) })
  }

  const ride = createRide({
    progress: p => trimRoute(p.projected, p.index),
    arrive(route, point) {
      if (!navigating || route !== state.route) return
      setRoute(null)
      toast(`已抵達 ${route.end.name}，導航結束`, { ms: 4200 })
    },
    getRoute: () => navigating ? state.route : null,
    request: api,
    notify: message => toast(message, { icon: 'route', color: 'var(--blue)' }),
    apply(route) {
      autoRoute = true
      try { setRoute(route) } finally { autoRoute = false }
    },
    display(point, accuracy, time) {
      if (accuracy <= 30) latestFix = { time, place: {name: '目前位置', here: true, lat: point[0], lon: point[1]} }
      if (!accuracyCircle) {
        accuracyCircle = L.circle(point, {
          radius: accuracy, color: '#007aff', weight: 1, opacity: 0.35,
          fillOpacity: 0.08, interactive: false, className: 'gps-accuracy',
        }).addTo(map)
      }
      moveDot(point, accuracy)
      lastTrackedAt = Date.now()
      tracking = true
      lastPoint = point
      if (!paused) follow()
    },
  })

  function follow(force = false) {
    clearTimeout(resumeTimer)
    paused = false
    if (!tracking || !page.getBoundingClientRect().width || document.hidden) return
    if (walk || page.classList.contains('cover')) return
    if (!state.route) {
      skipMove = !!lastExplore && map.distance(lastExplore, lastPoint) < 150
      if (!skipMove) lastExplore = lastPoint
    }
    followPosition(map, lastPoint, { force: force || firstFix, panel: sheet, side: matchMedia(WIDE).matches, zoom: firstFix ? 17 : map.getZoom() })
    skipMove = false
    firstFix = false
  }

  sheet.addEventListener('transitionend', event => {
    if (event.target === sheet && event.propertyName === 'transform' && tracking && !paused) follow()
  })

  function pauseFollow() {
    if (!tracking) return
    paused = true
    clearTimeout(resumeTimer)
    resumeTimer = setTimeout(() => follow(true), 8000)
  }

  function stopTracking(reset = true) {
    clearTimeout(resumeTimer)
    if (reset) ride.reset()
    else ride.interrupt()
    cancelAnimationFrame(motionFrame)
    accuracyCircle?.remove()
    accuracyCircle = null
    tracking = paused = false
    firstFix = true
    lastPoint = lastExplore = null
    meMarker?.remove()
    meMarker = null
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden && webGuardian?.enabled) stopTracking()
  })

  function initMap() {
    if (map) return
    map = createMap(mapEl, { zoomSnap: 0.25, touchZoom: false, renderer: L.svg({ padding: 1 }) })
    enableRotation(map, pauseFollow)
    map.on('dragstart', () => {
      pauseFollow()
      clearTimeout(resumeTimer)
    })
    map.on('dragend', pauseFollow)
    hsLayer = L.layerGroup().addTo(map)

    // 地圖拉遠時危險點縮成小圓點（像 Apple 地圖），拉近才顯示完整圖示，避免擠成一團
    const zoomClass = () => mapEl.classList.toggle('far', map.getZoom() < 15.5)
    map.on('zoomend', zoomClass)
    zoomClass()
    drawRouteLayer(false)
    // 探索模式：移動或縮放地圖後，重新載入範圍內的危險路口（停下來 0.4 秒後才查，避免一直發請求）
    map.on('moveend', () => {
      if (state.route || walk || mapEl.querySelector('.leaflet-popup')) return
      const c = map.getCenter()
      try {
        localStorage.setItem(
          'exploreView',
          JSON.stringify({ lat: c.lat, lon: c.lng, zoom: map.getZoom() })
        )
      } catch {
        /* 不影響 */
      }
      if (skipMove) {
        skipMove = false
        return
      } // 點選路口時地圖移過去，不要重新整理清單
      clearTimeout(moveTimer)
      moveTimer = setTimeout(load, 400)
    })

    load()
  }

  function drawRouteLayer(animate = true) {
    const r = state.route
    routeLayer?.remove()
    pinsLayer?.remove()
    routeLayer = pinsLayer = null
    if (!r) {
      clearRouteCache()
      // 探索模式：地圖停在原處；剛打開 App 還沒有視野時，回到上次瀏覽的位置（沒有就用 Demo 起點附近）
      if (!map._loaded) {
        let v = null
        try {
          v = JSON.parse(localStorage.getItem('exploreView') || 'null')
        } catch {
          /* 用預設 */
        }
        if (v?.lat && v?.lon) map.setView([v.lat, v.lon], v.zoom || 15, { animate: false })
        else map.setView([DEMO.start.lat, DEMO.start.lon], 15, { animate: false })
      }
      return
    }
    routeLayer = drawRoute(map, r.points)
    pinsLayer = L.layerGroup([
      L.marker([r.start.lat, r.start.lon], {
        icon: pinIcon('start'),
        zIndexOffset: 500,
        interactive: false,
      }),
      L.marker([r.end.lat, r.end.lon], {
        icon: pinIcon('end'),
        zIndexOffset: 500,
        interactive: false,
      }),
      L.marker(midpoint(r.points), {
        icon: routeBubble(routeTime(r)),
        zIndexOffset: -200,
        interactive: false,
      }),
    ]).addTo(map)
    if (!autoRoute && !navigating) fitRoute(false)
  }

  function fitRoute(animate = true) {
    pauseFollow()
    // 下方留白＝抽屜目前蓋住的高度（手機尺寸不同，不寫死）；右邊留給直式膠囊，終點不被蓋住
    // （用抽屜的目標段位計算，不用目前位置：抽屜可能正在滑動動畫中）
    const mapH = mapEl.getBoundingClientRect().height
    const visible =
      sheet.getBoundingClientRect().height -
      snaps()[snapIdx] +
      (mapH - sheet.parentElement.getBoundingClientRect().height) +
      8
    const bottom =
      visible > 60 && visible < mapH - 120 ? Math.round(visible + 20) : Math.round(mapH * 0.45)
    const pad = matchMedia(WIDE).matches
      ? { paddingTopLeft: [440, 60], paddingBottomRight: [80, 60] }
      : { paddingTopLeft: [30, 76], paddingBottomRight: [74, bottom] }
    if (routeLayer) map.northUp()
    if (routeLayer) map.fitBounds(L.latLngBounds(state.route.points), { ...pad, animate, maxZoom: 17 })
  }

  /** 探索模式查詢範圍：地圖中心、到角落的距離（最多 5 公里）；太遠時不查，請使用者放大。 */
  const EXPLORE_MIN_ZOOM = 12.5
  function exploreQuery() {
    const c = map.getCenter()
    const radius = Math.round(
      Math.min(5000, Math.max(300, map.distance(c, map.getBounds().getNorthEast())))
    )
    return { lat: c.lat, lon: c.lng, radius, tooFar: map.getZoom() < EXPLORE_MIN_ZOOM }
  }

  pruneExpiredRouteCache()
  window.addEventListener('online', () => {
    if (state.route) load()
  })

  /* 載入沿途危險路口 */
  let listFor // 目前清單對應的路線（探索模式為 null）
  async function load() {
    renderHeader()
    const my = ++loadSeq
    const listEl = $('.hs-list', page)
    // 平移地圖時保留舊清單並調淡，只有第一次或換路線才顯示骨架，避免整片閃爍。
    if (hotspots.length && listFor === (state.route || null)) listEl.style.opacity = '.55'
    else listEl.innerHTML = skeletonList(5)
    try {
      const r = state.route
      let res
      if (r) {
        const filtered = state.weather !== 'all' || state.period !== 'all'
        res = await api('/api/hotspots/route', {
          method: 'POST',
          timeout: 30000,
          body: {
            points: r.points,
            buffer_m: BUFFER[r.mode] || 70,
            weather: state.weather,
            period: state.period,
            min_accidents: filtered ? 1 : 3,
          },
        })
      } else {
        // 探索模式：地圖範圍內事故最多的路口（最多 120 處，避免標記太密）
        if (!map) return
        const q = exploreQuery()
        if (q.tooFar) {
          hotspots = []
          drawHotspots()

          $('.hs-list', page).innerHTML = emptyState(
            'search',
            '放大地圖看危險路口',
            '範圍太大時不顯示，拉近到街區就會出現'
          )
          return
        }
        const qs = new URLSearchParams({
          lat: q.lat.toFixed(5),
          lon: q.lon.toFixed(5),
          radius: q.radius,
          weather: state.weather,
          period: state.period,
          limit: 120,
        })
        res = await api(`/api/hotspots/near?${qs}`, { timeout: 30000 })
      }
      if (my !== loadSeq) return // 已有較新的請求
      hotspots = res.hotspots.map((h, i) => ({ ...h, rank: i + 1 }))
      if (state.route) saveRouteCache(state.route, hotspots, { weather: state.weather, period: state.period })
      emit('route-hotspots', hotspots)
      renderList()
      drawHotspots()
      if (navigating) webGuardian?.recheck()

      listFor = state.route || null
      listEl.style.opacity = ''
      setConn(true)
    } catch (e) {
      if (my !== loadSeq) return
      listEl.style.opacity = ''
      const r = state.route
      const cached = r ? loadRouteCache(r, { weather: state.weather, period: state.period }) : null
      if (r && cached) {
        hotspots = cached
        if (typeof syncRouteFilter === 'function') syncRouteFilter()
        emit('route-hotspots', hotspots)
        renderList()
        drawHotspots()
        listFor = r
        setConn(false, '離線・沿用路線快取')
        return
      }
      setConn(false)
      $('.hs-list', page).innerHTML = emptyState(
        'wifi',
        '無法連線到伺服器',
        e.message,
        '<button class="btn btn-tinted btn-small" data-retry style="margin-top:14px">重試</button>'
      )
    }
  }

  function setConn(ok, label = '離線') {
    // 只在連不上伺服器時提示；事故資料是歷史統計，不標「即時」以免誤會成即時路況
    const c = $('.conn', page)
    c.hidden = ok
    c.className = 'pill conn high'
    c.innerHTML = `${icon('warning')}${label}`
  }

  function drawHotspots() {
    hsLayer.clearLayers()
    markers.clear()
    selected = hotspots.find(h => h.id === selected?.id) || null
    hotspots.forEach((h) => {
      const m = L.marker([h.lat, h.lon], {
        icon: hotspotIcon(h, h.rank),
        zIndexOffset: h.level === 'high' ? 300 : 100,
      })
      m.on('click', () => select(h, true))
      m.addTo(hsLayer)
      markers.set(h.id, m)
    })
    $('.s-count', page).textContent = hotspots.length
    $('.head-count', page).textContent = hotspots.length
    $('.s-acc', page).textContent = fmt.n(hotspots.reduce((s, h) => s + h.filtered_count, 0))
  }

  function renderList() {
    const list = $('.hs-list', page)
    if (!hotspots.length) {
      list.innerHTML = state.route
        ? emptyState('checkCircle', '這個模式下沒有危險路口', '換個天候或時段看看')
        : emptyState('checkCircle', '這個範圍沒有危險路口', '移動地圖看看其他地方')
      return
    }
    list.innerHTML = `<div class="list">${hotspots
      .map(
        (h) => `
      <button class="cell tappable hs-cell" data-id="${h.id}" style="--sep-inset:62px">
        <span class="rank ${h.level}">${h.rank}</span>
        <span class="cell-main">
          <span class="cell-title" style="display:block">${esc(h.name)}</span>
          <span class="cell-sub" style="display:block">${
          state.route ? `距離 ${fmt.dist(h.along_m)}` : esc(h.district || '')
        }</span>
        </span>
        <span class="hs-count"><span class="num">${
          h.filtered_count
        }</span><small>件事故</small></span>
        <span class="chev">${icon('chevronRight')}</span>
      </button>`
      )
      .join('')}</div>`
  }

  page.addEventListener('click', async (e) => {
    if (e.target.closest('[data-retry]')) return load()
    const cell = e.target.closest('.hs-cell')
    if (cell) {
      const h = hotspots.find((x) => x.id === +cell.dataset.id)
      if (!h) return
      if (selected?.id === h.id) openReport(h)
      else select(h, false)
      return
    }
    const act = e.target.closest('[data-act]')?.dataset.act
    if (act === 'locate') {
      if (tracking && Date.now() - lastTrackedAt < 5000) {
        follow(true)
        return toast('已回到目前位置')
      }
      return locate()
    }
    if (navButton.disabled && ['navigate','toggle-live'].includes(act)) return
    if (!act) return
    if (act === 'plan') return openPlanner()
    if (act === 'guardian') return guardianMenu()
    if (act === 'navigate' && webGuardian && state.route) {
      if (navigating) return endNavigation()
      if (walk) return toast('請先停止模擬導航')
      keepNearby = webGuardian.enabled
      setNavigating(true)
      if (!keepNearby) webGuardian.start()
      else follow(true)
      if (webGuardian.enabled) setSnap(MINI)
      return
    }
    if (act === 'live-location' && webGuardian) {
      if (navigating) {
        keepNearby = !keepNearby
        renderNearby()
        return webGuardian.recheck()
      }
      if (webGuardian.enabled) return webGuardian.stop()
      if (document.querySelector('.walk-panel')) return toast('請先停止模擬導航')
      webGuardian.start()
      return
    }
    if (act === 'explore') {
      setRoute(null)
      toast('已清除路線：移動地圖看範圍內的危險路口', {
        icon: 'map',
        color: 'var(--blue)',
        ms: 3000,
      })
      return
    }
    if (act === 'weather') return pickWeather()
    if (act === 'more') {
      const r = state.route
      const v = await actionSheet({
        title: r ? `${r.start.name} → ${r.end.name}` : '探索模式',
        options: r
          ? [
              { value: 'plan', label: '更改路線', icon: 'route' },
              { value: 'fit', label: '顯示整條路線', icon: 'map' },
              { value: 'explore', label: '清除路線，自由瀏覽', icon: 'xmark' },
            ]
          : [
              { value: 'plan', label: '規劃路線', icon: 'route' },
            ],
      })
      if (v === 'plan') openPlanner()
      if (v === 'fit' && map) fitRoute()
      if (v === 'explore') setRoute(null)
      return
    }
    if (act === 'period') {
      const v = await actionSheet({
        title: '時段模式',
        message: '依事故發生的時段篩選危險路口',
        value: state.period,
        options: PERIOD_OPTS.map((o) => ({
          value: o.value,
          label: o.value === 'all' ? '全天' : `${o.label}（${PERIOD_HINT[o.value]}）`,
        })),
      })
      if (v && v !== state.period) setMode({ period: v })
      return
    }
    if (!map) return
    if (act === 'fit' && state.route) {
      pauseFollow()
      setSnap(MINI)
      fitRoute()
      return
    }
    if (act === 'walk' && !document.querySelector('.walk-panel')) {
      if (!state.route) {
        toast('先規劃路線，才能沿路線模擬導航', { icon: 'walk', color: 'var(--blue)' })
        return openPlanner()
      }
      beginWalk()
    }
  })

  /** 把某個點移到「抽屜上方可見範圍」的中間（地圖正中央常被浮動抽屜蓋住）。 */
  function focusPoint(ll, zoom) {
    pauseFollow()
    const size = map.getSize()
    const panelTop = sheet.getBoundingClientRect().top - mapEl.getBoundingClientRect().top
    const dy = matchMedia(WIDE).matches || panelTop < 120 ? 0 : Math.max(0, (size.y - panelTop) / 2)
    const target = map.unproject(map.project(ll, zoom).add(map.toMapOffset([0, dy])), zoom)
    if (!state.route) skipMove = true
    map.flyTo(target, zoom, { duration: 0.6 })
  }

  function endNavigation() {
    setNavigating(false)
    if (!keepNearby) webGuardian.stop()
    keepNearby = false
  }

  /** 開始模擬導航；speed 為初始倍速（開發者選項用）。出錯時一定還原畫面，不會卡在「行走中」。 */
  function beginWalk(speed) {
    if (!map || document.querySelector('.walk-panel')) return
    if ((state.route?.points?.length || 0) < 2) {
      toastError('請先規劃一條路線再開始模擬')
      return
    }
    if (navigating) return toast("請先結束導航")
    if (webGuardian?.enabled) {
      resumeLive = true
      webGuardian.stop()
    }
    try {
      map.closePopup()
    } catch {
      /* 地圖動畫中偶爾會丟例外，不影響 */
    }
    cancelAnimationFrame(motionFrame)
    page.classList.add('walking')
    meMarker?.remove()
    try {
      walk = startWalk({
        map,
        hotspots,
        route: state.route,
        speed,
        onStop: endWalk,
        onProgress: trimRoute,
      })
    } catch (e) {
      endWalk()
      document.querySelector('.walk-panel')?.remove()
      toastError(`模擬導航無法開始：${e.message}`)
    }
  }

  function endWalk() {
    walk = null
    restoreRoute()
    page.classList.remove('walking')
    if (resumeLive) {
      resumeLive = null
      webGuardian.start(false)
    }
    if (!meMarker) return
    meMarker.addTo(map)
  }

  function select(h, fromMap) {
    clearTimeout(moveTimer)
    haptic(8)
    if (selected) markers.get(selected.id)?.setIcon(hotspotIcon(selected, selected.rank))
    selected = h
    markers.get(h.id)?.setIcon(hotspotIcon(h, h.rank, true))
    // 在地圖上點路口：抽屜收到最小，彈出的「路口體檢報告」不會被擋住（使用者回饋）
    if (snapIdx !== MINI) setSnap(MINI)
    focusPoint([h.lat, h.lon], Math.max(map.getZoom(), 17))
    L.popup({
      offset: [0, -10],
      closeButton: false,
      autoPan: true,
      autoPanPaddingTopLeft: [16, 80],
      autoPanPaddingBottomRight: [16, navigating ? 195 : 130],
    })
      .setLatLng([h.lat, h.lon])
      .setContent(
        `<div style="min-width:170px"><div style="font-weight:600;font-size:15px">${esc(
          h.name
        )}</div>
        <div style="color:var(--label-2);margin:2px 0 8px">${h.filtered_count} 件事故・${
          LEVEL[h.level].label
        }</div>
        <button class="btn btn-primary btn-small btn-block" data-open="${
          h.id
        }">路口體檢報告</button></div>`
      )
      .openOn(map)
    $$('.hs-cell', page).forEach((c) => {
      c.style.background = +c.dataset.id === h.id ? 'var(--fill)' : ''
    })
  }
  mapEl.addEventListener('click', (e) => {
    const id = e.target.closest('[data-open]')?.dataset.open
    if (id) openReport(hotspots.find((x) => x.id === +id))
  })

  /* 背景守護模式（切到 Google 地圖或滑手機時也會提醒） */
  async function guardianMenu() {
    if (!guardianAvailable()) {
      toast('背景守護需要安裝 Android App；網頁版可用「模擬導航」體驗提醒', {
        icon: 'shield',
        color: 'var(--blue)',
        ms: 4000,
      })
      return
    }
    if (guardianState.running) {
      const v = await actionSheet({
        title: '背景守護中',
        message: guardianState.simulating
          ? '正在沿路線展示模擬'
          : '接近危險路口時會跳出通知並語音提醒',
        options: [{ value: 'stop', label: '停止守護' }],
      })
      if (v === 'stop') {
        await stopGuardian()
        toast('已停止背景守護', { icon: 'shield', color: 'var(--gray)' })
      }
      return
    }
    const v = await actionSheet({
      title: '背景守護模式',
      message:
        '開啟後可以切到 Google 地圖或其他 App：畫面邊緣會有護航小圖示，接近危險路口時跳出提醒、語音與震動',
      // 探索模式沒有路線：只能用 GPS 守護（導航護航與展示模擬都需要路線）
      options: state.route
        ? [
            {
              value: 'nav',
              label: `導航護航（開 Google 地圖到${state.route.end.name}）`,
              icon: 'route',
            },
            { value: 'gps', label: '開始守護（使用 GPS）', icon: 'shield' },
            { value: 'sim', label: '展示：沿目前路線模擬', icon: 'play' },
          ]
        : [{ value: 'gps', label: '開始守護（使用 GPS）', icon: 'shield' }],
    })
    if (!v) return
    try {
      const r = state.route
      if (v === 'gps') await startGuardian()
      else if (v === 'nav') await startGuardian({ mode: r.mode })
      else
        await startGuardian({
          simulate: r.points,
          simSpeed: r.mode === 'car' ? 14 : r.mode === 'bike' ? 6 : 4,
        })
      const overlay = await overlayAllowed()
      if (v === 'nav') {
        toast('護航已開啟，正在打開 Google 地圖導航', {
          icon: 'shield',
          color: 'var(--blue)',
          ms: 3000,
        })
        setTimeout(
          () => openNavigation(r.end, r.mode).catch((e) => toastError(e.message || '無法打開地圖')),
          overlay ? 600 : 2600
        )
      } else {
        toast(
          v === 'gps'
            ? '背景守護已開啟，可以切到其他 App 了'
            : '展示模擬已開始，可以按主畫面鍵切到其他 App 觀看提醒',
          { icon: 'shield', color: 'var(--blue)', ms: 4500 }
        )
      }
      if (!overlay)
        setTimeout(
          () =>
            toast('到「設定」開啟小球懸浮提醒，在 Google 地圖上才看得到護航小圖示', {
              icon: 'sparkles',
              color: '#000',
              ms: 5000,
            }),
          v === 'nav' ? 0 : 1500
        )
    } catch (e) {
      toastError(e.message || '無法開啟守護模式')
    }
  }

  function renderGuardian(g) {
    const pill = $('.guardian-pill', page)
    if (!pill) return
    pill.hidden = !g.running
    $('[data-act="guardian"].fab', page)?.classList.toggle('on', !!g.running)
    $('.q-guard', page).textContent = g.running ? (g.simulating ? '模擬中' : '守護中') : '未開啟'
    if (g.running) {
      $('.g-sub', page).textContent = g.nearest
        ? `最近：${g.nearest}・${fmt.dist(g.nearestM)}`
        : g.simulating
        ? '展示模擬中'
        : '取得位置中…'
    }
  }

  function showMyPosition(point) {
    if (!meMarker) meMarker = L.marker(point, { icon: meIcon(), zIndexOffset: 1000 })
    else meMarker.setLatLng(point)
    if (!page.classList.contains('walking') && !map.hasLayer(meMarker)) meMarker.addTo(map)
  }



  /* 我的位置（裝置不可定位時，仍可查看地圖與模擬導航） */
  let locating = false
  async function locate(quiet = false) {
    if (locating) return toast('正在取得位置…')
    locating = true
    locateButton.setAttribute('aria-busy', 'true')
    if (!quiet) toast('正在取得位置…', { ms: 1200 })
    try {
      const p = await Geolocation.getCurrentPosition({
        enableHighAccuracy: true, timeout: 8000, maximumAge: 2500,
      }).catch(error => {
        if (error.code === 1 || error.code === 'OS-PLUG-GLOC-0003') throw error
        return Geolocation.getCurrentPosition({ enableHighAccuracy: false, timeout: 5000, maximumAge: 8000 })
      })
      if (p.coords.accuracy > 80 && !quiet) toast('目前位置為概略範圍，請到空曠處再試')

      if (tracking) {
        if (Date.now() - lastTrackedAt >= 5000) ride.update(p)
        return follow(true)
      }
      const ll = [p.coords.latitude, p.coords.longitude]
      if (walk || tracking) return
      showMyPosition(ll)
      focusPoint(ll, p.coords.accuracy > 80 ? 15 : 17)
    } catch {
      toastError('無法取得位置，請確認網站有定位權限並開啟 GPS')
    } finally {
      locating = false
      locateButton.removeAttribute('aria-busy')
    }
  }

  /* ---------- 底部抽屜拖曳（四段：最小（只剩搜尋列）／預設／一半／全開） ----------
     觸控用 touch 事件自己處理：未全開時整個抽屜跟著手指走（清單不捲動）；全開時清單可捲動，
     清單已在最上方再往下拉就改成拖抽屜。位移用 requestAnimationFrame 更新，避免卡頓。 */
  const MINI = 0,
    PEEK = 1,
    FULL = 3
  let snapIdx = PEEK
  const body = $('.sheet-body', page)
  // 露出高度依內容量測（Apple 地圖：最小只剩搜尋列；預設到「快捷」那排圓鈕）
  const bottomOf = (sel, fallback) => {
    const f = $(sel, page)
    return f && f.offsetHeight ? f.offsetTop + f.offsetHeight + 14 : fallback
  }
  const snaps = () => {
    const h = sheet.getBoundingClientRect().height
    return [
      Math.max(0, h - bottomOf(navigating ? '.nav-row' : '.ap-search', 76)),
      Math.max(h * 0.46, h - bottomOf('.ap-quick', 300)),
      h * 0.32,
      0,
    ]
  }
  function setSnap(i) {
    snapIdx = i
    $('.sheet-grabber', page).setAttribute('aria-label', i === MINI ? '展開面板' : '收合面板')
    sheet.classList.toggle('full', i === FULL)
    sheet.classList.toggle('mini', i === MINI)
    if (matchMedia(WIDE).matches) {
      sheet.style.transform = ''
      return
    }
    // 地圖分頁被隱藏時抽屜高度量到 0，算出來會變成「全開」而且卡住（實機發現）：先不動，等看得到再套用
    if (!sheet.getBoundingClientRect().height) return
    if (i !== FULL) body.scrollTop = 0
    sheet.style.transform = `translateY(${snaps()[i]}px)`
  }
  // 抽屜從看不到變成看得到（切回地圖分頁、轉向）時，重新套用目前段位
  if ('ResizeObserver' in window) {
    let lastH = 0
    new ResizeObserver(() => {
      const h = sheet.getBoundingClientRect().height
      if (h && h !== lastH && !drag) setSnap(snapIdx)
      lastH = h
    }).observe(sheet)
  }

  let drag = null
  let raf = 0
  const render = () => {
    raf = 0
    if (drag?.moving) sheet.style.transform = `translateY(${drag.cur}px)`
  }
  function dragStart(y, target) {
    if (target.closest('.sheet-ctrls, .ap-clear, .nav-start, input') || matchMedia(WIDE).matches) return
    drag = {
      handle: !!target.closest('.sheet-grabber'),
      y0: y,
      base: snaps()[snapIdx],
      cur: snaps()[snapIdx],
      moving: false,
      decided: false,
      samples: [[performance.now(), y]],
    }
  }
  /** 回傳 true 表示這次移動由抽屜處理（呼叫端要阻止預設捲動）。 */
  function dragMove(y) {
    if (!drag) return false
    const dy = y - drag.y0
    if (!drag.decided) {
      if (Math.abs(dy) < 9) return false
      drag.decided = true
      // 全開時：往上滑、或清單不在最上方 → 交給清單捲動
      if (snapIdx === FULL && !drag.handle && (dy < 0 || body.scrollTop > 0)) {
        drag = null
        return false
      }
      drag.moving = true
      drag.y0 = y // 從這裡開始算，避免一開始跳動
      sheet.classList.add('dragging')
    }
    const s = snaps()
    let cur = drag.base + (y - drag.y0)
    if (cur < 0) cur = cur / 3 // 超過全開時加阻尼
    if (cur > s[MINI]) cur = s[MINI] + (cur - s[MINI]) / 3
    drag.cur = cur
    drag.samples.push([performance.now(), y])
    if (drag.samples.length > 6) drag.samples.shift()
    if (!raf) raf = requestAnimationFrame(render)
    return true
  }
  function dragEnd() {
    if (!drag) return
    const d = drag
    drag = null
    sheet.classList.remove('dragging')
    if (!d.moving) return
    const [t0, y0] = d.samples[0]
    const [t1, y1] = d.samples.at(-1)
    const v = (y1 - y0) / Math.max(1, t1 - t0) // px/ms，正值＝往下
    const s = snaps()
    let i = s.reduce(
      (best, y, j) => (Math.abs(y - d.cur) < Math.abs(s[best] - d.cur) ? j : best),
      0
    )
    const delta = d.cur - d.base
    if (Math.abs(delta) > 26 || Math.abs(v) > 0.4) {
      i = delta > 0 ? Math.min(i, snapIdx - 1) : Math.max(i, snapIdx + 1)
    }
    setSnap(Math.max(MINI, Math.min(FULL, i)))
    // 只忽略本次拖曳合成的 click，新按下的手勢不受影響。
    suppressClick = true
  }
  let suppressClick = false
  sheet.addEventListener('pointerdown', () => { suppressClick = false }, true)
  sheet.addEventListener('click', e => {
    if (suppressClick && e.detail) { e.stopPropagation(); e.preventDefault() }
    suppressClick = false
  }, true)
  // 觸控（手機）
  sheet.addEventListener('touchstart', (e) => dragStart(e.touches[0].clientY, e.target), {
    passive: true,
  })
  sheet.addEventListener(
    'touchmove',
    (e) => {
      if (dragMove(e.touches[0].clientY) && e.cancelable) e.preventDefault()
    },
    { passive: false }
  )
  sheet.addEventListener('touchend', dragEnd)
  sheet.addEventListener('touchcancel', dragEnd)
  // 滑鼠（電腦瀏覽器）
  sheet.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse') dragStart(e.clientY, e.target)
  })
  window.addEventListener('pointermove', (e) => {
    if (e.pointerType === 'mouse') dragMove(e.clientY)
  })
  window.addEventListener('pointerup', (e) => {
    if (e.pointerType === 'mouse') dragEnd()
  })
  // 點把手：最小 ↔ 預設
  $('.sheet-grabber', page).addEventListener('click', () => setSnap(snapIdx === MINI ? PEEK : MINI))
  window.addEventListener('resize', () => setSnap(snapIdx))

  /* 訂閱全域事件 */
  on((type, payload) => {
    if (type === 'mode') {
      renderHeader()
      if (map) load()
    }
    if (type === 'route' && map) {
      clearTimeout(moveTimer)
      map.closePopup()
      if (!payload && navigating) endNavigation()
      walk?.stop()
      if (!autoRoute) ride.reset()
      lastExplore = null
      hotspots = []
      drawHotspots()
      emit('route-hotspots', hotspots)
      for (const selector of ['.s-count', '.s-acc', '.head-count']) $(selector, page).textContent = '–'
      drawRouteLayer()
      load()
      if (!autoRoute) setSnap(navigating ? MINI : PEEK)
    }

    if (type === 'live-weather') renderWeatherPill()
    if (type === 'server-changed' && map) {
      ride.reset()
      load()
    }
    if (type === 'guardian') renderGuardian(payload)
  })

  renderHeader()
  return {
    el: page,
    onShow() {
      requestAnimationFrame(() => {
        initMap()
        map.invalidateSize()
        if (tracking && !paused) follow()
        setSnap(snapIdx)
        if (walk) walk.recenter()
      })
    },
    get map() {
      return map
    },
    get hotspots() {
      return hotspots
    },
    reload: load,
    pauseWalk: () => walk?.pause(),
    beginWalk,
  }
}

export { MODE_LABEL }
