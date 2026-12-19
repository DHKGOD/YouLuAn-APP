import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8')

test('App 模擬行走距離預警語音只說「前方 N 公尺危險」', () => {
  const src = read('../src/walk.js')
  assert.match(src, /speak\(h\.__ahead < 5 \? '前方危險' : `前方\$\{m\}公尺危險`\)/)
  assert.doesNotMatch(src, /speak\([^\n]*危險路口/)
})

test('設定頁試聽與測試提醒語音使用新句型', () => {
  const src = read('../src/views/settings.js')
  assert.match(src, /speak\('前方60公尺危險', vol\)/)
  assert.match(src, /speak\('前方80公尺危險'\)/)
  assert.doesNotMatch(src, /注意，前方|危險路口', vol\)/)
})

test('Android 背景守護語音句型同步精簡', () => {
  const src = read('../android/app/src/main/java/tw/edu/fju/trafficsafety/guardian/GuardianService.java')
  assert.match(src, /distance < 5 \? "前方危險" : "前方" \+ roundMeters\(distance\) \+ "公尺危險"/)
})
