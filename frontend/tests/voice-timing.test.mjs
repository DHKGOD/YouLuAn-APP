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
