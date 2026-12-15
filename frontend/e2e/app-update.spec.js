
import { test, expect } from '@playwright/test'

test('Android 設定可檢查更新、引導安裝權限，並顯示更新紀錄', async ({ page }) => {
  await page.addInitScript(() => {
    const server = 'https://my-server.example.invalid/PrivateRoute'
    localStorage.setItem('serverUrl', server)
    window.CapacitorCustomPlatform = { name: 'android' }
    const listeners = {}
    const flow = { allowed: false, fail: false, installed: false, logs: [], requests: [] }
    window.updateFlow = flow
    window.Capacitor = {
      PluginHeaders: [
        { name: 'App', methods: [{ name: 'addListener', rtype: 'callback' }, { name: 'removeListener', rtype: 'promise' }] },
        { name: 'AppUpdate', methods: [...['check', 'install', 'openInstallSettings', 'history', 'removeListener']
          .map(name => ({ name, rtype: 'promise' })), { name: 'addListener', rtype: 'callback' }] },
      ],
      nativeCallback(plugin, method, options, callback) {
        listeners[options.eventName] = callback
        return Promise.resolve(options.eventName)
      },
      nativePromise(plugin, method, options) {
        if (plugin !== 'AppUpdate') return Promise.resolve({})
        flow.requests.push({ method, options })
        if (method === 'check') return Promise.resolve({
          versionCode: 205, versionName: '0.2.5', available: !flow.installed, allowed: flow.allowed,
        })
        if (method === 'openInstallSettings') {
          flow.allowed = true
          return Promise.resolve({})
        }
        if (method === 'history') return Promise.resolve({ text: flow.logs.join('\n') })
        if (method === 'install') {
          listeners.updateProgress({ received: 50, total: 100 })
          if (flow.fail) {
            flow.logs.push('SHA-256 驗證失敗')
            return Promise.reject(new Error('更新失敗：SHA-256 驗證失敗'))
          }
          flow.installed = true
          return Promise.resolve({ confirmed: true })
        }
        return Promise.resolve({})
      },
    }
  })
  await page.route('https://my-server.example.invalid/**', async route => {
    await route.fulfill({ json: { status: 'ok', hotspots: [], count: 0 } })
  })
  await page.goto('/')
  await page.locator('[data-tab="settings"]').click()
  const check = page.getByRole('button', { name: '檢查更新' })
  await check.click()
  await page.getByRole('button', { name: '前往安裝權限設定' }).click()
  await expect.poll(() => page.evaluate(() => window.updateFlow.allowed)).toBe(true)

  await page.evaluate(() => { window.updateFlow.fail = true })
  await check.click()
  await page.getByRole('button', { name: '下載並更新' }).click()
  await expect(page.locator('.update-status')).toContainText('SHA-256 驗證失敗')
  await page.getByRole('button', { name: '查看更新紀錄' }).click()
  const history = page.getByRole('dialog', { name: '更新紀錄' })
  await expect(history).toContainText('SHA-256 驗證失敗')
  await history.getByRole('button', { name: '關閉' }).click()

  await page.evaluate(() => { window.updateFlow.fail = false })
  await check.click()
  await page.getByRole('button', { name: '下載並更新' }).click()
  await expect(page.locator('.update-status')).toHaveText('更新完成')
  await check.click()
  await expect(page.locator('.update-status')).toHaveText('目前已是最新版')

  const installs = await page.evaluate(() => window.updateFlow.requests.filter(call => call.method === 'install'))
  expect(installs).toHaveLength(2)
  expect(installs[0].options).toEqual({ server: 'https://my-server.example.invalid/PrivateRoute', versionCode: 205 })
})
