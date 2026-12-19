import { test, expect } from '@playwright/test'

const website = process.env.E2E_WEB_BASE_URL
test.skip(!website, '設定 E2E_WEB_BASE_URL 以測試已部署的網頁')

test('模擬途中切換五種交通圖示和速度，並保留倍率及進度', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('alertPrefs', JSON.stringify({ voice: false, sound: false })))
  await page.clock.install()
  await page.goto(website)
  await page.locator('[data-act="demo"]').click()
  await expect(page.locator('.hs-list .hs-cell').first()).toBeVisible()
  await page.locator('[data-act="walk"]').click()
  const panel = page.locator('.walk-panel')
  const slider = panel.getByRole('slider', { name: '交通方式' })
  const speed = panel.locator('.walk-speed-value')
  await expect(slider).toBeVisible()
  for (const [name, icon, kmh] of [
    ['步行', 'walk', 4.5], ['腳踏車', 'bike', 16], ['機車', 'scooter', 36],
    ['開車', 'car', 54], ['高鐵／快線捷運', 'train', 250],
  ]) {
    await panel.getByRole('button', { name, exact: true }).click()
    await expect(page.locator(`[data-vehicle-icon="${icon}"] svg`)).toBeVisible()
    await expect(speed).toHaveText(`${kmh} km/h × 4 倍速`)
  }
  await expect(panel.locator('.walk-rail-note')).toBeVisible()
  await panel.getByRole('tab', { name: '10×', exact: true }).click()
  await expect(speed).toHaveText('250 km/h × 10 倍速')
  await slider.press('Home')
  await expect(speed).toHaveText('4.5 km/h × 10 倍速')
  await panel.getByRole('tab', { name: '1×', exact: true }).click()
  const progress = () => panel.locator('.walk-prog').evaluate(bar => parseFloat(bar.style.width))
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 500))
  const before = await progress()
  await page.clock.runFor(1000)
  const walking = await progress()
  expect(walking).toBeGreaterThan(before)
  await slider.evaluate(input => {
    input.value = input.max
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(await progress()).toBe(walking)
  await page.clock.runFor(1000)
  expect((await progress()) - walking).toBeGreaterThan((walking - before) * 30)
  await expect(panel.locator('.walk-alert')).toBeHidden()
})

test('共用網址提供地圖、報告、排行和網頁設定', async ({ page }) => {
      const errors = []
      page.on('pageerror', error => errors.push(error.message))
      await page.addInitScript(() => localStorage.setItem('serverUrl', 'https://old-server.invalid'))
      await page.goto(website)
      const road = page.locator('.hs-list .hs-cell').first()
      await expect(road).toBeVisible()
      await expect(page.locator('.onboard, [data-act="guardian"], [data-tab="feed"]')).toHaveCount(0)
      await expect(page.locator('[data-act="live-location"]')).toBeVisible()
      await road.click()
      await road.click()
      await expect(page.locator('.report-hero')).toBeVisible()
      await expect(page.locator('.stat-value').first()).toHaveText(/\d/)
      await page.locator('[data-tab="rank"]').click()
      await expect(page.locator('[data-root="rank"] .rank-list .hs-cell').first()).toBeVisible()
      await page.locator('[data-tab="settings"]').click()
      const settings = page.locator('[data-root="settings"]')
      await expect(settings.locator('[data-gmode], [data-overlay], [data-admin], [data-sw="vibrate"]')).toHaveCount(0)
      await expect(settings).toContainText('網頁版，無需安裝')
      await expect(settings).toContainText('鎖屏及切到背景時暫停提醒')
      await expect(settings.locator('.srv')).toHaveAttribute('readonly', '')
      await settings.locator('[data-test]').click()
      await expect(settings.locator('.server-status')).toContainText('已連線')
      await expect(settings.locator('.ai-ver')).toContainText('情境預測')
      await expect(settings.locator('[data-family]')).toHaveCount(0)
      await expect(settings.locator('[data-emergency]')).toBeVisible()
      expect(errors).toEqual([])
})

