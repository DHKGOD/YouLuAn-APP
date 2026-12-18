import test from 'node:test'
import assert from 'node:assert/strict'
import { startZone, advance, stageAt, usableStages, leadMeters, SPEECH_LEAD_SECONDS } from '../src/stages.js'

function simulate(stages, samples, speed=2) {
  const prefs={stages, distanceMeters:60}
  const zone=startZone({},59,0,prefs)
  const output=[]
  for (const [now,ahead] of samples) {
    const event=advance(zone,{range:Math.abs(ahead),ahead,accuracy:4,speed,now,sample:now,approaching:ahead>0},prefs)
    if(event) output.push(event)
    if(event==='pass'||event==='reset')break
  }
  return output
}
test('單段、雙段、三段，越過後只說一次通過',()=>{
  for(const n of [1,2,3]) {
    const samples=[50,35,25,15,2,-15,-21,-40].map((d,i)=>[(i+1)*5000,d])
    assert.deepEqual(simulate(n,samples),[...Array(n-1).fill('warn'),'pass'])
  }
})
test('掉頭、暫停、飄移不當成通過',()=>{
  assert.deepEqual(simulate(1,[[5000,5],[9000,3],[13000,4],[15000,20],[19000,30]]),[])
})
test('快速移動時不補報錯過的分段',()=>{
  assert.deepEqual(simulate(3,[[1000,30],[2000,15],[3500,5],[5000,-18],[6000,-28]],15),['pass'])
})

test('short reminder distance reduces stages instead of collapsing them', () => {
  assert.equal(usableStages(3, 10), 1)
  assert.equal(usableStages(3, 30), 2)
  assert.equal(usableStages(3, 60), 3)
  assert.equal(stageAt(5, {stages: 3, distanceMeters: 10}), 1)
  assert.equal(stageAt(9, {stages: 3, distanceMeters: 30}), 2)
})

test('leadMeters scales with speed for 1x/2x/4x/10x and triggers immediate pass without cooldown lag', () => {
  assert.equal(leadMeters(1.4), 0)
  assert.ok(leadMeters(2.8) > 3)
  assert.ok(leadMeters(5.6) > 10)
  assert.ok(leadMeters(12.5) > 25)
  // 高倍速（4x = 5.6 m/s）越過路口後 1 筆定位即刻觸發 pass，且不受 3000ms 冷卻阻擋
  const prefs = { stages: 1, distanceMeters: 60 }
  const zone = startZone({ id: 1 }, 65, 1000, prefs, 0, 0, 5.6)
  // 僅過 1.5 秒已到達路口中心再過 5 公尺
  assert.equal(advance(zone, { range: 2, ahead: 2, accuracy: 5, speed: 5.6, now: 2000, sample: 2000, approaching: true }, prefs), undefined)
  assert.equal(advance(zone, { range: 6, ahead: -6, accuracy: 5, speed: 5.6, now: 2500, sample: 2500, approaching: false }, prefs), 'pass')
  assert.ok(SPEECH_LEAD_SECONDS >= 2.0)
})
