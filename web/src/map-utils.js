// 地圖共用：MapLibre 向量底圖（OpenFreeMap，免金鑰）＋ Leaflet 標記；依深淺色切換樣式
import L from 'leaflet'
import { isWebsite } from './api.js'
import { icon } from './icons.js'
import 'leaflet/dist/leaflet.css'
import 'maplibre-gl/dist/maplibre-gl.css'
import * as maplibregl from 'maplibre-gl'
import '@maplibre/maplibre-gl-leaflet'

import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url'

// MapLibre 6 的解析圖磚 worker 是獨立檔案，由 Vite 複製到 assets 後告訴 MapLibre 位置
maplibregl.setWorkerUrl(maplibreWorkerUrl)
window.maplibregl = maplibregl // maplibre-gl-leaflet 需要全域變數

// OpenFreeMap：開源、免金鑰的向量圖磚（資料來自 OpenStreetMap）。Liberty 風格接近 Google 地圖
const STYLE = {
  light: 'https://tiles.openfreemap.org/styles/liberty',
  dark: 'https://tiles.openfreemap.org/styles/dark',
}
const ATTR =
  '<a href="https://openfreemap.org" target="_blank">OpenFreeMap</a> © <a href="https://www.openstreetmap.org/copyright" target="_blank">OpenStreetMap</a>'

// 地名優先顯示繁體中文
const ZH_NAME = ['coalesce', ['get', 'name:zh-Hant'], ['get', 'name:zh-TW'], ['get', 'name']] // 台灣的 name 本身就是繁體

export function isDark() {
  const t = document.documentElement.dataset.theme
  if (t === 'dark') return true
  if (t === 'light') return false
  return matchMedia('(prefers-color-scheme: dark)').matches
}

function localizeLabels(gl) {
  for (const layer of gl.getStyle()?.layers || []) {
    if (layer.type === 'symbol' && layer.layout?.['text-field']) {
      try {
        gl.setLayoutProperty(layer.id, 'text-field', ZH_NAME)
      } catch {
        /* 部分圖層不支援 */
      }
    }
  }
}

/** 建立地圖（向量底圖），並自動跟隨深淺色模式切換樣式 */
export function createMap(container, opts = {}) {
  const map = L.map(container, { zoomControl: false, attributionControl: true, ...opts })
  map.attributionControl?.setPrefix(false)
  if (isWebsite()) {
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      referrerPolicy: 'origin', // 底圖只收到網站網域，不帶私人路徑。
      attribution: '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap</a>',
      maxZoom: 19,
    }).addTo(map)
    return map
  }
  const gl = L.maplibreGL({
    style: isDark() ? STYLE.dark : STYLE.light,
    attribution: ATTR,
    interactive: false,
    // 中日韓文字用裝置內建字型繪製，清晰且不必下載字型
    localIdeographFontFamily:
      '"PingFang TC", "Noto Sans TC", "Noto Sans CJK TC", "Microsoft JhengHei", sans-serif',
  }).addTo(map)
  // MapLibre 地圖要等 Leaflet 設好視野（whenReady）後才會建立
  map.whenReady(() => {
    const glMap = gl.getMaplibreMap()
    if (!glMap) return
    glMap.on('style.load', () => localizeLabels(glMap))
    // 網路瞬斷時圖磚來源（TileJSON）或樣式載入失敗會整片空白、不會自己恢復（實機發現）：
    // 自動重新載入樣式，間隔 2、4、8… 秒（最多 30 秒），網路恢復時立刻重試
    let failed = false
    let tries = 0
    let timer = 0
    const reload = () => {
      clearTimeout(timer)
      timer = 0
      if (!failed) return
      failed = false
      glMap.setStyle(isDark() ? STYLE.dark : STYLE.light, { diff: false })
    }
    glMap.on('error', (e) => {
      if (e?.tile) return // 單一圖磚失敗：移動地圖時 MapLibre 會再抓，不必整個重載
      const msg = String(e?.error?.message || e?.error || '')
      const network = e?.error?.status === 0 || /Failed to fetch|NetworkError|AJAXError/i.test(msg)
      if (!network || timer) return
      failed = true
      tries += 1
      timer = setTimeout(reload, Math.min(30000, 2000 * 2 ** Math.min(tries - 1, 4)))
    })
    glMap.on('idle', () => {
      if (!failed) tries = 0
    })
    const onOnline = () => {
      if (failed) reload()
    }
    window.addEventListener('online', onOnline)
    map.on('unload', () => {
      clearTimeout(timer)
      window.removeEventListener('online', onOnline)
    })
  })
  let dark = isDark()
  const apply = () => {
    if (isDark() === dark) return
    dark = isDark()
    gl.getMaplibreMap()?.setStyle(dark ? STYLE.dark : STYLE.light)
  }
  const mq = matchMedia('(prefers-color-scheme: dark)')
  mq.addEventListener?.('change', apply)
  window.addEventListener('themechange', apply)
  map.on('unload', () => {
    mq.removeEventListener?.('change', apply)
    window.removeEventListener('themechange', apply)
  })
  return map
}

