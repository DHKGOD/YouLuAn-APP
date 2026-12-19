// 背景守護模式（Android 原生外掛 Guardian 的 JS 介面）。網頁版沒有背景定位，提供說明而不報錯。
import { registerPlugin } from '@capacitor/core'
import { App as CapApp } from '@capacitor/app'
import { getServer, isNative } from './api.js'
import { emit } from './store.js'

const Native = registerPlugin('Guardian')

export const guardianState = {
  running: false,
  simulating: false,
  nearest: null,
  nearestM: null,
  lastAlert: '',
  phoneRestore: null,
  hotspots: 0,
}

export function phoneSimulationActive() {
  return guardianState.running && guardianState.simulating && guardianState.source === 'mock-navigation'
}

let mapsLinked = false
export const mapsSimulationLinked = () => mapsLinked && phoneSimulationActive()

export function unlinkMaps() {
  Native.speedOverlay({enabled:false}).catch(() => {})
  mapsLinked = false
  emit('maps-link')
}

// Google 地圖只負責顯示導航，不能重新啟動或停止既有的模擬服務。
let openingMaps = false
export async function showSimulationInMaps() {
  if (openingMaps) return
  openingMaps = true
  try {
    const current = await Native.status()
    if (!current.running || !current.simulating || current.source !== 'mock-navigation')
      throw new Error('手機模擬已結束')
    const {endLat: lat, endLon: lon, mode} = current
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) throw new Error('找不到模擬終點')
    if (!await overlayAllowed()) {
      await requestOverlay()
      throw Error('請允許顯示在其他應用程式上層，再按 Google 地圖開啟調速球')
    }
    const result = await Native.openNavigation({lat, lon, mode, simulation:true})
    if (result.app !== 'google') throw new Error('未開啟 Google 地圖，手機模擬仍在執行')
    mapsLinked = phoneSimulationActive()
    emit('maps-link')
  } finally { openingMaps = false }
}

function updateGuardianState(status) {
  if (Number.isFinite(status?.bubbleMeters) && !document.hidden) {
    document.querySelector('.risk-bubble')?.remove()
    const badge = document.createElement('div')
    badge.className = 'risk-bubble'
    badge.textContent = '⚠ ' + status.bubbleMeters + 'm'
    badge.setAttribute('aria-label', status.bubbleName + '，距離 ' + status.bubbleMeters + ' 公尺')
    document.body.appendChild(badge)
    setTimeout(() => badge.remove(), 6000)
  }
  Object.assign(
    guardianState,
    { running: false, simulating: false, nearest: null, nearestM: null, lat: null, lon: null, source: null, simDist: null, mockPaused: false, phoneRestore: null, fixTime: null },
    status || {}
  )
  if (!phoneSimulationActive()) mapsLinked = false
  emit('guardian', guardianState)
}

export const guardianAvailable = () => isNative()

export async function mockLocationAllowed() {
  return (await Native.mockLocationStatus()).allowed
}

export function openAndroidAppSettings() {
  return Native.openAppSettings()
}

export function requestUsagePermissions() {
  return Native.requestUsagePermissions()
}

export async function backgroundUnrestricted() {
  return (await Native.backgroundStatus()).unrestricted
}

export function openDeveloperSettings() {
  return Native.openDeveloperSettings()
}


export async function initGuardian() {
  if (!isNative()) return
  let revision = 0
  await Native.addListener('guardianStatus', status => {
    revision++
    updateGuardianState(status)
  })
  const refresh = async () => {
    const previous = revision
    const status = await Native.status()
    if (previous === revision) updateGuardianState(status)
  }
  await CapApp.addListener('resume', () => { refresh().catch(() => {}) })
  await refresh()
}