test('定位超過提醒範圍時保持安靜，靠近才提醒，切到背景停止定位', async ({ page, context }) => {
  const start = { latitude: 25.0363, longitude: 121.4318, accuracy: 8 }
  const intersection = { latitude: 25.0376, longitude: start.longitude, accuracy: 8 }
  await context.setGeolocation(start)
  await page.addInitScript(() => {
    localStorage.setItem('alertPrefs', JSON.stringify({ voice: true, sound: true }))
    window.testAlerts = { tones: 0, spoken: [] }
    const param = () => ({ setValueAtTime() {}, exponentialRampToValueAtTime() {} })
    window.AudioContext = class {
      currentTime = 0
      destination = {}
      async resume() {}
      createGain() { return { gain: param(), connect() {} } }
      createOscillator() {
        return { frequency: param(), connect(target) { return target }, stop() {},
          start() { window.testAlerts.tones++ } }
      }
    }
    Object.defineProperty(window, 'speechSynthesis', {
      value: { cancel() {}, speak(utterance) { window.testAlerts.spoken.push(utterance.text) } },
    })
    window.SpeechSynthesisUtterance = class {
      constructor(text) { this.text = text }
    }
  })
  let requests = 0
  await page.route('**/api/hotspots/near?*', async route => {
    const url = new URL(route.request().url())
    if (url.searchParams.get('complete') !== 'true') return route.continue()
    requests++
    await route.fulfill({ json: { hotspots: [{ id: 1, name: '定位測試路口', level: 'high',
      lat: intersection.latitude, lon: intersection.longitude }] } })
  })
  await page.goto(website)
  await expect(page.locator('.hs-list .hs-cell').first()).toBeVisible()
  const button = page.locator('[data-act="live-location"]')
  await button.click()
  await expect(button).toContainText('前景提醒中')
  await expect(page.getByText('定位測試路口', { exact: false })).toHaveCount(0)
  await context.setGeolocation({ ...intersection, accuracy: 250 })
  await expect(button).toContainText('定位精度不足，暫停提醒')
  expect(await page.evaluate(() => window.testAlerts)).toEqual({ tones: 0, spoken: ['已開啟定位提醒'] })
  await context.setGeolocation(intersection)
  await page.waitForTimeout(150)
  await context.setGeolocation({ ...intersection, latitude: intersection.latitude + 0.00001 })
  await expect(page.locator('.toast').filter({ hasText: '附近高風險路口・定位測試路口' })).toBeVisible()
  await expect.poll(() => page.evaluate(() => window.testAlerts.tones)).toBe(2)
  expect(await page.evaluate(() => window.testAlerts.spoken)).toEqual(['已開啟定位提醒', expect.stringContaining('高風險路口')])

  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await expect(button).toContainText('網頁切到背景，提醒暫停')
  const before = requests
  await context.setGeolocation(start)
  expect(requests).toBe(before)
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await expect(button).toContainText('前景提醒中')
  expect(requests).toBeGreaterThan(before)
  await button.click()
  await expect(button).toHaveAttribute('aria-pressed', 'false')
  await expect(button).toContainText('未開啟')
})

test('沒有定位授權時仍能查看地圖、模擬行走', async ({ page }) => {
  await page.addInitScript(() => {
    navigator.geolocation.watchPosition = (_, failure) => {
      setTimeout(() => failure({ code: 1 }), 0)
      return 0
    }
    navigator.geolocation.clearWatch = () => {}
    localStorage.setItem('alertPrefs', JSON.stringify({ voice: false, sound: false }))
  })
  await page.goto(website)
  await page.locator('[data-act="demo"]').click()
  await expect(page.locator('.hs-list .hs-cell').first()).toBeVisible()
  const button = page.locator('[data-act="live-location"]')
  await button.click()
  await expect(button).toContainText('請允許網站定位')
  await expect(button).toHaveAttribute('aria-pressed', 'false')
  await page.locator('[data-act="walk"]').click()
  await expect(page.locator('.walk-panel')).toBeVisible()
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await expect(page.locator('.walk-next')).toHaveText('模擬已暫停，回來後按播放繼續')
})

