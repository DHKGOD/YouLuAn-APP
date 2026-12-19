import test from 'node:test'
import assert from 'node:assert/strict'
import { createFixFilter, createRide, distanceToRoute } from '../src/ride.js'

const end = { lat: 25, lon: 121.02, name: '終點' }
const original = { end, mode: 'bike', points: [[25,121],[25,121.02]] }
const result = { points: [[25.001,121.01],[25,121.02]], distance_m: 1234, duration_s: 90 }

function setup(request = async () => result) {
  let time = Date.now() - 9000
  const data = { route: original, sent: [], shown: [], applied: [] }
  const ride = createRide({
    getRoute: () => data.route,
    request(url) { data.sent.push(url); return request() },
    display: p => data.shown.push(p),
    notify() {},
    apply: r => data.applied.push(r),
  })
  data.fix = (ms, latitude = 25.001, accuracy = 8, longitude = 121.01) =>
    ride.update({ timestamp: time + ms, coords: { latitude, longitude, accuracy } })
  data.reset = ride.reset
  return data
}

test('量到線段中間、端點及重複點', () => {
  assert.ok(distanceToRoute([25,121.01], original.points) < 1)
  assert.ok(distanceToRoute([25,121.021], original.points) > 90)
  assert.ok(distanceToRoute([25.001,121], [[25,121],[25,121]]) > 110)
})
test('持續跟隨，偏離滿五秒才重算，保留終點與交通方式', async () => {
  const d = setup()
  await d.fix(0)
  await d.fix(4999)
  assert.equal(d.sent.length, 0)
  await d.fix(5000)
  assert.equal(d.shown.length, 3)
  assert.match(d.sent[0], /from=25.001,121.01&to=25,121.02&mode=bike/)
  assert.equal(d.applied[0].end, end)
  assert.deepEqual(d.applied[0].points, result.points)
})
test('定位飄移、過期、回到原路、探索及展示模式均不誤觸', async () => {
  for (const route of [original, null, { ...original, demo: true }]) {
    const d = setup()
    d.route = route
    await d.fix(-20000)
    assert.equal(d.shown.length, 0)
    await d.fix(0)
    if (route === original) {
      await d.fix(2000,25)
      await d.fix(3000)
      await d.fix(6000,25.001,42)
    }
    await d.fix(8500)
    assert.equal(d.sent.length, 0)
  }
})
test('請求不重疊，停止、返回或換路線後丟棄舊回應', async () => {
  for (const cancel of [d => d.reset(), d => d.fix(7000,25), d => { d.route = null }]) {
    let resolve
    const d = setup(() => new Promise(done => { resolve = done }))
    await d.fix(0)
    const pending = d.fix(5000)
    await d.fix(6000)
    await cancel(d)
    resolve(result)
    await pending
    assert.equal(d.sent.length, 1)
    assert.equal(d.applied.length, 0)
  }
})
test('網路失敗與無效路線保留原路線，冷卻期間不連續請求', async () => {
  for (const request of [async () => { throw Error() }, async () => ({ points: [] })]) {
    const d = setup(request)
    await d.fix(0)
    await d.fix(5000)
    await d.fix(8000)
    assert.equal(d.sent.length, 1)
    assert.equal(d.applied.length, 0)
  }
})

test('過期、亂序和單筆跨街跳點不移動地圖，後續一致時恢復', () => {
  const filter = createFixFilter()
  const now = Date.now()
  const fix = (age, latitude, accuracy = 5) => filter({
    timestamp: now - age, coords: { latitude, longitude: 121, accuracy },
  })
  assert.equal(fix(12000, 25), 'invalid')
  assert.equal(fix(6000, 25), 'ok')
  assert.equal(fix(7000, 25), 'ignore')
  assert.equal(fix(5000, 25.005), 'jump')
  assert.equal(fix(4000, 25.00001), 'ok')
  assert.equal(fix(3000, 25, 90), 'invalid')
  assert.equal(fix(2000, 25.005), 'jump')
  assert.equal(fix(1000, 25.00501), 'ok')
})

