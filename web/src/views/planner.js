// 規劃路線：起點（目前位置或搜尋）、終點（搜尋）；交通方式預設依距離自動決定（可改）；類似 Apple 地圖的路線面板
import { Geolocation } from '@capacitor/geolocation'
import { api } from '../api.js'
import { icon } from '../icons.js'
import { MODE_LABEL, setRoute, state } from '../store.js'
import { $, $$, actionSheet, el, esc, fmt, haptic, modal, toastError } from '../ui.js'

const HERE = { name: '目前位置', here: true }
const AUTO_WALK_M = 2000 // 直線距離 2 公里內預設步行，超過預設汽機車

/** 交通方式「自動」：依起訖點直線距離決定（出發前還沒有速度可判斷）。 */
function autoMode(a, b) {
  if (!a?.lat || !b?.lat) return 'foot'
  const r = Math.PI / 180
  const d =
    6371000 *
    2 *
    Math.asin(
      Math.sqrt(
        Math.sin(((b.lat - a.lat) * r) / 2) ** 2 +
          Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(((b.lon - a.lon) * r) / 2) ** 2
      )
    )
  return d <= AUTO_WALK_M ? 'foot' : 'car'
}

function recent() {
  try {
    return JSON.parse(localStorage.getItem('recentPlaces') || '[]')
  } catch {
    return []
  }
}
function remember(p) {
  if (!p || p.here) return
  const list = [p, ...recent().filter((x) => x.name !== p.name)].slice(0, 6)
  try {
    localStorage.setItem('recentPlaces', JSON.stringify(list))
  } catch {
    /* ignore */
  }
}

async function currentPlace() {
  const pos = await Geolocation.getCurrentPosition({ enableHighAccuracy: true, timeout: 10000 })
  return { name: '目前位置', lat: pos.coords.latitude, lon: pos.coords.longitude, here: true }
}