test('實際定位會跟著 GPS 移動，模擬只有一個藍色位置且報告不被擋住', async ({ page, context }) => {
  const start = { latitude: 25.0363, longitude: 121.4318, accuracy: 8 }
  await context.setGeolocation(start)
  await page.addInitScript(() => localStorage.setItem('alertPrefs', JSON.stringify({ voice: false, sound: false })))
  await page.clock.install()
  await page.goto(website)
  await page.locator('[data-act="demo"]').click()

  const map = page.locator('#map')
  const pin = map.locator('.start-dot')
  const gps = map.locator('.me-dot')
  const panel = page.locator('.walk-panel')
  const simulated = map.locator('.simulation-marker')
  const live = page.locator('[data-act="live-location"]')
  await expect(page.locator('.hs-list .hs-cell').first()).toBeVisible()
  await live.click()
  await expect(gps).toBeVisible()
  await expect(pin).toBeHidden()
  await expect(gps).toHaveCount(1)
  await expect(page.locator('#map .leaflet-zoom-anim')).toHaveCount(0)
  const firstX = (await pin.locator('..').boundingBox()).x

  const dotX = (await gps.boundingBox()).x
  await context.setGeolocation({ ...start, longitude: start.longitude + 0.00035 })
  await expect.poll(async () => (await gps.boundingBox()).x - dotX).toBeGreaterThan(20)
  expect((await pin.locator('..').boundingBox()).x).toBe(firstX)
  // 位移超過原本視野，驗證地圖圖層真的移動且 GPS 仍在可視範圍。
  await context.setGeolocation({ ...start, longitude: 121.446 })
  await page.waitForTimeout(100)
  await context.setGeolocation({ ...start, longitude: 121.44601 })
  await expect.poll(async () => Math.abs((await pin.locator('..').boundingBox()).x - firstX)).toBeGreaterThan(200)
  const area = await map.boundingBox()
  expect((await gps.boundingBox()).x).toBeGreaterThan(area.x + 20)
  expect((await gps.boundingBox()).x).toBeLessThan(area.x + area.width - 20)

  await page.locator('[data-act="walk"]').click()
  await expect(simulated).toHaveCount(1)
  await expect(gps).toHaveCount(0)
  await expect(pin).toBeHidden()
  await panel.getByRole('button', { name: '收起控制' }).click()
  await expect(panel.locator('#walk-options')).toBeHidden()
  await panel.getByRole('button', { name: '展開控制' }).click()
  await expect(panel.locator('#walk-options')).toBeVisible()

  await panel.getByRole('tab', { name: '30×', exact: true }).click()
  await panel.getByRole('button', { name: '腳踏車', exact: true }).click()
  const alert = panel.locator('[data-w="open"]')
  await expect(alert).toBeVisible()
  await panel.getByRole('button', { name: '暫停模擬' }).click()
  const progress = await panel.locator('.walk-prog').evaluate(bar => bar.style.width)
  await alert.click()
  const report = page.locator('.report-hero')
  await expect(report).toBeVisible()
  await expect(page.locator('.stat-value').first()).toHaveText(/\d/)
  await expect(panel).toBeHidden()
  await expect(page.locator('.alert-frame')).toBeHidden()
  const scroll = page.locator('[data-root="map"] .page').last().locator('.scroll')
  await scroll.evaluate(element => { element.scrollTop = element.scrollHeight })
  await expect.poll(() => scroll.evaluate(element => element.scrollTop)).toBeGreaterThan(0)
  await page.locator('[data-root="map"] [data-back]').click()
  await expect(panel.getByRole('button', { name: '繼續模擬' })).toBeVisible()
  expect(await panel.locator('.walk-prog').evaluate(bar => bar.style.width)).toBe(progress)

  const end = map.locator('.end-pin')
  const oldEnd = await end.boundingBox()
  await panel.getByRole('button', { name: '高鐵／快線捷運' }).click()
  await panel.getByRole('button', { name: '繼續模擬' }).click()
  await expect(panel.locator('.walk-next')).toContainText('已抵達')
  const point = await simulated.boundingBox()
  const controls = await panel.boundingBox()
  expect(point.x).toBeGreaterThan(area.x)
  expect(point.x + point.width).toBeLessThan(area.x + area.width)
  expect(point.y + point.height).toBeLessThan(controls.y)
  const newEnd = await end.boundingBox()
  expect(Math.hypot(newEnd.x - oldEnd.x, newEnd.y - oldEnd.y)).toBeGreaterThan(200)
  await panel.getByRole('button', { name: '結束模擬' }).click()
  await expect(simulated).toHaveCount(0)
  // 重開 watch 時瀏覽器可能只送出模擬前的過期快取，等下一筆即時座標。
  await context.setGeolocation({ ...start, longitude: 121.44602 })
  await expect(gps).toHaveCount(1)
  await expect(pin).toBeHidden()
})

