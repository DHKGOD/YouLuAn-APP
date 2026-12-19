
import { expect, test } from '@playwright/test'

import {readFileSync as readFixture} from 'node:fs'
const fixture = JSON.parse(readFixture('src/data/demo-route.json', 'utf8'))
async function plan(page) {
  await page.route('**/api/geo/route?*', r => r.fulfill({json:fixture}))
  await page.evaluate(end => localStorage.setItem('recentPlaces', JSON.stringify([end])), fixture.end)
  await page.locator('.ap-plan').click()
  await page.locator('[data-k="recent"]').first().click()
  await page.locator('.go').click()
  await expect(page.locator('.nav-start')).toBeVisible()
}

async function mockGuardian(page) {
  await page.addInitScript(api => {
    localStorage.setItem('serverUrl', api || location.origin)
    localStorage.setItem('alertPrefs', JSON.stringify({ voice: false, sound: false, vibrate: false }))
    const state = { running: false }
    const events = {}
    window.CapacitorCustomPlatform = { name: 'android' }
    window.Capacitor = {
      PluginHeaders: [
        { name: 'Geolocation', methods: ['checkPermissions', 'requestPermissions', 'getCurrentPosition'].map(name => ({name, rtype:'promise'})) },
        { name: 'Guardian', methods: ['addListener', 'removeListener', 'status', 'start', 'stop',
          'setRouteFilter', 'speedOverlay', 'controlSimulation', 'setAlertPrefs', 'walkAlert', 'overlayStatus', 'openNavigation', 'mockLocationStatus', 'openDeveloperSettings'].map(name => ({
          name, rtype: name === 'addListener' ? 'callback' : 'promise',
        })) },
        { name: 'App', methods: [{ name: 'addListener', rtype: 'callback' }, { name: 'removeListener', rtype: 'promise' }] },
      ],
      nativePromise(plugin, method, options) {
        if (method === 'setRouteFilter') window.filterIds = options.routeIds
        if (method === 'controlSimulation') {
          window.lastControl = options
          return Promise.resolve()
        }
        if (method === 'mockLocationStatus') return Promise.resolve({allowed:!window.denyMock})
        if (method === 'openDeveloperSettings') {
          window.openedSettings = true
          return Promise.resolve()
        }
        if (method === 'openNavigation') {
          if (window.mapsUnavailable) return Promise.reject(new Error('無法開啟 Google 地圖'))
          window.openedNavigation = options
          return Promise.resolve({app:'google'})
        }
        if (method === 'start' && options.mockLocation) {
          window.requestedMock = options
          if (window.denyMock) return Promise.reject(Object.assign(Error('缺少模擬定位權限'), {code:'MOCK_LOCATION'}))
        }
        if (plugin === 'Geolocation') {
          if (method === 'checkPermissions') return Promise.resolve({location:'prompt'})
          if (method === 'requestPermissions') {
            window.askedLocation = true
            return Promise.resolve({location:'granted'})
          }
          return Promise.resolve({ coords:{latitude:24.15,longitude:120.67,accuracy:8},timestamp:Date.now() })
        }
        if (method === 'status') return Promise.resolve({ ...state })
        if (method === 'overlayStatus') return Promise.resolve({ allowed: true })
        if (method === 'start' || method === 'stop') {
          window.serviceCalls ??= []
          window.serviceCalls.push(method)
          if (options?.simulate) {
            state.mode = options.mode
            state.endLat = options.simulate.at(-1)[0]
            state.endLon = options.simulate.at(-1)[1]
          }
          state.running = method === 'start'
          state.source = state.running ? options.source : null
          state.simulating = !!(state.running && options.mockLocation)
          return Promise.resolve({ running: state.running })
        }
        return Promise.resolve({})
      },
      nativeCallback(plugin, method, options, callback) {
        events[options.eventName] = callback
        return Promise.resolve(options.eventName)
      },
    }
    window.guardianEvent = status => events.guardianStatus(status)
    window.resumeAt = simDist => {
      state.simDist = simDist
      return events.resume()
    }
    window.testGps = (lat, lon) => {
      Object.assign(state, { lat, lon })
      events.guardianStatus({ ...state, source: 'guardian', simulating: false, fixTime: Date.now(), accuracy: 8 })
    }
  }, process.env.E2E_NAV_API)
}

