// 第一段在設定半徑，後面兩段留出辨識與反應的空間，距離取最近 5 公尺。
// 距離太短時後段會重疊（10 公尺時都變 5 公尺而永遠不播），自動減少段數。
export const SPEECH_LEAD_SECONDS = 0.6
// 短距離（<=40m）只播報 1 次避免吵雜；中距離（45–85m）最多 2 段；長距離（>=90m）才 3 段。
export const usableStages = (stages, radius) => radius <= 40 ? 1 : radius < 90 ? Math.min(stages, 2) : stages

/** 依移動速度與設定距離計算微小語音提前補償：上限 min(15m, max(3m, distanceMeters * 0.3))。 */
export function leadMeters(speed = 0, distanceMeters = 60) {
  if (!(speed > 1.5)) return 0
  const cap = Math.min(15, Math.max(3, distanceMeters * 0.3))
  return Math.min(cap, speed * SPEECH_LEAD_SECONDS)
}

export function stageAt(range, {stages, distanceMeters}, speed = 0) {
  const n = usableStages(stages, distanceMeters)
  const lead = leadMeters(speed, distanceMeters)
  const limit = (ratio, margin) => Math.min(distanceMeters - margin, Math.max(10, Math.round(distanceMeters * ratio / 5) * 5) + lead)
  if (n === 3 && range <= limit(.25, 30)) return 3
  if (n > 1 && range <= limit(n === 2 ? .42 : .58, 15)) return 2
  return 1
}

export function startZone(road, range, now, prefs, x = 0, y = 0, speed = 0) {
  const norm = Math.max(1, range)
  return { road, next: stageAt(range, prefs, speed) + 1, minimum: range, lastRange: range,
    x: x / norm, y: y / norm, last: now, exits: 0, sample: -1 }
}

// 越過路口後即刻觸發「通過」（高速/模擬 1 筆確認、低速防抖 2 筆，且不受冷卻阻擋）；掉頭或原地漂移不算通過。
export function advance(zone, {range, ahead, accuracy, speed, now, sample, approaching}, prefs) {
  if (sample <= zone.sample) return
  if (zone.sample >= 0 && sample - zone.sample > 15000) return 'reset'
  zone.sample = sample
  if (range > prefs.distanceMeters + leadMeters(speed, prefs.distanceMeters) + 60) return 'reset'
  if (accuracy > 20) { zone.exits = 0; return }
  zone.minimum = Math.min(zone.minimum, range)
  const passMargin = speed > 2.2 ? Math.max(4, accuracy * 0.8) : Math.max(5, accuracy)
  const away = range - zone.minimum >= passMargin
  zone.exits = zone.minimum <= 18 && ahead < -passMargin && away ? zone.exits + 1 : 0
  const requiredExits = speed > 2.2 ? 1 : 2
  if (zone.exits >= requiredExits) return 'pass'
  if (now - zone.last < 3000) return
  const step = stageAt(range, prefs, speed)
  if (step < zone.next || !approaching || ahead < 0 || range > zone.minimum + 1 ||
      zone.lastRange - range < Math.max(8, Math.min(20, accuracy * 1.5)) ||
      range < Math.max(6, speed * 1.8, accuracy)) return
  zone.lastRange = range
  zone.last = now
  zone.next = step + 1
  return 'warn'
}
