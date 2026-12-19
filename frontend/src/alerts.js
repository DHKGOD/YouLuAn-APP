// 危險路口提醒偏好（設定頁「危險通知」）：App 內模擬行走、背景守護、導航護航共用。
// 存在手機（localStorage），並同步到原生服務（SharedPreferences），App 關掉後背景提醒也照設定。
import { registerPlugin } from '@capacitor/core'
import { isNative } from './api.js'

const guardianPlugin = registerPlugin('Guardian')
const ALERT_PREFS_KEY = 'alertPrefs'

export const ALERT_STYLES = [
  { value: 'bubble', label: '小球' },
  { value: 'banner', label: '通知橫幅' },
  { value: 'none', label: '無' },
]
export const ALERT_LEVELS = [
  { value: 'low', label: '所有危險路口' },
  { value: 'medium', label: '中風險以上' },
  { value: 'high', label: '只有高風險' },
]
// 舊版儲存的是倍數，依原步行基準 60 公尺換算。
function distanceMeters(saved) {
  const value = saved.distanceMeters ?? (saved.distance || 1) * 60
  return Number.isFinite(value) ? Math.max(10, Math.min(100, Math.round(value / 10) * 10)) : 60
}

function voiceVolume(saved) {
  const value = Number(saved.voiceVolume)
  return Number.isFinite(value) ? Math.max(20, Math.min(100, Math.round(value / 10) * 10)) : 100
}

const DEFAULTS = {
  style: 'bubble',
  level: 'low',
  distanceMeters: 60,
  stages: 1,
  voice: true,
  voiceVolume: 100,
  passVoice: true,
  sound: true,
  vibrate: true,
}

export function alertPrefs() {
  try {
    const saved = JSON.parse(localStorage.getItem(ALERT_PREFS_KEY) || '{}') || {}
    const prefs = { ...DEFAULTS, ...saved, distanceMeters: distanceMeters(saved), voiceVolume: voiceVolume(saved) }
    delete prefs.distance
    if (![1, 2, 3].includes(prefs.stages)) prefs.stages = 1
    if (!ALERT_STYLES.some(item => item.value === prefs.style)) prefs.style = DEFAULTS.style
    return prefs
  } catch {
    return { ...DEFAULTS }
  }
}

export async function setAlertPrefs(patch) {
  const preferences = { ...alertPrefs(), ...patch }
  preferences.distanceMeters = distanceMeters(preferences)
  preferences.voiceVolume = voiceVolume(preferences)
  try {
    localStorage.setItem(ALERT_PREFS_KEY, JSON.stringify(preferences))
  } catch {
    /* 不影響使用 */
  }
  window.dispatchEvent(new CustomEvent('alert-prefs', {detail: preferences}))
  await syncAlertPrefs()
  return preferences
}

/** 把偏好送到原生端（App 啟動時也呼叫一次）。 */
export async function syncAlertPrefs() {
  if (!isNative()) return
  try {
    await guardianPlugin.setAlertPrefs(alertPrefs())
  } catch {
    /* 舊版 App 沒有這個方法 */
  }
}

const RANK = { low: 0, medium: 1, high: 2 }
/** 這個等級的路口要不要提醒。 */
export const levelPasses = (level, prefs = alertPrefs()) => {
  const roadLevel = RANK[level] ?? 0
  const minimumLevel = RANK[prefs.level] ?? 0
  return prefs.style !== 'none' && roadLevel >= minimumLevel
}