test('Android 無路線定位與實際導航可分別停止，清除路線保留原本的定位', async ({page}) => {
  await mockGuardian(page)
  await page.clock.install()
  await page.goto('/')
  await expect(page.locator('#map .me-dot')).toHaveCount(1)
  expect(await page.evaluate(() => window.askedLocation)).toBe(true)
  const toggle = page.locator('.fab-guard')
  const nav = page.locator('[data-act="navigate"]')
  await expect(nav).toBeHidden()
  await toggle.tap()
  await expect(toggle).toHaveAttribute('aria-pressed', 'true')
  await page.evaluate(() => window.testGps(25.0363,121.4318))
  const dot = page.locator('#map .me-dot')
  await expect(dot).toHaveCount(1)
  const x = (await dot.boundingBox()).x
  await page.clock.fastForward(1000)
  await page.evaluate(() => window.testGps(25.0363,121.4322))
  await page.clock.runFor(1000)
  expect((await dot.boundingBox()).x - x).toBeGreaterThan(20)
  await plan(page)
  await nav.tap()
  await expect(nav).toHaveText('結束導航')
  const stationary = (await dot.boundingBox()).x
  for (let i = 0; i < 4; i++) {
    await page.clock.fastForward(1000)
    await page.evaluate(() => window.testGps(25.0363,121.4322))
  }
  expect((await dot.boundingBox()).x).toBeCloseTo(stationary, 0)
  await expect(nav).toHaveText('結束導航')
  await page.locator('.ap-clear').tap()
  await expect(nav).toBeHidden()
  await expect(toggle).toHaveAttribute('aria-pressed', 'true')
  await toggle.tap()
  await expect(dot).toHaveCount(0)
  await plan(page)
  await nav.tap()
  await page.evaluate(() => window.testGps(25.0363,121.4318))
  await expect(dot).toHaveCount(1)
  await nav.tap()
  await expect(dot).toHaveCount(0)
  await expect(page.locator('.walk-panel')).toHaveCount(0)
})

