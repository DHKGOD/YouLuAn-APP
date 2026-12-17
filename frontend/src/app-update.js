
import { registerPlugin } from '@capacitor/core'
import { getServer } from './api.js'
import { $, actionSheet, modal, toastError } from './ui.js'

const AppUpdate = registerPlugin('AppUpdate')

export function connectAppUpdate(page) {
  const check = $('[data-update-check]', page)
  const status = $('.update-status', page)

  check.addEventListener('click', async () => {
    const server = getServer()
    check.disabled = true
    status.textContent = '正在檢查更新…'
    let listener
    try {
      const release = await AppUpdate.check({ server })
      if (!release.available) {
        status.textContent = '目前已是最新版'
        return
      }
      status.textContent = '有新版 ' + release.versionName
      const choice = await actionSheet({
        title: '有路安 ' + release.versionName,
        message: release.allowed ? '下載後會開啟 Android 的更新確認畫面。'
          : '首次更新需允許有路安安裝應用程式。開啟權限後，返回這裡再次檢查。',
        options: [release.allowed
          ? { value: 'install', label: '下載並更新', icon: 'refresh' }
          : { value: 'permission', label: '前往安裝權限設定', icon: 'gear' }],
      })
      if (choice === 'permission') {
        await AppUpdate.openInstallSettings()
        return
      }
      if (choice !== 'install') return
      if (server !== getServer()) {
        status.textContent = '伺服器位址已更改，請重新檢查'
        return
      }
      listener = await AppUpdate.addListener('updateProgress', ({ received, total }) => {
        status.textContent = '下載中 ' + Math.round(received / total * 100) + '%'
      })
      status.textContent = '下載並驗證更新…'
      const result = await AppUpdate.install({ server, versionCode: release.versionCode, sha256: release.sha256 })
      status.textContent = result.confirmed ? '更新完成' : '請在 Android 安裝畫面確認'
    } catch (error) {
      status.textContent = error.message || '更新失敗，請查看更新紀錄'
    } finally {
      if (listener) await listener.remove().catch(() => {})
      check.disabled = false
    }
  })

  $('[data-update-history]', page).addEventListener('click', async () => {
    try {
      const { text } = await AppUpdate.history()
      const content = document.createElement('pre')
      content.className = 't-footnote'
      content.style.whiteSpace = 'pre-wrap'
      content.style.userSelect = 'text'
      content.textContent = text || '目前沒有更新紀錄。'
      modal({ title: '更新紀錄', left: '關閉', content })
    } catch {
      toastError('無法讀取更新紀錄')
    }
  })
}