/** 危險路口標記（Apple 地圖 POI 風格）：圓形「!」圖示依風險上色，地圖上不放名次數字；選取時放大並顯示路口名稱。 */
export function hotspotIcon(h, rank, selected = false) {
  const size = h.level === 'high' ? 26 : h.level === 'medium' ? 22 : 18
  const label = selected
    ? `<span class="hs-label">${String(h.name).replace(/[<>&]/g, '')}</span>`
    : ''
  return L.divIcon({
    className: '',
    html: `<div class="hs-marker ${h.level}${
      selected ? ' selected' : ''
    }" style="width:${size}px;height:${size}px">
             <div class="core" style="width:${size}px;height:${size}px">!</div>${label}</div>`,
    iconSize: [size, size],
    iconAnchor: [size / 2, size / 2],
  })
}

/** 起點（藍點白圈，像「我的位置」）與終點（紅色圓形圖釘）。 */
export function pinIcon(kind) {
  if (kind === 'start') {
    return L.divIcon({
      className: '',
      html: '<div class="start-dot"></div>',
      iconSize: [20, 20],
      iconAnchor: [10, 10],
    })
  }
  return L.divIcon({
    className: '',
    html: '<div class="end-pin"><span></span></div>',
    iconSize: [30, 38],
    iconAnchor: [15, 36],
  })
}

/** 路線上的時間泡泡（Apple 地圖的「7 分鐘」）。 */
export function routeBubble(text) {
  return L.divIcon({
    className: '',
    html: `<div class="route-bubble">${text}</div>`,
    iconSize: [0, 0],
    iconAnchor: [0, 0],
  })
}

/** 把導航位置留在控制面板外的可見範圍，並保留使用者的縮放。 */
const moving = new WeakSet()
export function followPosition(map, point, { panel, force = false, side = false, zoom = map.getZoom() } = {}) {
  const area = map.getContainer().getBoundingClientRect()
  if (!area.width || !area.height) return

  const size = map.getSize()
  const cover = panel?.getBoundingClientRect()
  // 手機在抽屜上方留空間，橫向大畫面則在側欄右邊留空間。
  const left = side && cover ? Math.max(0, Math.min(cover.right - area.left, size.x - 100)) : 0
  const bottom = !side && cover ? Math.max(100, Math.min(cover.top - area.top, size.y)) : size.y
  const center = L.point((left + size.x) / 2, bottom / 2)
  const position = map.screenPoint?.(point) ?? map.latLngToContainerPoint(point)

  // 藍點在可見區內自由移動，靠近邊緣才把地圖移回中央。
  const x = Math.min(64, (size.x - left) * 0.16)
  const y = Math.min(84, bottom * 0.18)
  if (zoom === map.getZoom()) {
    if (force || position.x < left + x || position.x > size.x - x ||
        position.y < y || position.y > bottom - y) {
      const delta = position.subtract(center)
      const animate = !force && !panel?.classList.contains('walk-panel') && Math.abs(delta.x) < size.x && Math.abs(delta.y) < bottom &&
        !matchMedia('(prefers-reduced-motion: reduce)').matches
      if (animate && moving.has(map)) return
      if (animate) {
        moving.add(map)
        map.once('moveend', () => moving.delete(map))
      }
      map.panBy(map.toMapOffset?.(delta) ?? delta, { animate, duration: 0.32 })
    }
    return
  }
  const offset = L.point(size.x / 2, size.y / 2).subtract(center)
  const target = map.unproject(map.project(point, zoom).add(map.toMapOffset?.(offset) ?? offset), zoom)
  map.setView(target, zoom, { animate: false })
}

export const meIcon = () =>
  L.divIcon({
    className: '',
    html: '<div class="me-dot"></div>',
    iconSize: [20, 20],
    iconAnchor: [10, 10],
  })
export const simulationMarker = (symbol) =>
  L.divIcon({
    className: '',
    html: `<div class="simulation-marker" data-vehicle-icon="${symbol}">${icon(symbol)}</div>`,
    iconSize: [34, 34],
    iconAnchor: [17, 17],
  })

/** 路線（Apple 地圖風格）：淡陰影＋深藍外框＋亮藍中心，比單色線更有「導航」感。 */
export function drawRoute(map, points) {
  const opt = { lineCap: 'round', lineJoin: 'round', interactive: false }
  // 半透明：底下的道路與路名會透出來（使用者回饋：太深像畫上去的線）
  const shadow = L.polyline(points, {
    ...opt,
    color: '#000',
    opacity: 0.06,
    className: 'route-shadow',
  })
  const casing = L.polyline(points, { ...opt, color: '#1d5fd1', opacity: 0.5 })
  const line = L.polyline(points, { ...opt, color: '#4b9dff', opacity: 0.7 })
  // 線寬隨縮放調整，拉近時也不會比道路還寬（使用者回饋：太粗、超出道路）
  const fit = () => {
    const z = map.getZoom()
    const [c, l] = z >= 17 ? [8, 5] : z >= 15 ? [6.5, 4] : [5, 3]
    shadow.setStyle({ weight: c + 4 })
    casing.setStyle({ weight: c })
    line.setStyle({ weight: l })
  }
  fit()
  map.on('zoomend', fit)
  const group = L.featureGroup([shadow, casing, line]).addTo(map)
  // 只裁掉畫面上的已走路線，完整座標仍供偏航、危險路口和重新導航使用。
  group.trim = (point, index) => {
    const rest = point ? [point, ...points.slice(index)] : points
    group.eachLayer(layer => layer.setLatLngs(rest))
  }
  group.on('remove', () => map.off('zoomend', fit))
  return group
}

export { L }