test('Android 守護更新座標時跟隨地圖，模擬和查看報告可來回切換', async ({ page }) => {
  await mockGuardian(page)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/api/hotspots/route', async route => {
    const response = await route.fetch()
    const data = await response.json()
    data.hotspots = [{ ...data.hotspots[0], along_m: 45 }]
    await route.fulfill({ response, json: data })
  })
  await page.clock.install()
  await page.goto('/')
  await plan(page)
  await expect(page.locator('.hs-list .hs-cell').first()).toBeVisible()
  await page.locator('.ap-quick [data-act="toggle-live"]').click()
  await expect(page.locator('.guardian-pill')).toBeVisible()
  const map = page.locator('#map')
  const pin = map.locator('.start-dot')
  const gps = map.locator('.me-dot')
  await page.evaluate(() => window.testGps(25.0363, 121.4318))
  await expect(gps).toBeVisible()
  await expect(gps).toHaveCount(1)
  await expect(pin).toHaveCSS('background-color', 'rgb(82, 91, 102)')
  await expect(pin).toBeHidden()
  const first = await pin.locator('..').boundingBox()
  await page.evaluate(() => window.testGps(25.029, 121.450))
  await page.clock.fastForward(1000)
  await page.evaluate(() => window.testGps(25.029, 121.45001))
  await expect.poll(async () => Math.abs((await pin.locator('..').boundingBox()).x - first.x)).toBeGreaterThan(200)
  const area = await map.boundingBox()
  expect((await gps.boundingBox()).x).toBeGreaterThan(area.x + 20)
  expect((await gps.boundingBox()).x).toBeLessThan(area.x + area.width - 20)

  await page.locator('.ap-quick [data-act="toggle-live"]').click()
  await page.locator('[data-act="walk"]').click()
  await page.getByText('程式內模擬', {exact:true}).click()
  await page.getByRole('button', {name:'開始模擬', exact:true}).click()
  const panel = page.locator('.walk-panel')
  const simulated = map.locator('.walker')
  await expect(simulated).toHaveCount(1)
  await expect(pin).toBeHidden()
  await page.evaluate(() => window.resumeAt(5))
  await expect(gps).toHaveCount(0)
  const alert = panel.locator('[data-w="open"]')
  await expect(alert).toBeVisible()
  await panel.getByRole('button', { name: '暫停模擬' }).click()
  const progress = await panel.locator('.walk-prog').evaluate(bar => bar.style.width)
  await alert.click()
  await expect(page.locator('.report-hero')).toBeVisible()
  await expect(panel).toBeHidden()
  await expect(page.locator('.alert-frame')).toBeHidden()
  await page.locator('[data-root="map"] [data-back]').click()
  await expect(panel.getByRole('button', { name: '繼續模擬' })).toBeVisible()
  expect(await panel.locator('.walk-prog').evaluate(bar => bar.style.width)).toBe(progress)
  await panel.getByRole('button', { name: '收起控制' }).click()
  await expect(panel.locator('#walk-options')).toBeHidden()
  await panel.getByRole('button', { name: '展開控制' }).click()
  await panel.getByRole('tab', { name: '30×', exact: true }).click()
  await panel.getByRole('button', { name: '繼續模擬' }).click()
  const end = map.locator('.end-pin')
  const before = await end.boundingBox()
  await page.evaluate(() => window.resumeAt(520))
  await expect.poll(async () => Math.abs((await end.boundingBox()).x - before.x), { timeout: 20000 }).toBeGreaterThan(100)
  const point = await simulated.boundingBox()
  const controls = await panel.boundingBox()
  expect(point.x).toBeGreaterThan(area.x)
  expect(point.x + point.width).toBeLessThan(area.x + area.width)
  expect(point.y + point.height).toBeLessThan(controls.y)

  await panel.getByRole('button', { name: '結束模擬' }).click()
  await expect(simulated).toHaveCount(0)
  await page.evaluate(() => window.guardianEvent({running:false,phoneRestore:'ready',lat:25.029,lon:121.45,fixTime:Date.now()}))
  await expect(gps).toHaveCount(1)
  await expect(pin).toBeHidden()
  expect(errors).toEqual([])
})

test('Google 地圖模擬導航只有在模擬定位啟動成功後才開地圖', async ({page}) => {
  await mockGuardian(page)
  await page.goto('/')
  await page.locator('[data-tab="settings"]').click()
  await page.evaluate(() => { window.denyMock = true })
  const start = async () => {
    await page.locator('[data-dev="walk"]').click()
  await page.getByText('Google 地圖上模擬', {exact:true}).click()
    await page.getByRole('button', {name:'開始模擬',exact:true}).click()
  }
  await page.locator('[data-dev="walk"]').click()
  await page.getByText('Google 地圖上模擬', {exact:true}).click()
  await page.locator('[data-permission="mock"]').click()
  expect(await page.evaluate(() => window.openedSettings)).toBe(true)
  expect(await page.evaluate(() => window.requestedMock)).toBeUndefined()
  await expect(page.locator('.route-q')).toContainText('搜尋地點或規劃路線')
  expect(await page.evaluate(() => window.openedNavigation)).toBeUndefined()
  await page.evaluate(() => { window.denyMock = false })
  await page.locator('[data-tab="map"]').click()
  await plan(page)
  await page.locator('[data-tab="settings"]').click()
  await start()
  await expect.poll(() => page.evaluate(() => window.openedNavigation?.mode)).toBe('foot')
  const options = await page.evaluate(() => window.requestedMock)
  expect(options).toMatchObject({mockLocation:true,source:'mock-navigation',simSpeed:1.25})
  expect(options.simulate.length).toBeGreaterThan(2)
  await expect(page.locator('.walk-panel')).toBeVisible()
  await page.locator('[data-tab="settings"]').click()
  await expect(page.locator('.simulation-state')).toHaveText('Google 地圖')
  await page.locator('[data-dev="stop"]').click()
  await expect(page.locator('.toast').filter({hasText:'已停止所有模擬與守護'})).toBeVisible()
})