test('步行平行道路相隔約 33 公尺，定位誤差大時保留原路', async () => {
  for (const accuracy of [6, 24]) {
    const d = setup()
    d.route = { ...original, mode: 'foot' }
    await d.fix(0, 25.0003, accuracy)
    await d.fix(5100, 25.0003, accuracy)
    assert.equal(d.sent.length, accuracy === 6 ? 1 : 0)
  }
})

test('回傳路線未連接目的地時保留原路', async () => {
  const d = setup(async () => ({ ...result, points: [[25.001,121.01],[25,121.05]] }))
  await d.fix(0)
  await d.fix(5500)
  assert.equal(d.sent.length, 1)
  assert.equal(d.applied.length, 0)
})

import { createApproach } from '../src/ride.js'

test('逐步走近路口，只接受前方同方向候選，不報隔街或身後', () => {
  const path = createApproach()
  const point = m => ({ latitude: 25 + m / 111320, longitude: 121, accuracy: 5 })
  let current = path(point(0), 0)
  const road = { lat: point(50).latitude, lon: 121 }
  assert.equal(current.accepts(road), false)
  for (let i = 1; i <= 6; i++) current = path(point(i), i * 1000)
  assert.equal(current.accepts(road), true)
  assert.equal(current.accepts({ ...road, lon: 121.0003 }), false)
  assert.equal(current.accepts({ ...road, lat: point(-20).latitude }), false)
  assert.equal(path({ ...point(7), accuracy: 50 }, 7000).accepts(road), false)
})

import { createJourney } from '../src/ride.js'

test('只裁掉已走路段，後退不回填，低精度不結束，抵達只通知一次', () => {
  const step = createJourney(original)
  const fix = (m, t, accuracy=5) => step([25,121.02-m/100900],accuracy,t)
  assert.equal(fix(80,0).progress.index,1)
  assert.ok(fix(45,1000).progress.remaining < 46)
  assert.equal(fix(52,2000).progress,undefined)
  assert.ok(!fix(10,3000,35).arrived)
  assert.ok(!fix(12,4000).arrived)
  assert.ok(fix(5,5000).arrived)
  assert.ok(!fix(3,6000).arrived)
  assert.equal(original.points.length,2)
})

test('環狀路線經過終點旁不誤判', () => {
  const step = createJourney({mode:'foot',points:[[25,121],[25.01,121],[25,121.0001]]})
  step([25,121],4,1000)
  assert.ok(!step([25,121.0001],4,2000).arrived)
  assert.ok(!step([25,121.0001],4,3000).arrived)
})

test('前景預警補償定位延遲，停車或過期後不再往前推', () => {
  const sample = createApproach()
  const fix = (m, speed = 10) => ({latitude: 25 - m / 111320, longitude: 121, heading: 0, speed, accuracy: 5})
  const road = { lat: 25, lon: 121 }
  sample(fix(31), 0)
  const path = sample(fix(21), 1000)
  const first = path.warning(road, 13, 1500)
  assert.ok(Math.abs(first.wait - 300) <= 1)
  assert.ok(path.warning(road, 13, 1500 + first.wait).distance <= 13)
  assert.equal(path.warning(road, 13, 2600), null)
  assert.equal(sample(fix(16, 0), 1800).warning(road, 13, 2000).wait, undefined)
})

test('路口已經在身後或傳送定位期間已通過就不再警告', () => {
  const sample = createApproach()
  const fix = m => ({latitude: 25 - m / 111320, longitude: 121, heading: 0, speed: 12, accuracy: 5})
  const road = { lat: 25, lon: 121 }
  sample(fix(20), 0)
  assert.equal(sample(fix(8), 1000).warning(road, 13, 1900), null)
  assert.equal(sample(fix(-4), 2000).warning(road, 13, 2050), null)
})
