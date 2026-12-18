import { version } from '../../package.json'
// 設定：伺服器位址（換雲端不必重新打包）、外觀、後台、關於
import { api, getServer, isNative, isWebsite, normalize, setServer, websiteApiPath } from '../api.js'
import { icon } from '../icons.js'
import { openEmergency } from './emergency.js'
import { emit, state } from '../store.js'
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
  GUARDIAN_MODES,
  guardianAvailable,
  guardianMode,
  guardianPermissions,
  guardianState,
  openNavigation,
  overlayAllowed,
  requestOverlay,
  setGuardianMode,
  startGuardian,
  stopGuardian,
  testGuardianAlert,
} from '../guardian.js'
import {
  ALERT_LEVELS,
  ALERT_STYLES,
  alertPrefs,
  setAlertPrefs,
} from '../alerts.js'
import { playVoice, speak } from '../walk.js'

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
  const web = isWebsite()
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
      <div class="section-footer">${web ? '用瀏覽器開啟網址即可使用網頁版，無需安裝。' : '使用管理者提供的 HTTPS 位址，可透過行動網路連線。'}</div>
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
            <div class="distance-limits" aria-hidden="true"><span>20%</span><span>100%</span></div>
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

    <div class="section">
      <div class="section-header">背景守護</div>
      <div class="list">
        <button class="cell tappable" data-gmode style="--sep-inset:58px">
          <span class="cell-icon" style="background:var(--blue)">${icon('shield')}</span>
          <span class="cell-main"><span class="cell-title" style="display:block">交通方式</span></span>
          <span class="cell-value g-mode"></span><span class="chev">${icon('chevronRight')}</span>
        </button>
        <button class="cell tappable" data-overlay style="--sep-inset:58px">
          <span class="cell-icon" style="background:#000">${icon('sparkles')}</span>
          <span class="cell-main"><span class="cell-title" style="display:block">護航小球權限</span></span>
          <span class="cell-value ov-state">—</span><span class="chev">${icon(
            'chevronRight'
          )}</span>
        </button>
      </div>

    </div>

    <div class="section">
      <div class="section-header">開發者選項</div>
      <div class="list">
        <button class="cell tappable" data-dev="walk" style="--sep-inset:58px">
          <span class="cell-icon" style="background:var(--blue)">${icon('walk')}</span>
          <span class="cell-main"><span class="cell-title" style="display:block">模擬導航（App 內）</span>
          <span class="cell-sub" style="display:block">沿目前路線走，接近路口跳提醒；按主畫面鍵會轉到背景繼續</span></span>
          <span class="chev">${icon('chevronRight')}</span>
        </button>
        <button class="cell tappable" data-dev="bg" style="--sep-inset:58px">
          <span class="cell-icon" style="background:var(--indigo)">${icon('shield')}</span>
          <span class="cell-main"><span class="cell-title" style="display:block">背景守護模擬</span>
          <span class="cell-sub" style="display:block">原生服務沿路線模擬；切到其他 App 看護航小球</span></span>
          <span class="chev">${icon('chevronRight')}</span>
        </button>
        <button class="cell tappable" data-dev="nav" style="--sep-inset:58px">
          <span class="cell-icon" style="background:var(--green)">${icon('route')}</span>
          <span class="cell-main"><span class="cell-title" style="display:block">導航護航模擬</span>
          <span class="cell-sub" style="display:block">模擬沿路線移動，同時打開 Google 地圖導航</span></span>
          <span class="chev">${icon('chevronRight')}</span>
        </button>
        <button class="cell tappable" data-dev="stop" style="--sep-inset:58px">
          <span class="cell-icon" style="background:var(--gray)">${icon('stop')}</span>
          <span class="cell-main"><span class="cell-title" style="display:block">停止所有模擬與守護</span></span>
        </button>
        <div class="cell" style="--sep-inset:58px">
          <span class="cell-icon" style="background:var(--green)">${icon('checkCircle')}</span>
          <span class="cell-main"><span class="cell-title" style="display:block">權限狀態</span>
          <span class="cell-sub dev-perm" style="display:block">—</span></span>
        </div>
      </div>
      <div class="section-footer">${web ? '模擬會沿著目前路線移動，可以在原地測試提醒。' : '給開發與展示用：不必真的走路，也能測試提醒、背景執行與 Google 地圖護航。模擬使用地圖頁目前的路線。'}</div>
    </div>

    <div class="section">
      <div class="section-header">外觀</div>
      <div class="list"><div class="cell"><div class="seg-theme" style="flex:1"></div></div></div>
    </div>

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
        ${websiteApiPath() && /Android/i.test(navigator.userAgent) ? `<a class="btn btn-gray btn-block" style="margin:14px 0" download="YouLuAn-${version}.apk" href="${websiteApiPath()}/android-update/YouLuAn-${version}.apk">下載 Android ${version} APK</a>` : ''}
        <div class="t-footnote c-2">版本 ${version}（${isNative() ? 'Android App' : '網頁版'}）</div>
      </div>
    </div>`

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
      if (!web) {
        const s = await api('/api/admin/stats')
        const acc = s.tables.find((t) => t.table === 'accident')?.rows
        $('.db-count', p.el).textContent = `${fmt.n(acc)} 件事故`
      }
      const models = await api('/api/ai/models')
      // App 的 AI 情境預測使用 cause_scenario（cause_full 只是對照模型）
      const active = models.find((m) => m.is_active && m.name === 'cause_scenario')
      $('.ai-ver', p.el).textContent = active ? `情境預測 v${active.version}` : '尚未訓練'
    } catch {
      /* 離線 */
    }
  }
  if (web) {
    $('[data-gmode]', p.el)?.closest('.section')?.remove()
    $('[data-sw="vibrate"]', p.el)?.closest('label')?.remove()
    $('[data-gtest]', p.el)?.remove()
    p.el.querySelectorAll('[data-dev]:not([data-dev="walk"])').forEach(button => button.remove())
    $('[data-admin]', p.el)?.remove()
    const walk = $('[data-dev="walk"]', p.el)
    $('.cell-title', walk).textContent = '模擬導航（網頁前景）'
    $('.cell-sub', walk).textContent = '離開網頁或鎖屏時暫停'
  }

  const renderMode = () => {
    const label = $('.g-mode', p.el)
    if (label) label.textContent = GUARDIAN_MODES.find((m) => m.value === guardianMode()).label
  }
  async function pickMode() {
    const v = await actionSheet({
      title: '背景守護：交通方式',
      message: '決定多遠開始提醒；搭大眾運輸時不提醒',
      value: guardianMode(),
      options: GUARDIAN_MODES,
    })
    if (v) {
      setGuardianMode(v)
      renderMode()
    }
  }
  renderMode()
  async function renderOverlay() {
    if (web) return
    try {
      $('.ov-state', p.el).textContent = (await overlayAllowed()) ? '已開啟' : '未開啟'
    } catch {
      /* 網頁版 */
    }
  }
  renderOverlay()
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      renderOverlay()
      renderPerms()
    }
  }) // 從系統設定頁回來時更新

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
    if (web) {
      $('.dev-perm', p.el).textContent = '定位由瀏覽器授權，鎖屏及切到背景時暫停提醒。'
      return
    }
    try {
      const s = await guardianPermissions()
      const ok = (v) => (v === 'granted' || v === true ? '✓' : '✕')
      $('.dev-perm', p.el).textContent = `定位 ${ok(s.location)}・通知 ${ok(
        s.notifications
      )}・懸浮視窗 ${ok(s.overlay)}`
    } catch {
      /* 舊版 App */
    }
  }
  renderPerms()
  async function dev(kind) {
    if (!state.route && kind !== 'stop') return toast('請先在地圖規劃路線')
    const r = state.route
    // 開發測試用：比實際快約 3 倍，幾十秒內就會經過第一個危險路口
    const sim = {
      simulate: r?.points,
      simSpeed: r?.mode === 'car' ? 28 : r?.mode === 'bike' ? 15 : 12,
      mode: r?.mode,
    }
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
        if (v) devWalk?.(+v)
        return
      }
      if (!guardianAvailable()) {
        toast('需要安裝 Android App 才能測試背景功能', { icon: 'shield', color: 'var(--blue)' })
        return
      }
      if (kind === 'stop') {
        await stopGuardian()
        document.querySelector('.walk-panel [data-w="stop"]')?.click()
        toast('已停止所有模擬與守護', { icon: 'stop', color: 'var(--gray)' })
        return
      }
      if (guardianState.running) await stopGuardian()
      await startGuardian(sim)
      if (kind === 'bg') {
        toast('背景模擬已開始：按主畫面鍵切到其他 App，接近危險路口時會跳出提醒', {
          icon: 'shield',
          color: 'var(--indigo)',
          ms: 5000,
        })
      } else {
        toast('模擬已開始，正在打開 Google 地圖導航', {
          icon: 'route',
          color: 'var(--green)',
          ms: 3000,
        })
        setTimeout(
          () =>
            openNavigation(r.end, r.mode).catch((err) => toastError(err.message || '無法打開地圖')),
          900
        )
      }
      if (!(await overlayAllowed()))
        setTimeout(
          () =>
            toast('懸浮視窗權限未開啟：只會有系統通知，看不到護航小球', {
              icon: 'sparkles',
              color: '#000',
              ms: 5000,
            }),
          1200
        )
    } catch (err) {
      toastError(err.message || '無法開始模擬')
    }
  }

  p.el.addEventListener('click', (e) => {
    const pref = e.target.closest('[data-pref]')?.dataset.pref
    if (pref) return pickPref(pref)
    const d = e.target.closest('[data-dev]')?.dataset.dev
    if (d) return dev(d)
    if (e.target.closest('[data-test]')) test(true)
    if (e.target.closest('[data-admin]')) openAdmin()
    if (e.target.closest('[data-emergency]')) openEmergency()
    if (e.target.closest('[data-gmode]')) pickMode()
    if (e.target.closest('[data-overlay]'))
      requestOverlay()
        .then((r) => {
          if (r?.allowed) toast('小球提醒已開啟', { icon: 'sparkles', color: '#000' })
          else
            toast('請在接下來的頁面開啟「有路安」的權限，再回到 App', {
              icon: 'sparkles',
              color: '#000',
              ms: 5000,
            })
        })
        .catch((err) => toastError(err.message))
    if (e.target.closest('[data-voice-test]')) {
      const vol = voiceVol.valueAsNumber || alertPrefs().voiceVolume || 100
      setAlertPrefs({ voiceVolume: vol })
      playVoice(60, '前方60公尺危險路口')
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
      if (!shown && getServer()) {
        shown = true
        test(false)
        refreshInfo()
      }
    },
  }
}