test('門牌建議支援全形數字，選取精確門牌後可以規劃路線', async ({ page, context }) => {
  test.skip(!process.env.E2E_NTPC_ADDRESS_INDEX, '測試伺服器需提供新北市門牌索引')
  await context.setGeolocation({ latitude: 25.0477, longitude: 121.4522, accuracy: 8 })
  await page.goto(website)
  await page.locator('.route-q').click()
  const planner = page.locator('.modal').last()
  const input = planner.locator('.in-to')
  await input.fill('幸福路６５')
  const option = planner.locator('[data-k="result"]').filter({ hasText: '幸福路65號' })
  await expect(option.first()).toContainText('新北市新莊區')
  await input.fill('幸福路999999號')
  await expect(planner.locator('[data-k="result"]').first()).toContainText('道路位置・未找到門牌')
  await input.fill('新北市新莊區幸福路65號')
  await expect(option).toHaveCount(1)
  await option.click()
  await expect(input).toHaveValue('幸福路65號')
  await planner.locator('.go').click()
  await expect(page.locator('.route-q')).toContainText('目前位置 → 幸福路65號', { timeout: 40000 })
})

test('偏航後重算並更新沿途路口，手動拖曳八秒後恢復跟隨', async ({ page }) => {
  const end = { lat: 25.04, lon: 121.45, name: '終點' }
  const route = {
    start: { lat: 25.04, lon: 121.43, name: '起點' }, end, mode: 'foot',
    points: [[25.04, 121.43], [25.04, 121.45]], distance_m: 2000, duration_s: 1200,
  }
  const updated = [[25.0404, 121.44], [end.lat, end.lon]]
  await page.clock.install()
  await page.addInitScript(route => {
    localStorage.setItem('recentPlaces', JSON.stringify([route.end]))
    localStorage.setItem('alertPrefs', JSON.stringify({ voice: false, sound: false }))
    navigator.geolocation.getCurrentPosition = (cb, fail) => {
      if (window.sendPosition) return fail({ code: 3 })
      cb({coords: { latitude: route.start.lat, longitude: route.start.lon, accuracy: 6 }, timestamp: Date.now()})
    }
    navigator.geolocation.watchPosition = callback => {
      window.sendPosition = () => callback({
        timestamp: Date.now(), coords: { latitude: 25.0404, longitude: 121.44, accuracy: 6 },
      })
      return 1
    }
  }, route)
  const queries = []
  await page.route('**/api/geo/route?*', request => request.fulfill({
    json: { points: request.request().url().includes('25.0404') ? updated : route.points, distance_m: 1010, duration_s: 720 },
  }))
  await page.route('**/api/hotspots/route', request => {
    queries.push(request.request().postDataJSON().points)
    return request.fulfill({ json: { hotspots: [] } })
  })
  await page.goto(website)
  await page.locator('.ap-plan').click()
  await page.locator('[data-k="recent"]').first().click()
  await page.locator('.modal .go').click()
  await expect(page.locator('.modal')).toHaveCount(0)
  await page.locator('[data-act="navigate"]').click()
  await page.evaluate(() => window.sendPosition())
  await page.clock.fastForward(5100)
  await page.evaluate(() => window.sendPosition())
  await expect.poll(() => queries.at(-1)).toEqual(updated)
  await expect(page.locator('.route-q')).toContainText('目前位置 → 終點')
  await expect(page.locator('#map.leaflet-zoom-anim, #map .leaflet-zoom-anim')).toHaveCount(0)
  const map = await page.locator('#map').boundingBox()
  // 從地圖空白處開始拖曳，避開重算後位於中央的起點圖示。
  await page.mouse.move(map.x + map.width / 4, map.y + 135)
  await page.mouse.down()
  await page.clock.runFor(60)
  await page.mouse.move(map.x + map.width / 4 + 80, map.y + 155, { steps: 8 })
  await page.clock.runFor(100)
  await page.mouse.up()
  const locate = page.locator('[data-act="locate"]')
  await expect(locate).toHaveAttribute('aria-label', '恢復跟隨我的位置')
  await page.clock.fastForward(8100)
  await expect(locate).toHaveAttribute('aria-label', '正在跟隨我的位置')
})

