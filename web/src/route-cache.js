// 單一路線的輕量斷線防護快取：只暫存「當次規劃出的這條路線」的危險路口，
// 不抓全縣市資料，超過 TTL 或結束／重規劃路線即自動清除釋放資源。

const CACHE_KEY = 'youluan_active_route_cache_v1'
export const ROUTE_CACHE_TTL_MS = 45 * 60 * 1000 // 45 分鐘自動過期
const MAX_HOTSPOTS = 250
const MAX_BYTES = 120_000

let memoryCache = null

function roundCoord(value) {
  return Number.isFinite(value) ? Number(value).toFixed(4) : ''
}

export function routeCacheSignature(route, filter = {}) {
  if (!route?.start || !route?.end) return ''
  return [
    roundCoord(route.start.lat),
    roundCoord(route.start.lon),
    roundCoord(route.end.lat),
    roundCoord(route.end.lon),
    route.mode || '',
    filter.weather || 'all',
    filter.period || 'all',
  ].join('|')
}

function slimHotspot(h) {
  return {
    id: h.id,
    name: h.name,
    lat: h.lat,
    lon: h.lon,
    level: h.level,
    filtered_count: h.filtered_count,
    accident_count: h.accident_count,
    along_m: h.along_m,
    distance_to_route_m: h.distance_to_route_m,
    rank: h.rank,
  }
}

function removeStored() {
  try {
    globalThis.localStorage?.removeItem(CACHE_KEY)
  } catch {
    /* 忽略無痕模式等限制 */
  }
}

export function clearRouteCache() {
  memoryCache = null
  removeStored()
}

export function pruneExpiredRouteCache(now = Date.now()) {
  if (memoryCache && now - memoryCache.savedAt > ROUTE_CACHE_TTL_MS) {
    memoryCache = null
  }
  try {
    const raw = globalThis.localStorage?.getItem(CACHE_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed.savedAt !== 'number' || now - parsed.savedAt > ROUTE_CACHE_TTL_MS) {
      removeStored()
    }
  } catch {
    removeStored()
  }
}

export function saveRouteCache(route, hotspots, filter = {}, now = Date.now()) {
  const sig = routeCacheSignature(route, filter)
  if (!sig || !Array.isArray(hotspots)) return false
  const slim = hotspots.slice(0, MAX_HOTSPOTS).map(slimHotspot)
  const entry = { sig, savedAt: now, hotspots: slim }
  memoryCache = entry
  try {
    const serialized = JSON.stringify(entry)
    if (serialized.length <= MAX_BYTES) {
      globalThis.localStorage?.setItem(CACHE_KEY, serialized)
    } else {
      removeStored()
    }
  } catch {
    /* localStorage 滿或不可用時仍保留本次記憶體快取 */
  }
  return true
}

export function loadRouteCache(route, filter = {}, now = Date.now()) {
  const sig = routeCacheSignature(route, filter)
  if (!sig) return null

  if (memoryCache) {
    if (now - memoryCache.savedAt > ROUTE_CACHE_TTL_MS) {
      clearRouteCache()
      return null
    }
    if (memoryCache.sig === sig) return memoryCache.hotspots
  }

  try {
    const raw = globalThis.localStorage?.getItem(CACHE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed.savedAt !== 'number' || !Array.isArray(parsed.hotspots)) {
      removeStored()
      return null
    }
    if (now - parsed.savedAt > ROUTE_CACHE_TTL_MS) {
      clearRouteCache()
      return null
    }
    if (parsed.sig !== sig) return null
    memoryCache = parsed
    return parsed.hotspots
  } catch {
    removeStored()
    return null
  }
}