/** 開始守護。simulate 為路線座標時，服務會沿路線模擬移動（展示用，平板沒有 GPS 也能用）。 */
export async function startGuardian({ simulate, simSpeed, mode, routeIds, simHotspots, mockLocation = false } = {}) {
  if (!isNative()) throw new Error('背景守護需要安裝 Android App')
  const options = { routeIds, server: getServer(), mode: mode || 'auto' }
  if (Array.isArray(simHotspots) && simHotspots.length) options.simHotspots = simHotspots
  if (simulate) Object.assign(options, { simulate, simSpeed: simSpeed || 6, mockLocation, source: mockLocation ? 'mock-navigation' : 'guardian' })
  const status = await Native.start(options)
  updateGuardianState({ source: options.source, ...status, simulating: !!simulate })
  return status
}

export async function setRouteFilter(routeIds, hotspots, path) {
  return Native.setRouteFilter({routeIds, hotspots, path})
}

export async function stopGuardian({ force = false } = {}) {
  if (!isNative()) return
  updateGuardianState(await Native.stop({ force }))
}

/** 透過原生導航通道播報（套用 AudioFocus Ducking、1.22x 語速、設定音量與 QUEUE_FLUSH）。 */
export async function nativeSpeak(text, volume) {
  if (!isNative() || !text) return false
  try {
    await Native.speak({ text, ...(Number.isFinite(volume) ? { volume } : {}) })
    return true
  } catch {
    return false
  }
}

/** App 內模擬行走接近危險路口：跳出系統通知＋小球＋震動（網頁版沒有，略過）。 */
export async function walkAlert(h, meters, tip) {
  if (!isNative()) return
  try {
    await Native.walkAlert({
      id: h.id,
      name: h.name,
      level: h.level,
      meters: Math.max(5, Math.round(meters / 5) * 5), // 和背景守護一致：取最近 5 公尺
      accidents: h.filtered_count ?? h.accident_count ?? 0,
      tip,
    })
  } catch {
    /* 沒有通知權限時仍有 App 內紅框與語音 */
  }
}

export function controlSimulation(speed, paused, reverse = false) {
  return Native.controlSimulation({ speed, paused, reverse })
}

/** 導航護航：打開 Google 地圖導航到 dest（{lat, lon}），mode：foot / bike / car。 */
export async function openNavigation(dest, mode, origin) {
  if (mode === 'moto' || mode === 'bike') {
    const params = new URLSearchParams({
      api: '1', destination: `${dest.lat},${dest.lon}`, travelmode: mode === 'moto' ? 'two-wheeler' : 'bicycling',
    })
    if (origin && !origin.here) params.set('origin', `${origin.lat},${origin.lon}`)
    const url = 'https://www.google.com/maps/dir/?' + params
    if (isNative()) return Native.openDirections({ url })
    window.open(url, '_blank', 'noopener')
    return { app: 'web' }
  }
  if (!isNative()) {
    window.open(
      `https://www.google.com/maps/dir/?api=1&destination=${dest.lat},${dest.lon}&travelmode=${
        mode === 'foot' ? 'walking' : mode === 'bike' ? 'two-wheeler' : 'driving'
      }`,
      '_blank'
    )
    return { app: 'web' }
  }
  return Native.openNavigation({ lat: dest.lat, lon: dest.lon, mode })
}

/** 開發者選項顯示用：定位、通知、懸浮視窗權限。 */
export async function guardianPermissions() {
  if (!isNative()) return {}
  const p = await Native.checkPermissions()
  return { ...p, overlay: (await Native.overlayStatus()).allowed }
}

export async function testGuardianAlert() {
  if (!isNative()) throw new Error('通知測試需要安裝 Android App')
  return Native.testAlert()
}

/** 「小球」懸浮提醒需要「顯示在其他應用程式上層」權限（使用者在系統設定頁開啟）。 */
export async function overlayAllowed() {
  if (!isNative()) return false
  return (await Native.overlayStatus()).allowed
}
export async function requestOverlay() {
  if (!isNative()) throw new Error('小球提醒需要安裝 Android App')
  return Native.requestOverlay()
}
