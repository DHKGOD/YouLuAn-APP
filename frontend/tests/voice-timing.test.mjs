import test from 'node:test'
import assert from 'node:assert/strict'

const store = new Map()
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
  clear: () => store.clear(),
}
globalThis.window = {
  Capacitor: { isNativePlatform: () => false },
  dispatchEvent: () => true,
}
globalThis.CustomEvent = class CustomEvent {
  constructor(type, init = {}) { this.type = type; this.detail = init.detail }
}

const { alertPrefs, setAlertPrefs } = await import('../src/alerts.js')

test('alertPrefs defaults voiceVolume to 100 and clamps persisted values to 20..100 step 10', async () => {
  localStorage.clear()
  assert.equal(alertPrefs().voiceVolume, 100)
  await setAlertPrefs({ voiceVolume: 80 })
  assert.equal(alertPrefs().voiceVolume, 80)
  await setAlertPrefs({ voiceVolume: 5 })
  assert.equal(alertPrefs().voiceVolume, 20)
  await setAlertPrefs({ voiceVolume: 140 })
  assert.equal(alertPrefs().voiceVolume, 100)
})

test('MODE_LABEL, planner, and map UI updates are applied in both frontend and web', async () => {
  const { readFileSync } = await import('node:fs')
  const frontStore = readFileSync(new URL('../src/store.js', import.meta.url), 'utf8')
  const webStore = readFileSync(new URL('../../web/src/store.js', import.meta.url), 'utf8')
  assert.match(frontStore, /bike:\s*'機慢車\(有路安\)'/)
  assert.match(webStore, /bike:\s*'機慢車\(有路安\)'/)
  const frontMap = readFileSync(new URL('../src/views/map.js', import.meta.url), 'utf8')
  const webMap = readFileSync(new URL('../../web/src/views/map.js', import.meta.url), 'utf8')
  assert.doesNotMatch(frontMap, /依 115 年官方歷史事故統計/)
  assert.doesNotMatch(webMap, /依 115 年官方歷史事故統計/)
  assert.doesNotMatch(frontMap, /\$\{disclaimer\(\)\}/)
  assert.doesNotMatch(webMap, /\$\{disclaimer\(\)\}/)
  assert.match(frontMap, /距離 \$\{fmt\.dist\(h\.along_m\)\}/)
  assert.match(webMap, /距離 \$\{fmt\.dist\(h\.along_m\)\}/)
})
