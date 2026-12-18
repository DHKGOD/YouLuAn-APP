import test from 'node:test'
import assert from 'node:assert/strict'
import { Capacitor } from '@capacitor/core'
import { FIXED_SERVER_URL, api, defaultServer, getServer, normalize } from '../src/api.js'

const saved = new Map()
globalThis.localStorage = { getItem: key => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value) }
Capacitor.isNativePlatform = () => true

test('native install always uses the fixed production server URL even if stale value exists', async () => {
  saved.clear()
  assert.equal(defaultServer(), FIXED_SERVER_URL)
  assert.equal(getServer(), FIXED_SERVER_URL)
  saved.set('serverUrl', 'https://stale-old-server.example.invalid')
  assert.equal(getServer(), FIXED_SERVER_URL)
  let actual
  globalThis.fetch = async url => { actual = url; return { ok: true, json: async () => ({ status: 'ok' }) } }
  await api('/api/health')
  assert.equal(actual, FIXED_SERVER_URL + '/api/health')
})

test('normalize trims trailing slashes and preserves case-sensitive path', () => {
  assert.equal(normalize(FIXED_SERVER_URL + '/'), FIXED_SERVER_URL)
})