test('停止系統模擬會先移除模擬藍點，再顯示剛取得的真實定位', async ({page}) => {
  await mockGuardian(page)
  await page.goto('/')
  const point = page.locator('#map .me-dot')
  await expect(point).toHaveCount(1)
  await page.evaluate(() => window.guardianEvent({
    running:true, simulating:true, source:'mock-navigation', lat:25.0363, lon:121.4318,
  }))
  await expect(point).toHaveCount(1)
  await page.evaluate(() => window.guardianEvent({running:false, phoneRestore:'waiting'}))
  await expect(point).toHaveCount(0)
  await page.locator('[data-tab="settings"]').click()
  await page.evaluate(() => window.guardianEvent({
    running:false, phoneRestore:'ready', lat:24.15, lon:120.67, fixTime:Date.now(),
  }))
  await page.locator('[data-tab="map"]').click()
  await expect(point).toBeVisible()
  await expect(point).toHaveCount(1)
})

test('Android 權限集中，窄螢幕與放大文字時權限列留在畫面內', async ({page}) => {
  await mockGuardian(page)
  await page.goto('/')
  await page.locator('[data-tab="settings"]').click()
  const hub = page.locator('[data-permission-hub]')
  await expect(hub).toBeVisible()
  await expect(hub.locator('button')).toHaveCount(4)
  await page.addStyleTag({content:'.android-settings [data-permission-hub] :is(.cell-title,.cell-sub){font-size:22px}'})
  for (const width of [320, 360, 430]) {
    await page.setViewportSize({width, height:760})
    const overflow = await hub.locator('button').evaluateAll(rows => rows.some(row => {
      const rect = row.getBoundingClientRect()
      return rect.left < 0 || rect.right > window.innerWidth + 1 ||
        [...row.querySelectorAll('.cell-title,.cell-sub')].some(text => text.scrollWidth > text.clientWidth + 1)
    }))
    expect(overflow).toBe(false)
  }
})

test('地圖模擬從開始就使用手機定位，背景回來只依原生里程移動', async ({page}) => {
  await mockGuardian(page)
  await page.goto('/')
  await plan(page)
  await page.locator('[data-act="walk"]').click()
  await page.getByText('程式內模擬', {exact:true}).click()
  await page.getByRole('button', {name:'開始模擬', exact:true}).click()
  const panel = page.locator('.walk-panel')
  await expect(panel).toBeVisible()
  expect(await page.evaluate(() => window.requestedMock)).toMatchObject({
    mockLocation:true, source:'mock-navigation', simSpeed:1.25,
  })
  const progress = () => panel.locator('.walk-prog').evaluate(el => parseFloat(el.style.width))
  expect(await progress()).toBe(0)
  await page.evaluate(() => window.resumeAt(125))
  await expect.poll(progress).toBeGreaterThan(0)
  const first = await progress()
  await panel.locator('[data-w="toggle"]').click()
  expect(await page.evaluate(() => window.lastControl)).toEqual({speed:1.25,paused:true})
  await panel.getByRole('tab',{name:'4×',exact:true}).click()
  expect(await page.evaluate(() => window.lastControl)).toEqual({speed:5,paused:true})
  expect(await progress()).toBe(first)
  await panel.locator('[data-w="toggle"]').click()
  await page.evaluate(() => window.resumeAt(300))
  await expect.poll(progress).toBeGreaterThan(first)
  await page.evaluate(() => window.guardianEvent({running:false,phoneRestore:'waiting'}))
  await expect(panel).toHaveCount(0)
  await expect(page.locator('.walker')).toHaveCount(0)
})

