// 全域狀態：天候／時段模式、目前路線

import DEMO_ROUTE from './data/demo-route.json'

const listeners = new Set()

export const MODE_LABEL = { foot: '步行', bike: '自行車', car: '汽機車' }
export const DEMO = { ...DEMO_ROUTE, mode: 'foot', demo: true }

/** 需要一個位置或路線、但目前是探索模式（沒有路線）時，用 Demo 路線代替。 */
export const routeOrDemo = () => state.route || DEMO

// 每次開啟都從自由瀏覽開始。常用路線由家人模式另行保存。
export const state = { route: null, weather: 'all', period: 'all' }

export function on(listener) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
export function emit(type, payload) {
  listeners.forEach((listener) => listener(type, payload))
}

/** 設定路線；傳 null 進入探索模式（沒有目的地，看地圖範圍內的危險路口）。 */
export function setRoute(route) {
  state.route = route
  emit('route', route)
}

export function setMode(patch) {
  Object.assign(state, patch)
  emit('mode', patch)
}

export const WEATHER_OPTS = [
  { value: 'all', label: '全部' },
  { value: 'clear', label: '晴天', icon: 'sun' },
  { value: 'rain', label: '雨天', icon: 'rain' },
]
export const PERIOD_OPTS = [
  { value: 'all', label: '全天' },
  { value: 'morning', label: '早上' },
  { value: 'day', label: '白天' },
  { value: 'evening', label: '傍晚' },
  { value: 'night', label: '夜間' },
]
export const PERIOD_HINT = {
  all: '全天',
  morning: '6–9 點',
  day: '10–15 點',
  evening: '16–19 點',
  night: '20–5 點',
}
