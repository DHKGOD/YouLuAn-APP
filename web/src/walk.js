// 語音檔約 500 KB，改成第一次需要時才載入，首頁不必等它下載。
let voiceClips = null, voiceLoading = null
function loadVoiceClips() {
  voiceLoading ??= import('./data/voice-tw.json')
    .then(module => (voiceClips = module.default))
    .catch(() => { voiceLoading = null; return null })
  return voiceLoading
}
import { startZone, advance, leadMeters } from './stages.js'
// 模擬行走：藍點沿目前路線移動，接近危險路口時「語音＋提示音＋紅框」提醒
// （平板常沒有 GPS 與震動，所以用模擬位置與畫面、聲音提醒）
import { App as CapApp } from '@capacitor/app'
import { TextToSpeech } from '@capacitor-community/text-to-speech'
import { isNative } from './api.js'
import { guardianState, handoffWalk, takeBackWalk, walkAlert } from './guardian.js'
import { alertPrefs, levelPasses } from './alerts.js'
import { icon } from './icons.js'
import { L, followPosition, simulationMarker } from './map-utils.js'
import { $, toast, LEVEL, el, esc, fmt, haptic, segmented } from './ui.js'

const TRANSPORT = [
  { routeMode: 'foot', icon: 'walk', label: '步行', kmh: 4.5, tip: '過馬路前左右看，別低頭看手機' },
  { routeMode: 'bike', icon: 'bike', label: '腳踏車', kmh: 16, tip: '請減速，注意左右來車與開車門' },
  { routeMode: 'bike', icon: 'scooter', label: '機車', kmh: 36, tip: '接近路口請減速，注意轉彎車' },
  { routeMode: 'car', icon: 'car', label: '開車', kmh: 54, tip: '請減速，注意轉彎車與機車' },
  { routeMode: 'transit', icon: 'train', label: '高鐵', title: '高鐵／快線捷運', kmh: 250 },
]

function cumulative(points) {
  const R = 6371000
  const out = [0]
  for (let i = 1; i < points.length; i++) {
    const [a, b] = [points[i - 1], points[i]]
    const dLat = ((b[0] - a[0]) * Math.PI) / 180
    const dLon = ((b[1] - a[1]) * Math.PI) / 180
    const x =
      Math.sin(dLat / 2) ** 2 +
      Math.cos((a[0] * Math.PI) / 180) * Math.cos((b[0] * Math.PI) / 180) * Math.sin(dLon / 2) ** 2
    out.push(out[i - 1] + 2 * R * Math.asin(Math.sqrt(x)))
  }
  return out
}

function positionAt(points, cum, d) {
  let i = cum.findIndex((c) => c >= d)
  if (i <= 0) return points[i === 0 ? 0 : points.length - 1]
  const t = (d - cum[i - 1]) / Math.max(1e-6, cum[i] - cum[i - 1])
  return [
    points[i - 1][0] + (points[i][0] - points[i - 1][0]) * t,
    points[i - 1][1] + (points[i][1] - points[i - 1][1]) * t,
  ]
}

let audioCtx
// iPhone 靜音鍵會讓 Web Audio 沒聲音；Safari 16.4+ 可改成播放類別，提醒照常發聲。
function usePlaybackSession() {
  try {
    if (navigator.audioSession && navigator.audioSession.type !== 'playback') navigator.audioSession.type = 'playback'
  } catch {
    /* 舊版瀏覽器沒有 audioSession */
  }
}
export function prepareAlertSound() {
  usePlaybackSession()
  loadVoiceClips()
  try {
    audioCtx ??= new (window.AudioContext || window.webkitAudioContext)()
    audioCtx.resume().catch(() => {})
  } catch {
    /* 畫面提醒不依賴音效裝置。 */
  }
}
// 鎖屏回來後 iOS 會把音效通道設成 suspended／interrupted，需要下一次觸碰才能恢復。
function rearmAudio() {
  if (audioCtx && audioCtx.state !== 'running') {
    usePlaybackSession()
    audioCtx.resume().catch(() => {})
  }
}
document.addEventListener('pointerdown', rearmAudio, { capture: true, passive: true })
document.addEventListener('touchend', rearmAudio, { capture: true, passive: true })

