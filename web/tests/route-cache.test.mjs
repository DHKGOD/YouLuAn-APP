import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ROUTE_CACHE_TTL_MS,
  clearRouteCache,
  loadRouteCache,
  pruneExpiredRouteCache,
  saveRouteCache,
} from '../src/route-cache.js'

const store = new Map()
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
}

const routeA = {
  start: { lat: 25.04123, lon: 121.45123 },
  end: { lat: 25.05123, lon: 121.46123 },
  mode: 'foot',
}
const routeB = {
  start: { lat: 25.031, lon: 121.441 },
  end: { lat: 25.061, lon: 121.471 },
  mode: 'car',
}
const sampleHotspots = [
  { id: 1, name: '中正路 / 思源路', lat: 25.045, lon: 121.455, level: 'high', filtered_count: 18, accident_count: 25, along_m: 320, distance_to_route_m: 5, rank: 1, extraHeavyField: 'drop-me' },
]

test('saves and loads active route hotspots within TTL and strips extra fields', () => {
  clearRouteCache()
  const t0 = 1_000_000
  assert.equal(saveRouteCache(routeA, sampleHotspots, { weather: 'all', period: 'all' }, t0), true)
  const hit = loadRouteCache(routeA, { weather: 'all', period: 'all' }, t0 + 60_000)
  assert.equal(hit?.length, 1)
  assert.equal(hit[0].id, 1)
  assert.equal('extraHeavyField' in hit[0], false)
})

test('overwrites previous route instead of accumulating multiple routes', () => {
  clearRouteCache()
  const t0 = 1_000_000
  saveRouteCache(routeA, sampleHotspots, {}, t0)
  saveRouteCache(routeB, [{ ...sampleHotspots[0], id: 2 }], {}, t0 + 1000)
  assert.equal(loadRouteCache(routeA, {}, t0 + 2000), null)
  assert.equal(loadRouteCache(routeB, {}, t0 + 2000)?.[0]?.id, 2)
})

test('auto-clears expired cache after TTL and on explicit clear', () => {
  clearRouteCache()
  const t0 = 1_000_000
  saveRouteCache(routeA, sampleHotspots, {}, t0)
  assert.equal(loadRouteCache(routeA, {}, t0 + ROUTE_CACHE_TTL_MS + 1), null)
  assert.equal(store.size, 0)

  saveRouteCache(routeA, sampleHotspots, {}, t0)
  pruneExpiredRouteCache(t0 + ROUTE_CACHE_TTL_MS + 10)
  assert.equal(store.size, 0)

  saveRouteCache(routeA, sampleHotspots, {}, t0)
  clearRouteCache()
  assert.equal(store.size, 0)
  assert.equal(loadRouteCache(routeA, {}, t0 + 10), null)
})
