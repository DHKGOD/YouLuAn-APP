import { version } from '../../package.json'
import { connectAppUpdate } from '../app-update.js'
// 設定：伺服器位址（換雲端不必重新打包）、外觀、後台、關於
import { api, getServer, isIOSWebsite, isNative, normalize, setServer, websiteApiPath } from '../api.js'
import { icon } from '../icons.js'
import { openEmergency } from './emergency.js'
import { emit, on, state } from '../store.js'
import {
  $,
  actionSheet,
  esc,
  fmt,
  makePage,
  segmented,
  toast,
  toastError,
} from '../ui.js'
import {
  guardianAvailable,
  openAndroidAppSettings,
  requestUsagePermissions,
  backgroundUnrestricted,
  mockLocationAllowed,
  openDeveloperSettings,
  guardianPermissions,
  guardianState,
  phoneSimulationActive,
  mapsSimulationLinked,
  unlinkMaps,
  showSimulationInMaps,
  requestOverlay,
  stopGuardian,
  testGuardianAlert,
} from '../guardian.js'
import {
  ALERT_LEVELS,
  ALERT_STYLES,
  alertPrefs,
  setAlertPrefs,
} from '../alerts.js'
import { speak } from '../walk.js'

export function applyTheme(t) {
  if (t === 'auto') delete document.documentElement.dataset.theme
  else document.documentElement.dataset.theme = t
  try {
    localStorage.setItem('theme', t)
  } catch {
    /* ignore */
  }
  window.dispatchEvent(new Event('themechange'))
}
export const savedTheme = () => {
  try {
    return localStorage.getItem('theme') || 'auto'
  } catch {
    return 'auto'
  }
}

/** 測試連線，回傳 health 結果 */
export async function testServer(url) {
  const h = await api('/api/health', { server: normalize(url), timeout: 6000 })
  // 伺服器有回應但資料庫異常時也算失敗（不要存進去）
  if (h?.status !== 'ok' || !h?.database?.ok)
    throw new Error(`伺服器有回應，但資料庫異常：${h?.database?.error || '未知錯誤'}`)
  return h
}

