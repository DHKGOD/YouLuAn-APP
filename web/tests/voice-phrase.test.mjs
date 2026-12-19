import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8')
const walk = read('../src/walk.js')

test('距離預警語音只說「前方 N 公尺危險」，不含「注意」「路口」', () => {
  const m = walk.match(/export function distanceVoiceText[\s\S]*?\n}/)
  assert.ok(m, 'distanceVoiceText 應存在')
  const distanceVoiceText = new Function(m[0].replace('export ', '') + '; return distanceVoiceText')()
  assert.equal(distanceVoiceText(59), '前方60公尺危險')
  assert.equal(distanceVoiceText(10), '前方10公尺危險')
  assert.equal(distanceVoiceText(112), '前方110公尺危險')
  assert.equal(distanceVoiceText(3), '前方危險')
})

test('sayDistance 走 TTS 播新句型，不再播放舊預錄音檔', () => {
  const start = walk.indexOf('export function sayDistance')
  const fn = walk.slice(start, walk.indexOf('\n}', start))
  assert.match(fn, /speak\(distanceVoiceText\(range\)\)/)
  assert.ok(!fn.includes('playVoice'))
  assert.ok(!walk.includes('危險路口`') && !walk.includes("接近危險路口'"))
})

test('設定頁試聽與測試提醒語音使用新句型', () => {
  const src = read('../src/views/settings.js')
  assert.match(src, /speak\('前方60公尺危險'\)/)
  assert.match(src, /speak\('前方80公尺危險'\)/)
  assert.ok(!src.includes('注意，前方'))
})
