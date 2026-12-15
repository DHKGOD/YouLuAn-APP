
import { expect, test } from '@playwright/test'

test('Android 守護更新座標時跟隨地圖，模擬和查看報告可來回切換', async ({ page }) => {
  await page.addInitScript(api => {
    localStorage.setItem('serverUrl', api || location.origin)
    localStorage.setItem('alertPrefs', JSON.stringify({ voice: false, sound: false, vibrate: false }))
    const state = { running: false }
    const events = {}
    window.CapacitorCustomPlatform = { name: 'android' }
    window.Capacitor = {
      PluginHeaders: [
        { name: 'Guardian', methods: ['addListener', 'removeListener', 'status', 'start', 'stop',
          'setAlertPrefs', 'walkAlert', 'overlayStatus'].map(name => ({
          name, rtype: name === 'addListener' ? 'callback' : 'promise',
        })) },
        { name: 'App', methods: [{ name: 'addListener', rtype: 'callback' }, { name: 'removeListener', rtype: 'promise' }] },
      ],
      nativePromise(plugin, method) {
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
    let fix
    navigator.geolocation.watchPosition = success => {
      fix = success
      return 1
    }
    navigator.geolocation.clearWatch = () => { fix = null }
    window.testGps = (lat, lon) => {
      fix?.({ timestamp: Date.now(), coords: { latitude: lat, longitude: lon, accuracy: 8 } })
      Object.assign(state, { lat, lon })
      events.guardianStatus({ ...state, source: 'guardian', simulating: false })
    }
  }, process.env.E2E_NAV_API)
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
  await expect(page.locator('.hs-list .hs-cell').first()).toBeVisible()
  await page.locator('.ap-quick [data-act="guardian"]').click()
  await page.getByRole('button', { name: '開始守護（使用 GPS）' }).click()
  await expect(page.locator('.guardian-pill')).toBeVisible()
  const map = page.locator('#map')
  const pin = map.locator('.start-dot')
  const gps = map.locator('.me-dot')
  await page.evaluate(() => window.testGps(25.0363, 121.4318))
  await expect(gps).toBeVisible()
  const first = await pin.boundingBox()
  await page.evaluate(() => window.testGps(25.029, 121.450))
  await page.clock.fastForward(1000)
  await page.evaluate(() => window.testGps(25.029, 121.45001))
  await expect.poll(async () => Math.abs((await pin.boundingBox()).x - first.x)).toBeGreaterThan(200)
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
  await expect(pin).toBeVisible()
  expect(errors).toEqual([])
})