export function settingsView({ openAdmin, devWalk }) {
  const p = makePage({ title: '設定' })
  if (isNative()) p.el.classList.add('android-settings')
  p.body.innerHTML = `
    <div class="section" style="margin-top:4px">
      <div class="section-header">伺服器</div>
      <div class="list">
        <div class="cell" style="--sep-inset:58px">
          <span class="cell-icon" style="background:var(--green)">${icon('wifi')}</span>
          <span class="cell-main"><span class="server-status c-2">尚未測試</span></span>
        </div>
        <button class="cell tappable" data-test style="justify-content:center;color:var(--blue);font-weight:600">測試連線</button>
      </div>
    </div>

    <div class="section">
      <div class="list">
        <button class="cell tappable" data-emergency style="--sep-inset:58px">
          <span class="cell-icon" style="background:#a72525">${icon('plus')}</span>
          <span class="cell-main"><span class="cell-title" style="display:block">緊急救援</span>
          <span class="cell-sub" style="display:block">車禍處理步驟、110／119</span></span>
          <span class="chev">${icon('chevronRight')}</span>
        </button>
      </div>
    </div>

    <div class="section">
      <div class="section-header">危險通知</div>
      <div class="list">
        <button class="cell tappable" data-pref="style" style="--sep-inset:58px">
          <span class="cell-icon" style="background:#000">${icon('sparkles')}</span>
          <span class="cell-main"><span class="cell-title">提醒方式</span></span>
          <span class="cell-value pv-style"></span><span class="chev">${icon('chevronRight')}</span>
        </button>
        <button class="cell tappable" data-pref="level" style="--sep-inset:58px">
          <span class="cell-icon" style="background:var(--orange)">${icon('warningFill')}</span>
          <span class="cell-main"><span class="cell-title">提醒等級</span></span>
          <span class="cell-value pv-level"></span><span class="chev">${icon('chevronRight')}</span>
        </button>
        <div class="cell distance-cell" style="--sep-inset:58px">
          <span class="cell-icon" style="background:var(--teal)">${icon('route')}</span>
          <div class="cell-main">
            <div class="distance-caption"><label for="alert-distance">提前提醒距離</label>
              <output for="alert-distance" class="pv-distance"></output></div>
            <input type="range" id="alert-distance" min="10" max="100" step="10">
            <div class="distance-limits" aria-hidden="true"><span>10 公尺</span><span>100 公尺</span></div>
          </div>
        </div>
        <button class="cell tappable" data-pref="stages" style="--sep-inset:58px">
          <span class="cell-icon" style="background:var(--teal)">${icon('clock')}</span>
          <span class="cell-main"><span class="cell-title">分段提醒</span></span>
          <span class="cell-value pv-stages"></span><span class="chev">${icon('chevronRight')}</span>
        </button>
        <label class="cell" style="--sep-inset:58px">
          <span class="cell-icon" style="background:var(--blue)">${icon('speaker')}</span>
          <span class="cell-main"><span class="cell-title">語音播報</span></span>
          <input type="checkbox" class="ios-switch" data-sw="voice">
        </label>
        <div class="cell distance-cell volume-cell" style="--sep-inset:58px">
          <span class="cell-icon" style="background:var(--blue)">${icon('speaker')}</span>
          <div class="cell-main">
            <div class="distance-caption"><label for="alert-voice-volume">語音播報音量</label>
              <span class="volume-actions"><output for="alert-voice-volume" class="pv-volume"></output>
              <button type="button" class="voice-preview-btn" data-voice-test>試聽音量</button></span></div>
            <input type="range" id="alert-voice-volume" min="20" max="100" step="10">
            <div class="distance-limits" aria-hidden="true"><span>20%</span><span>100%（自動壓低背景音）</span></div>
          </div>
        </div>
        <label class="cell" style="--sep-inset:58px">
          <span class="cell-icon" style="background:var(--green)">${icon('checkmark')}</span>
          <span class="cell-main"><span class="cell-title">通過路口播報「通過」</span></span>
          <input type="checkbox" class="ios-switch" data-sw="passVoice">
        </label>
        <label class="cell" style="--sep-inset:58px">
          <span class="cell-icon" style="background:var(--pink, #ff2d55)">${icon('bolt')}</span>
          <span class="cell-main"><span class="cell-title">提示音</span></span>
          <input type="checkbox" class="ios-switch" data-sw="sound">
        </label>
        <label class="cell" style="--sep-inset:58px">
          <span class="cell-icon" style="background:var(--purple)">${icon('hand')}</span>
          <span class="cell-main"><span class="cell-title">震動</span></span>
          <input type="checkbox" class="ios-switch" data-sw="vibrate">
        </label>
        <button class="cell tappable" data-gtest style="justify-content:center;color:var(--blue);font-weight:600">送出測試提醒</button>
      </div>
      <div class="section-footer pv-hint"></div>
    </div>

    <div class="section" data-permission-hub ${isNative() ? '' : 'hidden'}>
      <div class="section-header">權限與背景執行</div>
      <div class="list">
        <button class="cell tappable" data-permission="usage">
          <span class="cell-icon" style="background:var(--blue)">${icon('location')}</span>
          <span class="cell-main"><span class="cell-title" style="display:block">定位與通知</span>
          </span><span class="permission-result" data-state="usage">…</span>
          <span class="chev">${icon('chevronRight')}</span>
        </button>
        <button class="cell tappable" data-permission="overlay">
          <span class="cell-icon" style="background:var(--teal)">${icon('sparkles')}</span>
          <span class="cell-main"><span class="cell-title" style="display:block">護航小球與懸浮提醒</span>
          </span><span class="permission-result" data-state="overlay">…</span>
          <span class="chev">${icon('chevronRight')}</span>
        </button>
        <button class="cell tappable" data-permission="mock">
          <span class="cell-icon" style="background:var(--green)">${icon('route')}</span>
          <span class="cell-main"><span class="cell-title" style="display:block">模擬位置應用程式</span>
          </span><span class="permission-result" data-state="mock">…</span>
          <span class="chev">${icon('chevronRight')}</span>
        </button>
        <button class="cell tappable" data-permission="battery">
          <span class="cell-icon" style="background:var(--orange)">${icon('gear')}</span>
          <span class="cell-main"><span class="cell-title" style="display:block">背景執行與電池</span>
          </span><span class="permission-result" data-state="battery">…</span>
          <span class="chev">${icon('chevronRight')}</span>
        </button>
      </div>
    </div>

    <div class="section">
      <div class="section-header">開發者選項</div>
      <div class="list">
        <button class="cell tappable" data-dev="walk" style="--sep-inset:58px">
          <span class="cell-icon" style="background:var(--blue)">${icon('route')}</span>
          <span class="cell-main cell-title">模擬導航</span><span class="simulation-state"></span>${icon('chevronRight')}
        </button>
        <button class="cell tappable" data-dev="stop" style="--sep-inset:58px">
          <span class="cell-icon" style="background:var(--gray)">${icon('stop')}</span>
          <span class="cell-main"><span class="cell-title" style="display:block">停止所有模擬與守護</span></span>
        </button>
      </div>

    </div>

    <div class="section">
      <div class="section-header">外觀</div>
      <div class="list"><div class="cell"><div class="seg-theme" style="flex:1"></div></div></div>
    </div>

    ${isNative() ? `
    <div class="section">
      <div class="section-header">App 更新</div>
      <div class="list">
        <button class="cell tappable" data-update-check>
          <span class="cell-icon" style="background:var(--blue)">${icon('refresh')}</span>
          <span class="cell-main"><span class="cell-title">檢查更新</span></span>
          <span class="chev">${icon('chevronRight')}</span>
        </button>
      </div>
      <div class="section-footer update-status" role="status"></div>
    </div>` : ''}
    <div class="section">
      <div class="section-header">資料與系統</div>
      <div class="list">
        <button class="cell tappable" data-admin style="--sep-inset:58px">
          <span class="cell-icon" style="background:var(--indigo)">${icon('database')}</span>
          <span class="cell-main"><span class="cell-title" style="display:block">資料庫狀態</span></span>
          <span class="cell-value db-count"></span><span class="chev">${icon('chevronRight')}</span>
        </button>
        <div class="cell" style="--sep-inset:58px">
          <span class="cell-icon" style="background:var(--purple)">${icon('sparkles')}</span>
          <span class="cell-main"><span class="cell-title" style="display:block">AI 模型</span></span>
          <span class="cell-value ai-ver">—</span>
        </div>
      </div>
    </div>

    <div class="section">
      <div class="app-icon-hero">
        <div class="app-icon">${icon('brand')}</div>
        <div class="t-headline">有路安</div>
        <div class="t-footnote c-2">版本 ${version}（${isNative() ? 'Android App' : '網頁版'}）</div>
      </div>
    </div>`

  if (isNative()) connectAppUpdate(p.el)

  $('.seg-theme', p.el).replaceWith(
    segmented(
      [
        { value: 'auto', label: '自動' },
        { value: 'light', label: '淺色', icon: 'sun' },
        { value: 'dark', label: '深色', icon: 'moon' },
      ],
      savedTheme(),
      applyTheme
    )
  )

  const status = $('.server-status', p.el)
  async function test(manual) {
    const url = getServer()
    status.innerHTML = '測試中…'
    try {
      const h = await testServer(url)
      status.innerHTML = `<span class="live-dot"></span><span style="color:var(--green)">已連線</span><span class="c-2">・資料庫 ${
        h.database.ok ? '正常' : '異常'
      }${Number.isFinite(h.database.latency_ms) ? `・${h.database.latency_ms} ms` : ''}</span>`
      if (manual) {
        toast('伺服器連線正常')
        refreshInfo()
      }
    } catch (e) {
      status.innerHTML = `<span style="color:var(--red)">${icon('warning')} ${esc(
        e.message
      )}</span>`
      if (manual) toastError('目前無法連線到伺服器')
    }
  }
  async function refreshInfo() {
    try {
      const s = await api('/api/admin/stats')
      const acc = s.tables.find((t) => t.table === 'accident')?.rows
      $('.db-count', p.el).textContent = `${fmt.n(acc)} 件事故`
      const models = await api('/api/ai/models')
      // App 的 AI 情境預測使用 cause_scenario（cause_full 只是對照模型）
      const active = models.find((m) => m.is_active && m.name === 'cause_scenario')
      $('.ai-ver', p.el).textContent = active ? `情境預測 v${active.version}` : '尚未訓練'
    } catch {
      /* 離線 */
    }
  }
  if (!guardianAvailable()) {
    for (const row of p.el.querySelectorAll('[data-dev][role="switch"]')) {
      row.removeAttribute('role')
      row.removeAttribute('aria-checked')
      $('.ios-switch', row).remove()
    }
  }
  if (isIOSWebsite()) {
    $('[data-sw="vibrate"]', p.el)?.closest('label')?.remove()
    $('[data-gtest]', p.el)?.remove()
    p.el.querySelectorAll('[data-dev]:not([data-dev="walk"])').forEach(button => button.remove())
    $('[data-admin]', p.el)?.remove()
    const walk = $('[data-dev="walk"]', p.el)
    $('.cell-title', walk).textContent = '模擬導航（網頁前景）'
    const note = document.createElement('div')
    note.className = 'section-footer'
    note.textContent = 'iPhone只提供網站操作。請保持Safari頁面開啟；不提供鎖屏背景守護或App安裝。'
    walk.closest('.section').append(note)
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) renderPerms()
  })

  /* 危險通知 */
  const PREF_OPTS = { style: ALERT_STYLES, level: ALERT_LEVELS,
    stages: [1, 2, 3].map(value => ({ value, label: value + ' 段' })),
  }
  const PREF_TITLE = { style: '提醒方式', level: '提醒等級', stages: '分段提醒' }
  const distance = $('#alert-distance', p.el)
  function showDistance() {
    const label = distance.value + ' 公尺'
    $('.pv-distance', p.el).textContent = label
    distance.setAttribute('aria-valuetext', label)
  }
  distance.addEventListener('input', showDistance)
  distance.addEventListener('change', () => setAlertPrefs({ distanceMeters: distance.valueAsNumber }))
  const voiceVol = $('#alert-voice-volume', p.el)
  const voiceTestBtn = $('[data-voice-test]', p.el)
  function showVoiceVolume() {
    const label = voiceVol.value + '%'
    $('.pv-volume', p.el).textContent = label
    voiceVol.setAttribute('aria-valuetext', label)
  }
  voiceVol.addEventListener('input', showVoiceVolume)
  voiceVol.addEventListener('change', () => setAlertPrefs({ voiceVolume: voiceVol.valueAsNumber }))
  function renderPrefs() {
    const pr = alertPrefs()
    for (const k of Object.keys(PREF_OPTS)) {
      const label = $(`.pv-${k}`, p.el)
      if (label) label.textContent = PREF_OPTS[k].find((o) => o.value === pr[k])?.label.replace('（推薦）', '') || ''
    }
    for (const sw of p.el.querySelectorAll('[data-sw]')) sw.checked = !!pr[sw.dataset.sw]
    distance.value = pr.distanceMeters
    showDistance()
    voiceVol.value = pr.voiceVolume ?? 100
    showVoiceVolume()
    const volOff = pr.style === 'none' || !pr.voice
    voiceVol.disabled = volOff
    if (voiceTestBtn) voiceTestBtn.disabled = volOff
    voiceVol.closest('.volume-cell').style.opacity = volOff ? '.45' : ''
    for (const input of p.el.querySelectorAll('[data-sw], [data-gtest]')) input.disabled = pr.style === 'none'
    // 「通過」播報跟著語音播報：語音關閉時一起停用並調淡。
    const passSwitch = $('[data-sw="passVoice"]', p.el)
    if (passSwitch) {
      passSwitch.disabled = pr.style === 'none' || !pr.voice
      passSwitch.closest('label').style.opacity = passSwitch.disabled ? '.45' : ''
    }
    // 提醒方式為「無」時距離沒有作用，一起停用並調淡。
    distance.disabled = pr.style === 'none'
    distance.closest('.distance-cell').style.opacity = pr.style === 'none' ? '.45' : ''
    $('.pv-hint', p.el).textContent = pr.style === 'none' ? '已關閉危險路口提醒，定位與導航照常運作。' : ''
  }
  async function pickPref(k) {
    const pr = alertPrefs()
    const v = await actionSheet({
      title: PREF_TITLE[k],
      message: k === 'stages' ? '接近路口時最多提醒幾次。車速快或路口密集時會減少播報。' : '',
      value: pr[k],
      options: PREF_OPTS[k].map((o) => ({
        value: o.value,
        label: o.label,
      })),
    })
    if (v !== undefined && v !== pr[k]) {
      await setAlertPrefs({ [k]: v })
      renderPrefs()
    }
  }
  p.el.addEventListener('change', async (e) => {
    const sw = e.target.closest('[data-sw]')
    if (sw) {
      await setAlertPrefs({ [sw.dataset.sw]: sw.checked })
      renderPrefs()
    }
  })
  renderPrefs()

  /* 開發者選項 */
  async function renderPerms() {
    if (!isNative()) return
    const status = (key, value) => {
      const badge = $(`[data-state="${key}"]`, p.el)
      badge.classList.toggle('ready', !!value)
      badge.textContent = value ? '✓' : value == null ? '待確認' : key === 'battery' ? '檢查' : '待設定'
      badge.setAttribute('aria-label', value ? '已設定' : badge.textContent)
    }
    const [permissions, mock, battery] = await Promise.allSettled([
      guardianPermissions(), mockLocationAllowed(), backgroundUnrestricted(),
    ])
    const allowed = value => value === 'granted' || value === true
    const perm = permissions.value
    status('usage', perm && allowed(perm.location) && allowed(perm.notifications))
    status('overlay', perm?.overlay)
    status('mock', mock.value)
    status('battery', battery.value)
  }

  function renderSimulation() {
    if (!guardianAvailable()) return
    $('.simulation-state', p.el).textContent = !phoneSimulationActive() ? '關閉'
      : mapsSimulationLinked() ? 'Google 地圖' : '程式內'
  }
  on(type => {
    if (type === 'guardian' || type === 'maps-link') renderSimulation()
  })

  async function managePermission(kind) {
    try {
      if (kind === 'usage') {
        const result = await requestUsagePermissions()
        if (!result.granted) await openAndroidAppSettings()
      }
      if (kind === 'mock') await openDeveloperSettings()
      if (kind === 'overlay') await requestOverlay()
      if (kind === 'battery') {
        const choice = await actionSheet({
          title: '背景執行與電池',
          message: '三星手機可在應用程式資訊 → 電池選「不受限制」，並在電池 → 背景使用限制中，確認有路安沒有被列為深度休眠。',
          options: [{ value: 'settings', label: '開啟有路安的系統設定', icon: 'gear' }],
        })
        if (choice === 'settings') await openAndroidAppSettings()
      }
    } catch (error) {
      toastError(error.message || '請在 Android 系統設定確認權限')
    } finally {
      renderPerms()
    }
  }

  function showMockLocationSetup() {
    $('[data-permission-hub]', p.el).scrollIntoView({ block: 'start', behavior: 'smooth' })
    $('[data-permission="mock"]', p.el).focus({ preventScroll: true })
    toast('請在「權限與背景執行」設定模擬位置，再回來開始導航', { ms: 5500, icon: 'gear' })
  }

  async function dev(kind) {
    if (kind === 'walk') {
      const active = phoneSimulationActive()
      const option = await actionSheet({
        title: '模擬導航',
        options: [
          { value: 'walk', label: '程式內模擬' },
          { value: 'nav', label: 'Google 地圖上模擬' },
          ...(active ? [{ value: 'stop', label: '停止模擬' }] : []),
        ],
      })
      if (!option) return
      kind = option
      if (active && kind === 'nav') return showSimulationInMaps()
      if (active && kind === 'walk') {
        unlinkMaps()
        return emit('return-to-map')
      }
    }
    if (kind !== 'stop' && (guardianState.running || guardianState.phoneRestore === 'waiting'))
      return toast('請先結束導航、全方位守候或其他模擬')
    if (kind !== 'stop' && guardianAvailable()) {
      try {
        if (!await mockLocationAllowed()) return showMockLocationSetup()
      } catch {
        toastError('無法檢查模擬定位權限，請確認有路安已更新')
        return
      }
    }
    if (!state.route && kind !== 'stop') return toast('請先在地圖規劃路線')
    const r = state.route
    try {
      if (kind === 'walk') {
        const v = await actionSheet({
          title: '模擬導航速度',
          message: `路線：${r.start.name} → ${r.end.name}`,
          value: '10',
          options: [
            { value: '1', label: '1×（實際步行速度）' },
            { value: '4', label: '4×' },
            { value: '10', label: '10×' },
            { value: '30', label: '30×' },
          ],
        })
        if (v) await devWalk?.(+v)
        return
      }
      if (!guardianAvailable()) {
        toast('需要安裝 Android App 才能測試背景功能', { icon: 'shield', color: 'var(--blue)' })
        return
      }
      if (kind === 'stop') {
        emit('stop-all')
        await stopGuardian({ force: true })
        toast('已徹底停止所有模擬與守護', { icon: 'stop', color: 'var(--gray)' })
        return
      }
      if (kind === 'nav') await devWalk(1, true)
    } catch (err) {
      if (err.code === 'MOCK_LOCATION') return showMockLocationSetup()
      toastError(err.message || '無法開始模擬')
    }
  }

  p.el.addEventListener('click', async (e) => {
    const pref = e.target.closest('[data-pref]')?.dataset.pref
    if (pref) return pickPref(pref)
    const d = e.target.closest('[data-dev]')?.dataset.dev
    if (d) {
      const button = e.target.closest('[data-dev]')
      button.disabled = true
      try { await dev(d) }
      catch (error) { toastError(error.message || '無法切換模擬') }
      finally { button.disabled = false; renderSimulation() }
      return
    }
    if (e.target.closest('[data-test]')) test(true)
    if (e.target.closest('[data-admin]')) openAdmin()
    if (e.target.closest('[data-emergency]')) openEmergency()
    const permission = e.target.closest('[data-permission]')?.dataset.permission
    if (permission) return managePermission(permission)
    if (e.target.closest('[data-voice-test]')) {
      const vol = voiceVol.valueAsNumber || alertPrefs().voiceVolume || 100
      await setAlertPrefs({ voiceVolume: vol })
      speak('前方60公尺危險路口', vol)
      return
    }
    if (e.target.closest('[data-gtest]')) {
      // 依設定一起播語音，讓使用者確認聽得到（語音走「媒體音量」，不是鈴聲音量）
      const pr = alertPrefs()
      if (pr.voice) speak('注意，前方80公尺，高風險路口')
      testGuardianAlert()
        .then(() =>
          toast(
            pr.voice
              ? '已送出測試提醒；沒聽到語音請調高「媒體音量」'
              : '已送出測試提醒（語音播報已關閉）',
            { icon: 'shield', color: 'var(--blue)', ms: 4000 }
          )
        )
        .catch((err) => toastError(err.message || '無法送出通知'))
    }
  })

  let shown = false
  return {
    el: p.el,
    onShow() {
      renderSimulation()
      renderPerms()
      if (!shown && getServer()) {
        shown = true
        test(false)
        refreshInfo()
      }
    },
  }
}
