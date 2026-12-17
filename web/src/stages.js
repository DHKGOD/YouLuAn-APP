// 第一段在設定半徑，後面兩段留出辨識與反應的空間，距離取最近 5 公尺。
// 距離太短時後段會重疊（10 公尺時都變 5 公尺而永遠不播），自動減少段數。
export const usableStages = (stages, radius) => radius < 20 ? 1 : radius < 40 ? Math.min(stages, 2) : stages

export function stageAt(range, {stages, distanceMeters}) {
  const n = usableStages(stages, distanceMeters)
  const limit = ratio => Math.max(10, Math.round(distanceMeters * ratio / 5) * 5)
  if (n === 3 && range <= limit(.25)) return 3
  if (n > 1 && range <= limit(n === 2 ? .42 : .58)) return 2
  return 1
}

export function startZone(road, range, now, prefs, x = 0, y = 0) {
  const norm = Math.max(1, range)
  return { road, next: stageAt(range, prefs) + 1, minimum: range, lastRange: range,
    x: x / norm, y: y / norm, last: now, exits: 0, sample: -1 }
}

// 越過後要連續兩筆遠離，掉頭、平行路段或原地漂移不算通過。
export function advance(zone, {range, ahead, accuracy, speed, now, sample, approaching}, prefs) {
  if (sample <= zone.sample) return
  if (zone.sample >= 0 && sample - zone.sample > 15000) return 'reset'
  zone.sample = sample
  if (range > prefs.distanceMeters + 60) return 'reset'
  if (accuracy > 20) { zone.exits = 0; return }
  zone.minimum = Math.min(zone.minimum, range)
  const away = range - zone.minimum >= Math.max(10, accuracy * 1.3)
  zone.exits = zone.minimum <= 18 && ahead < -Math.max(10, accuracy) && away ? zone.exits + 1 : 0
  if (now - zone.last < 3500) return
  if (zone.exits >= 2) return 'pass'
  const step = stageAt(range, prefs)
  if (step < zone.next || !approaching || ahead < 0 || range > zone.minimum + 1 ||
      zone.lastRange - range < Math.max(8, Math.min(20, accuracy * 1.5)) ||
      range < Math.max(6, speed * 1.6, accuracy)) return
  zone.lastRange = range
  zone.last = now
  zone.next = step + 1
  return 'warn'
}