test('補抓停滯定位，同一路口只播一次，下一個路口仍播報', async ({page}) => {
  await page.clock.install()
  await page.addInitScript(() => {
    localStorage.setItem('alertPrefs', JSON.stringify({voice:true, sound:false}))
    window.messages = []
    Object.defineProperty(window, 'speechSynthesis', { value: {
      cancel() {}, speak(u) { window.messages.push(u.text) },
    } })
    window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text } }
    const fix = m => ({ timestamp: Date.now(), coords: {
      latitude:25 + m / 111320, longitude:121, accuracy:5, speed:1.5,
    } })
    navigator.geolocation.watchPosition = cb => {
      window.step = m => cb(fix(m))
      return 4
    }
    navigator.geolocation.getCurrentPosition = cb => cb(fix(7))
  })
  await page.route('**/api/hotspots/near?*', route => route.fulfill({json:{hotspots:
    [[60, '甲路 / 乙路'], [92, '乙路／甲路'], [102, '甲路 / 丙路']].map(([m, name], i) =>
      ({id:i+1, lat:25 + m / 111320, lon:121, level:'high', name}))}}))
  await page.goto(website)
  const btn = page.locator('[data-act="live-location"]')
  await btn.click()
  await page.evaluate(() => window.step(0))
  await expect(btn).toContainText('前景提醒中')
  await page.clock.fastForward(3100)
  await expect.poll(() => page.evaluate(() => window.messages.length)).toBe(2)
  for (let i=1;i<=20;i++) {
    await page.clock.fastForward(1500)
    await page.evaluate(m => window.step(m), 7+i*4)
  }
  expect(await page.evaluate(() => window.messages.length)).toBe(3)
  await btn.click()
  await expect(page.locator('.me-dot')).toHaveCount(0)
})

test('預設不帶目的地，輕觸叉叉邊緣一次即可清除且不會打開搜尋', async ({page}) => {
  await page.addInitScript(() => localStorage.setItem('route', JSON.stringify({
    start:{name:'舊起點'}, end:{name:'舊目的地'}, points:[[25,121],[25,121.1]],
  })))
  await page.goto(website)
  const label = page.locator('.route-q')
  await expect(label).toContainText('搜尋地點或規劃路線')
  const clear = page.locator('.ap-clear')
  await expect(clear).toBeHidden()
  await page.locator('[data-act="demo"]').click()
  await expect(clear).toBeVisible()
  await clear.tap({position:{x:5,y:21}})
  await expect(label).toContainText('搜尋地點或規劃路線')
  await expect(clear).toBeHidden()
  await expect(page.locator('.modal, .start-dot, .end-pin')).toHaveCount(0)
  await page.reload()
  await expect(label).toContainText('搜尋地點或規劃路線')
})

