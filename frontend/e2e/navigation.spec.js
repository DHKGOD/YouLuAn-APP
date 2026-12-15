
import { expect, test } from '@playwright/test'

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
          'setAlertPrefs', 'walkAlert', 'overlayStatus', 'openNavigation', 'mockLocationStatus', 'openDeveloperSettings'].map(name => ({
          name, rtype: name === 'addListener' ? 'callback' : 'promise',
        })) },
        { name: 'App', methods: [{ name: 'addListener', rtype: 'callback' }, { name: 'removeListener', rtype: 'promise' }] },
      ],
      nativePromise(plugin, method, options) {
        if (method === 'mockLocationStatus') return Promise.resolve({allowed:!window.denyMock})
        if (method === 'openDeveloperSettings') {
          window.openedSettings = true
          return Promise.resolve()
        }
        if (method === 'openNavigation') {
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
          state.running = method === 'start'
          return Promise.resolve({ running: state.running })
        }
        return Promise.resolve({})
      },
      nativeCallback(plugin, method, options, callback) {
        events[options.eventName] = callback
        return Promise.resolve(options.eventName)
      },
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
  const toggle = page.locator('[data-act="toggle-live"]')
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
  await page.locator('[data-act="demo"]').click()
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
  await page.locator('[data-act="demo"]').click()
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
  await page.locator('[data-act="demo"]').click()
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

  await page.locator('[data-act="walk"]').click()
  const panel = page.locator('.walk-panel')
  const simulated = map.locator('.walker')
  await expect(simulated).toHaveCount(1)
  await expect(pin).toBeHidden()
  await page.evaluate(() => window.testGps(25.058, 121.5))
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
  await expect.poll(async () => Math.abs((await end.boundingBox()).x - before.x), { timeout: 20000 }).toBeGreaterThan(100)
  const point = await simulated.boundingBox()
  const controls = await panel.boundingBox()
  expect(point.x).toBeGreaterThan(area.x)
  expect(point.x + point.width).toBeLessThan(area.x + area.width)
  expect(point.y + point.height).toBeLessThan(controls.y)

  await panel.getByRole('button', { name: '結束模擬' }).click()
  await expect(simulated).toHaveCount(0)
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
    await page.locator('[data-dev="nav"]').click()
    await page.getByRole('button', {name:'開始模擬',exact:true}).click()
  }
  await page.locator('[data-dev="nav"]').click()
  await page.getByRole('button', {name:'開啟開發人員選項',exact:true}).click()
  expect(await page.evaluate(() => window.openedSettings)).toBe(true)
  expect(await page.evaluate(() => window.requestedMock)).toBeUndefined()
  await expect(page.locator('.route-q')).toContainText('搜尋地點或規劃路線')
  expect(await page.evaluate(() => window.openedNavigation)).toBeUndefined()
  await page.evaluate(() => { window.denyMock = false })
  await start()
  await expect.poll(() => page.evaluate(() => window.openedNavigation?.mode)).toBe('foot')
  const options = await page.evaluate(() => window.requestedMock)
  expect(options).toMatchObject({mockLocation:true,source:'mock-navigation',simSpeed:1.4})
  expect(options.simulate.length).toBeGreaterThan(2)
  await page.locator('[data-dev="stop"]').click()
  await expect(page.locator('.toast').filter({hasText:'已停止所有模擬與守護'})).toBeVisible()
})