// 定位回呼沒有點擊手勢，改用點擊時已啟用的音效通道，語音和提示音共用。
let announcement, generation = 0
const decoded = new Map()
let ttsActive = false
export function stopVoice() {
  generation++
  announcement?.stop()
  announcement = null
  if (ttsActive) {
    ttsActive = false
    try { window.speechSynthesis?.cancel() } catch {}
    if (isNative()) TextToSpeech.stop().catch(() => {})
  }
}
export async function playVoice(key, text, delay = 0) {
  stopVoice()
  const id = generation
  try {
    prepareAlertSound()
    const clips = voiceClips || await loadVoiceClips()
    if (!audioCtx || !clips?.[key]) throw Error()
    if (audioCtx.state !== 'running') await audioCtx.resume()
    if (!decoded.has(key)) {
      const bytes = Uint8Array.from(atob(clips[key]), ch => ch.charCodeAt(0))
      decoded.set(key, await audioCtx.decodeAudioData(bytes.buffer))
    }
    if (id !== generation || document.hidden) return
    const source = audioCtx.createBufferSource()
    const gain = audioCtx.createGain()
    const volPct = alertPrefs().voiceVolume ?? 100
    gain.gain.value = Math.max(0.2, Math.min(1.0, volPct / 100))
    source.buffer = decoded.get(key)
    source.playbackRate.value = 1.15
    source.connect(gain).connect(audioCtx.destination)
    announcement = source
    source.start(audioCtx.currentTime + delay)
  } catch {
    if (id === generation && !document.hidden) speak(text)
  }
}
/** 距離預警語音文字：「前方 N 公尺危險」，5 公尺內改說「前方危險」（取最近 5 公尺，和 App 一致）。 */
export function distanceVoiceText(range) {
  if (range < 5) return '前方危險'
  return `前方${Math.max(5, Math.round(range / 5) * 5)}公尺危險`
}
export function sayDistance(range, sound) {
  // 距離預警改用 TTS 播「前方 N 公尺危險」（舊預錄音檔會唸出「注意…路口」，不再使用）。
  stopVoice()
  const id = generation
  const say = () => { if (id === generation && !document.hidden) speak(distanceVoiceText(range)) }
  if (sound) setTimeout(say, 400)
  else say()
}

/** 通過路口：輕柔的單音，取代突兀的「通過」語音。 */
export function playPassTone() {
  try {
    audioCtx ??= new (window.AudioContext || window.webkitAudioContext)()
    const t0 = audioCtx.currentTime
    const o = audioCtx.createOscillator()
    const g = audioCtx.createGain()
    o.type = 'sine'
    o.frequency.setValueAtTime(740, t0)
    o.frequency.exponentialRampToValueAtTime(520, t0 + 0.25)
    g.gain.setValueAtTime(0.0001, t0)
    g.gain.exponentialRampToValueAtTime(0.12, t0 + 0.03)
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.3)
    o.connect(g).connect(audioCtx.destination)
    o.start(t0)
    o.stop(t0 + 0.32)
  } catch {
    /* 沒有音效裝置 */
  }
}
window.addEventListener('alert-prefs', ({detail}) => {
  if (!detail.voice || detail.style === 'none') stopVoice()
  else prepareAlertSound()
})
document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopVoice()
  else audioCtx?.resume().catch(() => {})
})

export { beep as playAlertSound }
function beep() {
  try {
    audioCtx ??= new (window.AudioContext || window.webkitAudioContext)()
    const t0 = audioCtx.currentTime
    ;[0, 0.22].forEach((off) => {
      const o = audioCtx.createOscillator()
      const g = audioCtx.createGain()
      o.type = 'sine'
      o.frequency.setValueAtTime(880, t0 + off)
      o.frequency.exponentialRampToValueAtTime(1320, t0 + off + 0.12)
      g.gain.setValueAtTime(0.0001, t0 + off)
      g.gain.exponentialRampToValueAtTime(0.35, t0 + off + 0.02)
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + off + 0.18)
      o.connect(g).connect(audioCtx.destination)
      o.start(t0 + off)
      o.stop(t0 + off + 0.2)
    })
  } catch {
    /* 沒有音效裝置 */
  }
}