export function openPlanner({ navigating = false, current = () => null } = {}) {
  const here = () => current() || currentPlace()
  const cur = state.route // 探索模式時是 null
  const useCurrent = navigating || !cur || cur.demo || cur.start.here || cur.start.name === HERE.name
  let from = useCurrent ? (current() || { ...HERE }) : { ...cur.start }
  let to = !cur || cur.demo ? null : { ...cur.end }
  let mode = cur && !cur.demo && !cur.modeAuto ? cur.mode : 'auto' // 'auto' 或使用者手動選的方式
  let active = to ? null : 'to'
  let timer = null
  let seq = 0

  const content = el(`
    <div>
      <div class="list" style="margin-top:6px">
        <div class="cell" style="--sep-inset:44px">
          <span class="dot" style="background:var(--green);width:11px;height:11px"></span>
          <input type="text" class="in-from" placeholder="起點" autocomplete="off" spellcheck="false">
          <button class="nav-btn swap" aria-label="交換起訖點" style="padding:4px">${icon(
            'arrowSwap'
          )}</button>
        </div>
        <div class="cell" style="--sep-inset:44px">
          <span class="dot" style="background:var(--red);width:11px;height:11px"></span>
          <input type="text" class="in-to" placeholder="要去哪裡？例如 苗栗車站" autocomplete="off" spellcheck="false">
        </div>
      </div>
      <button class="mode-pick" type="button"></button>
      <div class="section results" style="margin-top:16px"></div>
      <div style="position:sticky;bottom:0;padding:14px 0 4px;background:linear-gradient(transparent, var(--bg-grouped) 30%)">
        <button class="btn btn-primary btn-block go">${icon('route')}規劃路線並找出危險路口</button>
      </div>
    </div>`)
  const m = modal({ title: '規劃路線', content })
  const inFrom = $('.in-from', content)
  const inTo = $('.in-to', content)
  const results = $('.results', content)
  const go = $('.go', content)

  const MODE_ICON = { foot: 'walk', bike: 'bike', car: 'car' }
  const resolved = () => (mode === 'auto' ? autoMode(from, to) : mode)
  const pick = $('.mode-pick', content)
  function renderMode() {
    const r = resolved()
    pick.innerHTML = `${icon(MODE_ICON[r])}交通方式：${
      mode === 'auto' ? `自動（${MODE_LABEL[r]}）` : MODE_LABEL[r]
    }<span class="caret">${icon('chevronDown')}</span>`
  }
  pick.addEventListener('click', async () => {
    const v = await actionSheet({
      title: '交通方式',
      message: '決定路線走哪些路與所需時間；「自動」依距離：2 公里內步行，超過開車／騎車',
      value: mode,
      options: [
        { value: 'auto', label: '自動（依距離）', icon: 'sparkles' },
        { value: 'foot', label: '步行', icon: 'walk' },
        { value: 'bike', label: '機慢車(有路安)', icon: 'bike' },
        { value: 'car', label: '汽機車', icon: 'car' },
      ],
    })
    if (v) {
      mode = v
      renderMode()
    }
  })

  function sync() {
    inFrom.value = from?.name || ''
    inTo.value = to?.name || ''
    go.disabled = !(from && to)
    renderMode()
  }

  function placeCell(p, i, kind) {
    const ic = p.here ? 'location' : p.demo ? 'route' : kind === 'recent' ? 'clock' : 'mappin'
    const color = p.here
      ? 'var(--blue)'
      : p.demo
      ? 'var(--green)'
      : kind === 'recent'
      ? 'var(--gray)'
      : 'var(--red)'
    const detail = [p.area || p.sub, p.approximate ? '道路位置・未找到門牌' : '', p.source === 'ntpc' ? '新北市政府門牌資料' : ''].filter(Boolean).join('・')
    return `<button class="cell tappable" data-k="${kind}" data-i="${i}" style="--sep-inset:58px">
      <span class="cell-icon" style="background:${color};border-radius:50%">${icon(ic)}</span>
      <span class="cell-main"><span class="cell-title" style="display:block">${esc(p.name)}</span>
      ${
        detail ? `<span class="cell-sub" style="display:block">${esc(detail)}</span>`
          : ''
      }</span></button>`
  }

  let lastResults = []
  function showDefaults() {
    const rec = recent()
    const items = []
    if (active === 'from') items.push(placeCell(HERE, 0, 'here'))
    results.innerHTML = `<div class="section-header">${
      active === 'from' ? '選擇起點' : '請輸入地點或地址'
    }</div><div class="list">${items.join('')}</div>
      ${
        rec.length
          ? `<div class="section-header" style="margin-top:18px">最近</div><div class="list">${rec
              .map((p, i) => placeCell(p, i, 'recent'))
              .join('')}</div>`
          : ''
      }`
  }

  async function search(q, my) {
    results.innerHTML = '<div class="section-header">搜尋中…</div>'
    try {
      const near = from?.here ? (current() || from) : from
      const rows = await api(
        `/api/geo/search?q=${encodeURIComponent(q)}${
          near ? `&lat=${near.lat}&lon=${near.lon}` : ''
        }`,
        { timeout: 15000 }
      )
      if (my !== seq) return
      lastResults = rows
      results.innerHTML = rows.length
        ? `<div class="section-header">搜尋結果</div><div class="list">${rows
            .map((p, i) => placeCell(p, i, 'result'))
            .join('')}</div>`
        : '<div class="section-header">找不到這個地點，換個關鍵字試試（例如「苗栗車站」）</div>'
    } catch (e) {
      if (my === seq)
        results.innerHTML = `<div class="section-header" style="color:var(--red)">${esc(
          e.message
        )}</div>`
    }
  }

  function onInput(which, e) {
    active = which
    if (which === 'from') from = null
    else to = null
    go.disabled = true
    clearTimeout(timer)
    const my = ++seq
    const q = e.target.value.trim()
    if (!q) return showDefaults()
    results.innerHTML = ''
    timer = setTimeout(() => search(q, my), 450)
  }
  inFrom.addEventListener('input', (e) => onInput('from', e))
  inTo.addEventListener('input', (e) => onInput('to', e))
  inFrom.addEventListener('focus', () => {
    clearTimeout(timer)
    seq += 1
    active = 'from'
    inFrom.select()
    if (!inFrom.value || from) showDefaults()
    else onInput('from', { target: inFrom })
  })
  inTo.addEventListener('focus', () => {
    clearTimeout(timer)
    seq += 1
    active = 'to'
    inTo.select()
    if (!inTo.value || to) showDefaults()
    else onInput('to', { target: inTo })
  })

  $('.swap', content).addEventListener('click', () => {
    clearTimeout(timer)
    seq += 1
    results.innerHTML = ''
    ;[from, to] = [to, from]
    haptic(6)
    sync()
  })

  results.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-k]')
    if (!b) return
    const k = b.dataset.k
    clearTimeout(timer)
    const my = ++seq
    let p
    if (k === 'here') {
      try {
        p = await here()
      } catch {
        return toastError('無法取得目前位置，請改用搜尋')
      }
    } else p = k === 'recent' ? recent()[+b.dataset.i] : lastResults[+b.dataset.i]
    if (!p || my !== seq) return
    if (active === 'from') from = p
    else to = p
    haptic(6)
    sync()
    if (!from) {
      active = 'from'
      inFrom.focus()
    } else if (!to) {
      active = 'to'
      inTo.focus()
    } else {
      results.innerHTML = ''
      document.activeElement?.blur()
    }
  })

  go.addEventListener('click', async () => {
    go.disabled = true
    go.innerHTML = '計算路線中…'
    try {
      if (from.here) from = await here()
      const useMode = resolved()
      const r = await api(
        `/api/geo/route?from=${from.lat},${from.lon}&to=${to.lat},${to.lon}&mode=${useMode}`,
        { timeout: 40000 }
      )
      if (!m.el.isConnected || m.el.classList.contains('out') || (state.route !== cur && (!navigating || state.route?.end !== cur?.end))) return
      if (!from.here) remember(from)
      remember(to)
      setRoute({
        name: `${from.name} → ${to.name}`,
        start: { name: from.name, lat: from.lat, lon: from.lon, here: !!from.here },
        end: { name: to.name, lat: to.lat, lon: to.lon },
        points: r.points,
        distance_m: r.distance_m,
        duration_s: r.duration_s,
        mode: useMode,
        modeAuto: mode === 'auto',
        demo: false,
      })
      m.close()
    } catch (e) {
      toastError(e.message)
      go.disabled = false
      go.innerHTML = `${icon('route')}規劃路線並找出危險路口`
    }
  })

  // 起點是「目前位置」時先取得座標，交通方式「自動」才能依距離判斷
  if (from?.here && from.lat == null) {
    Promise.resolve(here())
      .then((p) => {
        if (from?.here) {
          from = p
          renderMode()
        }
      })
      .catch(() => {
        /* 沒有定位：出發時再試 */
      })
  }
  sync()
  showDefaults()
  if (active === 'to') setTimeout(() => inTo.focus(), 450)
  return m
}

export { MODE_LABEL }
