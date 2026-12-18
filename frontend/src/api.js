// 伺服器位址與 API 呼叫。位址存在本機（換到雲端不用重新打包 APK，只要在設定頁改位址）。
import { Capacitor } from '@capacitor/core'

const SERVER_URL_KEY = 'serverUrl'
export const FIXED_SERVER_URL = 'https://without-found-occurs-apparatus.trycloudflare.com/jNgMHa7u7nnOdk5cu3oDdBaNjL7QuXK7oXANGBCJ6U0'

export const isNative = () => Capacitor.isNativePlatform()
export function isIOSWebsite() {
  if (isNative()) return false
  const browser = globalThis.navigator
  const isIphoneOrIpad = /iPhone|iPad|iPod/.test(browser?.userAgent || '')
  const isDesktopIpad = browser?.platform === 'MacIntel' && browser?.maxTouchPoints > 1
  return isIphoneOrIpad || isDesktopIpad
}

export function websiteApiPath() {
  if (isNative()) return ''
  const apiPath = globalThis.document?.querySelector('meta[name="youluan-api-path"]')?.content || ''
  return /^\/[A-Za-z0-9_-]{40,128}$/.test(apiPath) ? apiPath : ''
}

/** App 版固定使用正式伺服器位址；網頁版優先連同來源網站。 */
export function defaultServer() {
  if (isNative()) return FIXED_SERVER_URL
  const path = websiteApiPath()
  if (path) return location.origin + path
  if (!isNative() && location.protocol.startsWith('http') && location.port !== '5173')
    return location.origin
  return FIXED_SERVER_URL
}

export function getServer() {
  if (isNative() || websiteApiPath()) return defaultServer()
  return defaultServer()
}

export function setServer(url) {
  const clean = normalize(url)
  try {
    localStorage.setItem(SERVER_URL_KEY, clean)
  } catch {
    /* 無痕模式等情況 */
  }
  return clean
}

export function normalize(url) {
  // 中文輸入法常打出全形「：．／」或「。」，一律轉成半形並去掉空白
  let serverUrl = (url || '')
    .replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[。､、]/g, '.')
    .replace(/\s+/g, '')
    .replace(/\/+$/, '')
  if (serverUrl && !/^https?:\/\//i.test(serverUrl)) serverUrl = 'http://' + serverUrl
  // 只輸入 IP 時自動補上預設 port 8000
  if (/^https?:\/\/[\d.]+$/i.test(serverUrl)) serverUrl += ':8000'
  return serverUrl
}

export class ApiError extends Error {
  constructor(message, status) {
    super(message)
    this.status = status
  }
}

export async function api(path, { method = 'GET', body, timeout = 12000, server } = {}) {
  const baseUrl = server ?? getServer()
  if (!baseUrl) throw new ApiError('尚未設定伺服器位址', 0)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeout)
  try {
    const response = await fetch(baseUrl + path, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    })
    const data = await response.json().catch(() => null)
    if (!response.ok) {
      let message = `伺服器錯誤（${response.status}）`
      if (data?.detail) {
        message = '資料格式不正確'
        if (typeof data.detail === 'string') message = data.detail
      }
      throw new ApiError(message, response.status)
    }
    return data
  } catch (error) {
    if (error instanceof ApiError) throw error
    if (error.name === 'AbortError') throw new ApiError('連線逾時，請確認網路與伺服器是否正常', 0)
    throw new ApiError('無法連線到伺服器，請到「設定」確認位址', 0)
  } finally {
    clearTimeout(timer)
  }
}