export async function speak(text) {
  ttsActive = true
  try {
    if (isNative()) {
      await TextToSpeech.stop().catch(() => {})
      await TextToSpeech.speak({
        text,
        lang: 'zh-TW',
        rate: 1.0,
        pitch: 1.0,
        volume: 1.0,
        category: 'ambient',
      })
    } else if ('speechSynthesis' in window) {
      speechSynthesis.cancel()
      speechSynthesis.resume?.()
      const u = new SpeechSynthesisUtterance(text)
      u.lang = 'zh-TW'
      const voices = speechSynthesis.getVoices?.() || []
      const voice = voices.find(v => /^zh[-_]TW/i.test(v.lang)) || voices.find(v => /^zh/i.test(v.lang))
      if (voice) u.voice = voice
      u.onerror = event => {
        if (!['interrupted', 'canceled'].includes(event.error)) toast('語音無法播放，請檢查手機中文語音設定')
      }
      speechSynthesis.speak(u)
    } else toast('此瀏覽器不支援語音播報')
  } catch {
    toast('語音無法播放，請檢查手機中文語音設定')
  }
}

export function sameJunction(a, b) {
  const roads = road => String(road.name || '').replace(/\s+/g, '').split(/[/／]/).sort()
  const first = roads(a), second = roads(b)
  const distance = L.latLng(a.lat, a.lon).distanceTo([b.lat, b.lon])
  if (first.length > 1 && second.length > 1) return first.join('/') === second.join('/') && distance <= 70
  return distance <= 35
}

export function showRiskBubble(road, meters, open) {
  document.querySelector('.risk-bubble')?.remove()
  const button = document.createElement('button')
  button.className = 'risk-bubble'
  button.textContent = '⚠ ' + meters + 'm'
  button.setAttribute('aria-label', road.name + '，距離 ' + meters + ' 公尺')
  button.onclick = () => { button.remove(); open?.(road) }
  document.body.appendChild(button)
  setTimeout(() => button.remove(), 6000)
}