test('手機模擬接上 Google 地圖，保留暫停、倍速及同一個定位服務', async ({page}) => {
  await mockGuardian(page)
  await page.goto('/')
  const settings = page.locator('[data-tab="settings"]')
  const walk = page.locator('[data-dev="walk"]')
  await plan(page)
  await settings.click()
  await walk.click()
  await page.getByText('程式內模擬',{exact:true}).click()
  await page.locator('.as-btn').filter({hasText:'4×'}).click()
  await page.getByRole('button',{name:'開始模擬',exact:true}).click()
  await page.evaluate(() => window.resumeAt(120))
  await expect.poll(() => page.locator('.walk-prog').evaluate(el=>parseFloat(el.style.width))).toBeGreaterThan(0)
  await page.locator('[data-w="toggle"]').click()
  await settings.click()
  await expect(walk).toContainText('程式內')
  await walk.click()
  await page.getByText('Google 地圖上模擬',{exact:true}).click()
  await expect(walk).toContainText('Google 地圖')
  expect(await page.evaluate(()=>window.lastControl)).toEqual({speed:5,paused:true})
  expect(await page.evaluate(()=>window.serviceCalls)).toEqual(['start'])
  await walk.click()
  await page.getByText('停止模擬',{exact:true}).click()
  expect(await page.evaluate(()=>window.serviceCalls)).toEqual(['start','stop'])
})
test('救援頁與距離設定', async ({page}) => {
  await mockGuardian(page)
  await page.setViewportSize({width: 360, height: 780})
  await page.goto('/')
  await page.locator('[data-tab="settings"]').click()
  const distance = page.locator('#alert-distance')
  await expect(page.locator('[data-family]')).toHaveCount(0)
  await expect(distance).toHaveAttribute('step', '10')
  for (const [key,value] of [['Home',10],['ArrowRight',20],['End',100],['ArrowLeft',90]]) {
    await distance.press(key)
    await expect.poll(()=>page.evaluate(()=>JSON.parse(localStorage.getItem('alertPrefs')).distanceMeters)).toBe(value)
  }
  await page.locator('[data-emergency]').click()
  const guide=page.locator('.emergency-guide')
  await expect(guide).toBeVisible()
  await expect(guide.locator('a[href^="tel:"]')).toHaveCount(2)
  await expect(guide).not.toContainText('台灣事故處理指引')
  expect(await guide.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBeTruthy()
  await guide.getByText('事故後續協助', { exact:true }).click()
  await expect(guide.locator('details a')).toBeVisible()
})

test('定位不啟動守候，路線提醒可獨立切換', async ({page}) => {
  await mockGuardian(page)
  await page.goto('/')
  const guard=page.locator('.fab-guard')
  await expect(page.locator('.ap-card')).toBeHidden()
  await page.locator('.sheet-grabber').tap()
  await expect(page.locator('.sheet')).toHaveClass(/mini/)
  await page.locator('[data-act="locate"]').tap()
  await expect(guard).toHaveAttribute('aria-pressed','false')
  await plan(page)
  await page.locator('.nav-start').tap()
  await expect(guard).toHaveAttribute('aria-pressed','false')
  await expect.poll(()=>page.evaluate(()=>Array.isArray(window.filterIds))).toBeTruthy()
  await guard.tap()
  await expect.poll(()=>page.evaluate(()=>window.filterIds)).toBeNull()
  await guard.tap()
  await expect(page.locator('.nav-start')).toHaveText('結束導航')
  await expect.poll(()=>page.evaluate(()=>Array.isArray(window.filterIds))).toBeTruthy()
})