test('實際導航用 GPS 觸發沿途語音，隔街與重複點不播，清除即停', async ({page}) => {
  await page.clock.install()
  await page.addInitScript(() => {
    localStorage.setItem('alertPrefs', JSON.stringify({voice:true, sound:false}))
    localStorage.setItem('recentPlaces', JSON.stringify([{name:'測試目的地',lat:25.005,lon:121}]))
    window.messages = []
    Object.defineProperty(window, 'speechSynthesis', { value: {
      cancel() {}, speak(u) { window.messages.push(u.text) },
    } })
    window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text } }
    const fix = m => ({timestamp:Date.now(), coords:{latitude:25+m/111320,longitude:121,accuracy:5,speed:1.4}})
    navigator.geolocation.getCurrentPosition = cb => cb(fix(0))
    navigator.geolocation.watchPosition = cb => {
      window.step = m => cb(fix(m))
      return 7
    }
    navigator.geolocation.clearWatch = id => { window.stopped = id }
  })
  await page.route('**/api/geo/route?*', r => r.fulfill({json:{
    points:[[25,121],[25.005,121]],distance_m:556,duration_s:400,
  }}))
  await page.route('**/api/hotspots/near?*', r => r.fulfill({json:{hotspots:[]}}))
  await page.route('**/api/hotspots/route', r => r.fulfill({json:{hotspots:
    [38, 65, 98].map((m,id) => ({id:id+1,lat:25+m/111320,lon:id ? 121 : 121.00034,
      along_m:m, distance_to_route_m:id ? 0 : 34,level:'high',name:'街口'+id,filtered_count:5}))}}))
  await page.goto(website)
  await page.locator('.ap-plan').click()
  await page.locator('[data-k="recent"]').first().click()
  await page.locator('.modal .go').click()
  await expect(page.locator('.modal')).toHaveCount(0)
  await expect(page.locator('.hs-list .hs-cell')).toHaveCount(3)
  await page.locator('[data-act="navigate"]').click()
  await expect(page.locator('.walk-panel')).toHaveCount(0)
  for (let i=0;i<30;i++) {
    await page.clock.fastForward(1000)
    await page.evaluate(m => window.step(m), i*1.5)
    if (i === 6) await expect(page.locator('.toast').filter({hasText:'街口1'})).toBeVisible()
  }
  await expect(page.locator('.me-dot')).toHaveCount(1)
  expect(await page.evaluate(() => window.messages)).toEqual(['已開始導航', expect.stringContaining('高風險路口')])
  await page.locator('.ap-clear').tap()
  await expect(page.locator('.me-dot, .start-dot, .end-pin')).toHaveCount(0)
  expect(await page.evaluate(() => window.stopped)).toBe(7)
})

test('定位提醒獨立於路線，導航結束恢復原本定位，關閉後忽略遲到的座標', async ({page}) => {
  await page.clock.install()
  await page.addInitScript(() => {
    localStorage.setItem('alertPrefs', JSON.stringify({voice:false,sound:false}))
    window.watches = 0
    navigator.geolocation.watchPosition = cb => {
      window.emitFix = lat => cb({timestamp:Date.now(), coords:{latitude:lat,longitude:121.44,accuracy:5}})
      return ++window.watches
    }
    navigator.geolocation.clearWatch = id => { window.cleared = id }
    navigator.geolocation.getCurrentPosition = (_,fail) => fail({code:3})
  })
  await page.goto(website)
  const live = page.locator('[data-act="live-location"]')
  await live.tap()
  await page.evaluate(() => window.emitFix(25.04))
  await expect(page.locator('.me-dot')).toHaveCount(1)
  await page.locator('[data-act="demo"]').click()
  const nav = page.locator('[data-act="navigate"]')
  await nav.tap()
  await expect(nav).toHaveText('結束導航')
  await nav.tap()
  await expect(live).toHaveAttribute('aria-pressed','true')
  await page.locator('.ap-clear').tap()
  await expect(page.locator('.me-dot')).toHaveCount(1)
  expect(await page.evaluate(() => window.watches)).toBe(1)
  await live.tap()
  await page.evaluate(() => window.emitFix(25.04001))
  expect(await page.evaluate(() => window.cleared)).toBe(1)
  await expect(page.locator('.me-dot')).toHaveCount(0)
})