export function startWalk({
  map,
  hotspots,
  route: ROUTE,
  onOpenReport,
  onStop,
  onProgress,
  speed: initialSpeed,
}) {
  let prefs = alertPrefs() // 設定頁「危險通知」
  if (!map || document.querySelector('.walk-panel')) return
  const cum = cumulative(ROUTE.points)
  const total = cum.at(-1)
  let lineDistance = -1, lineTime = -Infinity, segment = 1
  if (!(total > 0)) throw new Error('起點和終點不能相同')
  let transportIndex = Math.max(0, TRANSPORT.findIndex((mode) => mode.routeMode === ROUTE.mode))
  let transport = TRANSPORT[transportIndex]
  let dist = 0
  let speed = [1, 4, 10, 30].includes(initialSpeed) ? initialSpeed : 4
  let playing = true
  let reverse = false
  let last = performance.now()
  const alerted = new Set()
  let zone, lastWarning = -Infinity
  let frame = null
  let alertTimer = null
  const orderedHotspots = hotspots.filter((road) => Number.isFinite(road.along_m))
    .sort((a, b) => a.along_m - b.along_m)
  const marker = L.marker(ROUTE.points[0], { icon: simulationMarker(transport.icon), zIndexOffset: 2000 }).addTo(map)

  const panel = el(`
    <div class="walk-panel" style="position:fixed;left:12px;right:12px;bottom:calc(var(--tabbar-h) + 12px);z-index:60;max-width:560px;margin:0 auto">
      <div class="walk-alert" style="display:none;margin-bottom:10px"></div>
      <div class="glass-card" style="flex-direction:column;align-items:stretch;gap:10px;padding:14px">
        <div style="display:flex;align-items:center;gap:12px">
          <span class="cell-icon walk-mode-icon" style="background:var(--blue);width:40px;height:40px;border-radius:12px;font-size:22px">${icon(transport.icon)}</span>
          <div style="flex:1;min-width:0">
            <div class="t-headline walk-title"></div>
            <div class="t-footnote c-2 walk-speed-value"></div>
            <div class="t-footnote c-2 walk-next">準備出發</div>
          </div>
          <button class="fab" data-w="reverse" aria-label="倒退模擬" title="倒退模擬" style="border-radius:50%;width:44px;height:44px;background:var(--fill);font-weight:700">◀</button>
          <button class="fab" data-w="toggle" aria-label="暫停模擬" style="border-radius:50%;width:44px;height:44px;background:var(--fill)">${icon(
            'pause'
          )}</button>
          <button class="fab" data-w="stop" aria-label="結束模擬" style="border-radius:50%;width:44px;height:44px;background:var(--fill);color:var(--red)">${icon(
            'xmark'
          )}</button>
        </div>
        <button type="button" class="walk-fold link-btn" data-w="fold" aria-expanded="true" aria-controls="walk-options">收起控制</button>
        <div id="walk-options">
          <div class="hbar-track" style="height:6px"><div class="walk-prog" style="height:100%;width:0;background:var(--blue);border-radius:3px"></div></div>
          <div class="walk-transport">
            <input type="range" min="0" max="${TRANSPORT.length - 1}" step="1" value="${transportIndex}" aria-label="交通方式">
            <div class="walk-transport-labels">
              ${TRANSPORT.map((mode, i) => `<button type="button" data-transport="${i}" aria-label="${mode.title || mode.label}">${mode.label}</button>`).join('')}
            </div>
            <div class="t-footnote c-2 walk-rail-note" hidden>沿目前路線比較快速軌道的速度，道路提醒暫停。</div>
          </div>
          <div class="seg-speed"></div>
        </div>
      </div>
    </div>`)
  document.body.appendChild(panel)
  function updatePosition(point, zoom) {
    marker.setLatLng(point)
    if (panel.getClientRects().length) followPosition(map, point, { panel, zoom })
  }
  updatePosition(ROUTE.points[0], 17)
  const slider = $('.walk-transport input', panel)
  function renderTransport() {
    const label = transport.title || transport.label
    $('.walk-title', panel).textContent = `模擬${label}`
    $('.walk-speed-value', panel).textContent = `${transport.kmh} km/h × ${speed} 倍速`
    slider.value = String(transportIndex)
    slider.setAttribute('aria-valuetext', `${label}，${transport.kmh} 公里每小時`)
    $('.walk-rail-note', panel).hidden = transport.routeMode !== 'transit'
    panel.querySelectorAll('[data-transport]').forEach((button) => {
      button.setAttribute('aria-pressed', String(+button.dataset.transport === transportIndex))
    })
  }
  function changeTransport(index) {
    if (index === transportIndex || !TRANSPORT[index]) return
    transportIndex = index
    transport = TRANSPORT[index]
    last = performance.now()
    marker.setIcon(simulationMarker(transport.icon))
    $('.walk-mode-icon', panel).innerHTML = icon(transport.icon)
    if (transport.routeMode === 'transit') {
      clearAlert()
      zone = null
      stopVoice()
      window.speechSynthesis?.cancel()
    }
    renderTransport()
  }
  slider.addEventListener('input', () => changeTransport(Number(slider.value)))
  renderTransport()
  $('.seg-speed', panel).replaceWith(
    segmented(
      [
        { value: '1', label: '1×' },
        { value: '4', label: '4×' },
        { value: '10', label: '10×' },
        { value: '30', label: '30×' },
      ],
      String(speed),
      (v) => {
        speed = +v
        last = performance.now()
        renderTransport()
      }
    )
  )

  // 第一次互動時解鎖音效（瀏覽器規定要使用者觸發）
  if (prefs.sound || prefs.voice) prepareAlertSound()

  function renderReverseButton() {
    const button = $('[data-w="reverse"]', panel)
    if (!button) return
    button.style.background = reverse ? '#0284c7' : 'var(--fill)'
    button.style.color = reverse ? '#fff' : ''
    button.setAttribute('aria-pressed', String(reverse))
    button.setAttribute('aria-label', reverse ? '切回前進' : '倒退模擬')
  }

  function setPlaybackButton(label, symbol) {
    const button = $('[data-w="toggle"]', panel)
    button.innerHTML = icon(symbol)
    button.setAttribute('aria-label', label)
  }

  function pause() {
    if (!playing) return
    playing = false
    setPlaybackButton('繼續模擬', 'play')
  }

  function clearAlert() {
    clearTimeout(alertTimer)
    frame?.remove()
    frame = null
    $('.walk-alert', panel).style.display = 'none'
  }

  function showAlert(h, meters) {
    if (isNative() && prefs.vibrate) haptic(300)
    if (prefs.style !== 'none' && prefs.sound) beep()
    walkAlert(h, meters, transport.tip)
    // 語音短一點：只說距離與風險等級（和背景守護一致），路名與事故數看畫面上的紅色卡片
    const m = Math.max(5, Math.round(meters / 5) * 5)
    if (prefs.voice) sayDistance(meters, prefs.sound)
    if (prefs.style === 'bubble') return showRiskBubble(h, m, onOpenReport)
    frame?.remove()
    frame = document.body.appendChild(el('<div class="alert-frame"></div>'))
    const box = $('.walk-alert', panel)
    box.style.display = 'block'
    box.innerHTML = `
      <button class="glass-card" data-w="open" style="width:100%;text-align:left;border:2px solid var(--red);animation:pop-in .4s var(--spring)">
        <span class="cell-icon" style="background:var(--red);width:40px;height:40px;border-radius:12px;font-size:22px">${icon(
          'warningFill'
        )}</span>
        <span style="flex:1;min-width:0">
          <span class="t-headline" style="display:block;color:var(--red)">前方危險路口・${
            LEVEL[h.level].label
          }</span>
          <span class="t-subhead" style="display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(
            h.name
          )}・${h.filtered_count} 件事故</span>
        </span>
        <span class="chev">${icon('chevronRight')}</span>
      </button>`
    box.firstElementChild.__h = h
    clearTimeout(alertTimer)
    alertTimer = setTimeout(clearAlert, 6000)
  }

  function tick(now) {
    if (!panel.isConnected) return
    const dt = Math.min(0.1, (now - last) / 1000)
    last = now
    if (playing) {
      const previousDist = dist
      if (reverse) {
        dist = Math.max(0, dist - (transport.kmh / 3.6) * speed * dt)
        zone = null
        lastWarning = -Infinity
        for (const road of orderedHotspots) {
          if (road.along_m >= dist - 20) alerted.delete(road.id)
        }
        if (dist <= 0) {
          reverse = false
          playing = false
          renderReverseButton()
          setPlaybackButton('繼續模擬', 'play')
        }
      } else {
        dist = Math.min(total, dist + (transport.kmh / 3.6) * speed * dt)
      }
      const pos = positionAt(ROUTE.points, cum, dist)
      if (dist < lineDistance) segment = 1
      if (dist < lineDistance || dist === total || (dist - lineDistance >= 1 && now - lineTime >= 100)) {
        while (segment < cum.length - 1 && cum[segment] <= dist) segment++
        onProgress?.(pos, segment)
        lineDistance = dist
        lineTime = now
      }
      updatePosition(pos)
      $('.walk-prog', panel).style.width = `${(dist / total) * 100}%`
      const ahead = orderedHotspots.find((road) => road.along_m >= dist - 10)
      if (reverse) {
        $('.walk-next', panel).textContent = `倒退中・距離起點 ${fmt.dist(dist)}（切回前進會重新提醒）`
      } else if (transport.routeMode === 'transit') {
        $('.walk-next', panel).textContent = `剩 ${fmt.dist(total - dist)}`
      } else {
        $('.walk-next', panel).textContent = ahead
          ? `下一個危險路口：${ahead.name}（${fmt.dist(Math.max(0, ahead.along_m - dist))}）`
          : `沒有更多危險路口・剩 ${fmt.dist(total - dist)}`
        // 加速時也比對這一格移動經過的路口，避免跨過才檢查。
        const currentMps = (transport.kmh / 3.6) * speed
        const danger = orderedHotspots.find((road) => road.along_m >= previousDist - 10
          && road.along_m <= dist + prefs.distanceMeters + leadMeters(currentMps, prefs.distanceMeters)
          && !alerted.has(road.id) && levelPasses(road.level, prefs))
        const now = performance.now()
        if (zone && !levelPasses(zone.road.level, prefs)) zone = null
        if (danger && now - lastWarning >= 3000) {
          for (const other of orderedHotspots) {
            if (sameJunction(danger, other))
              alerted.add(other.id)
          }
          const range = Math.max(0, danger.along_m - dist)
          zone = startZone(danger, range, now, prefs, 0, 0, currentMps)
          lastWarning = now
          showAlert(danger, range)
        } else if (zone) {
          const ahead = zone.road.along_m - dist
          // 加速時一格可能從 +22 公尺直接跳到 −15 公尺：用這一格走過的線段算最接近距離。
          const low = Math.min(previousDist, dist), high = Math.max(previousDist, dist)
          const closest = zone.road.along_m >= low && zone.road.along_m <= high ? 0
            : Math.min(Math.abs(zone.road.along_m - previousDist), Math.abs(ahead))
          zone.minimum = Math.min(zone.minimum, closest)
          const step = advance(zone, {range: Math.abs(ahead), ahead, accuracy: 0,
            speed: transport.kmh / 3.6 * speed, now, sample: now, approaching: ahead > 0}, prefs)
          if (step === 'warn') {
            lastWarning = now
            showAlert(zone.road, ahead)
          } else if (step === 'pass' || step === 'reset') {
            // 密集路口：前方緊接著還有危險路口就先不說「通過」，整區離開才說一次。
            const next = step === 'pass' && orderedHotspots.find((road) => road.id !== zone.road.id
              && !sameJunction(road, zone.road) && levelPasses(road.level, prefs)
              && road.along_m > dist - 10 && road.along_m - dist <= prefs.distanceMeters + 30)
            if (next && alerted.has(next.id)) {
              zone = startZone(next, Math.max(0, next.along_m - dist), now, prefs)
            } else {
              if (step === 'pass' && !next && !danger && prefs.voice && prefs.passVoice !== false
                && total - dist > 10) playVoice('pass', '通過')
              zone = null
            }
          }
        }
      }
      if (dist >= total) {
        playing = false
        if (prefs.voice) speak(`已抵達目的地，${ROUTE.end.name}`)
        $('.walk-next', panel).textContent = `已抵達 ${ROUTE.end.name}`
        setPlaybackButton('重新模擬', 'refresh')
      }
    }
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)

  panel.addEventListener('click', (e) => {
    const modeButton = e.target.closest('[data-transport]')
    if (modeButton) return changeTransport(Number(modeButton.dataset.transport))
    const w = e.target.closest('[data-w]')?.dataset.w
    if (w === 'reverse') {
      reverse = !reverse
      playing = true
      zone = null
      lastWarning = -Infinity
      for (const road of orderedHotspots) {
        if (road.along_m >= dist - 20) alerted.delete(road.id)
      }
      last = performance.now()
      renderReverseButton()
      setPlaybackButton('暫停模擬', 'pause')
    }
    if (w === 'toggle') {
      if (dist >= total) {
        dist = 0
        alerted.clear()
        zone = null
        lastWarning = -Infinity
        reverse = false
        renderReverseButton()
        playing = true
      } else {
        playing = !playing
      }
      last = performance.now()
      setPlaybackButton(playing ? '暫停模擬' : '繼續模擬', playing ? 'pause' : 'play')
    }
    if (w === 'fold') {
      const button = e.target.closest('[data-w]')
      const options = $('#walk-options', panel)
      options.hidden = !options.hidden
      button.setAttribute('aria-expanded', String(!options.hidden))
      button.textContent = options.hidden ? '展開控制' : '收起控制'
      updatePosition(marker.getLatLng())
    }
    if (w === 'stop') stop()
    if (w === 'open') onOpenReport?.(e.target.closest('[data-w]').__h)
  })

  /* 切到背景（按主畫面鍵、開 Google 地圖）：交給原生服務繼續模擬並跳通知 */
  let handoff = null // { base: 交出時已走的距離 }
  let handing = null // 交接中的 Promise（避免切換太快時順序錯亂）
  const listeners = []
  const pauseWebsite = () => {
    if (isNative() || !document.hidden || !playing) return
    pause()
    $('.walk-next', panel).textContent = '模擬已暫停，回來後按播放繼續'
    try { speechSynthesis.cancel() } catch {}
  }
  const updatePrefs = event => {
    prefs = event.detail
    if (prefs.style === 'none') {
      frame?.remove()
      $('.walk-alert', panel).style.display = 'none'
    }
  }
  window.addEventListener('alert-prefs', updatePrefs)
  document.addEventListener('visibilitychange', pauseWebsite)
  async function onBackground() {
    if (!playing || dist >= total || handoff || guardianState.running) return // 已有實際守護在跑就不搶
    const base = dist
    const rest = [
      positionAt(ROUTE.points, cum, base),
      ...ROUTE.points.filter((_, i) => cum[i] > base),
    ]
    if (rest.length < 2) return
    handoff = { base }
    handing = handoffWalk({
      points: rest,
      speed: (transport.kmh / 3.6) * speed,
      mode: transport.routeMode,
      hotspots: hotspots.filter((h) => h.along_m >= base - 10),
      skip: [...alerted],
    }).catch(() => {
      handoff = null
    })
    await handing
  }
  async function onForeground() {
    if (!handoff) return
    await handing
    const h = handoff
    handoff = null
    if (!h) return
    let moved = null
    try {
      moved = await takeBackWalk()
    } catch {
      moved = 0
    }
    dist = moved === null ? total : Math.min(total, h.base + moved)
    hotspots.forEach((x) => {
      if (x.along_m < dist) alerted.add(x.id)
    }) // 背景已經提醒過
    last = performance.now()
    if (!panel.isConnected) return
    updatePosition(positionAt(ROUTE.points, cum, dist))
    if (dist >= total) {
      $('.walk-next', panel).textContent = `已抵達 ${ROUTE.end.name}`
      $('.walk-prog', panel).style.width = '100%'
      playing = false
      setPlaybackButton('重新模擬', 'refresh')
    }
  }
  function keepListener(listener) {
    if (panel.isConnected) listeners.push(listener)
    else return listener.remove()
  }
  if (isNative()) {
    CapApp.addListener('pause', onBackground)
      .then(keepListener)
      .catch(() => {})
    CapApp.addListener('resume', onForeground)
      .then(keepListener)
      .catch(() => {})
  }

  function stop() {
    stopVoice()
    if (!panel.isConnected) return
    window.removeEventListener('alert-prefs', updatePrefs)
    document.removeEventListener('visibilitychange', pauseWebsite)
    listeners.forEach((l) => l.remove())
    if (handoff) {
      handoff = null
      // 等原生服務交接完成後再停止，避免停止後才開啟背景模擬。
      handing.then(() => takeBackWalk()).catch(() => {})
    }
    panel.remove()
    frame?.remove()
    map.removeLayer(marker)
    clearTimeout(alertTimer)
    try {
      speechSynthesis?.cancel()
    } catch {
      /* ignore */
    }
    if (isNative()) TextToSpeech.stop().catch(() => {})
    onStop?.()
  }
  return {
    stop,
    pause,
    recenter: () => updatePosition(marker.getLatLng()),
  }
}
