// 模擬行走：藍點沿目前路線移動，接近危險路口時「語音＋提示音＋紅框」提醒
// （平板常沒有 GPS 與震動，所以用模擬位置與畫面、聲音提醒）
import { TextToSpeech } from '@capacitor-community/text-to-speech'
import { isNative } from './api.js'
import { controlSimulation, nativeSpeak, showSimulationInMaps, stopGuardian } from './guardian.js'
import { alertPrefs, levelPasses } from './alerts.js'
import { icon } from './icons.js'
import { L, followPosition, walkerIcon } from './map-utils.js'
import { $, LEVEL, el, esc, fmt, haptic, segmented, toastError } from './ui.js'

const WALK_MPS = 1.25 // 一般步行速度（公尺/秒）
export const SPEECH_RATE = 1.22
export const SPEECH_LEAD_SECONDS = 0.6

/** 依移動速度與使用者設定距離計算微小語音提前補償，上限為 min(15m, max(3m, distanceMeters * 0.3))。 */
export function leadDistanceMeters(speedMps, distanceMeters = 60) {
  if (!(speedMps > 1.5)) return 0
  const cap = Math.min(15, Math.max(3, distanceMeters * 0.3))
  return Math.min(cap, speedMps * SPEECH_LEAD_SECONDS)
}

/** 通過路口的判定距離：剛過完路口即刻播報「通過」，不拖到走遠才響。 */
export function passDistanceMeters(speedMps) {
  return Math.max(3, Math.min(8, speedMps > 0 ? speedMps * 0.6 : 4))
}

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

export async function speak(text, overrideVolume) {
  const pct = Number.isFinite(overrideVolume) ? overrideVolume : (alertPrefs().voiceVolume ?? 100)
  const vol = Math.max(0.2, Math.min(1.0, pct / 100))
  try {
    if (isNative()) {
      if (await nativeSpeak(text, Math.round(vol * 100))) return
      await TextToSpeech.stop().catch(() => {})
      await TextToSpeech.speak({
        text,
        lang: 'zh-TW',
        rate: SPEECH_RATE,
        pitch: 1.0,
        volume: vol,
        category: 'playback',
      })
    } else if ('speechSynthesis' in window) {
      speechSynthesis.cancel()
      const u = new SpeechSynthesisUtterance(text)
      u.lang = 'zh-TW'
      u.rate = SPEECH_RATE
      u.volume = vol
      speechSynthesis.speak(u)
    }
  } catch {
    /* 沒有中文語音時只用提示音與紅框 */
  }
}

function sameJunction(a, b) {
  const roads = road => String(road.name || '').replace(/\s+/g, '').split(/[/／]/).sort()
  const first = roads(a), second = roads(b)
  const distance = L.latLng(a.lat, a.lon).distanceTo([b.lat, b.lon])
  if (first.length > 1 && second.length > 1) return first.join('/') === second.join('/') && distance <= 70
  return distance <= 35
}

export function startWalk({
  map,
  getHotspots,
  route: ROUTE,
  onOpenReport,
  onStop,
  onProgress,
  speed: initialSpeed,
}) {
  let prefs = alertPrefs() // 設定頁「危險通知」
  const BASE_MPS = { foot: WALK_MPS, bike: 4.5, car: 11, moto: 11 }[ROUTE.mode] || WALK_MPS // 依交通方式的實際速度
  if (!map || document.querySelector('.walk-panel')) return
  const cum = cumulative(ROUTE.points)
  const total = cum.at(-1)
  let lineDistance = -1, lineTime = -Infinity, segment = 1
  if (!(total > 0)) throw new Error('起點和終點不能相同')
  const native = isNative()
  let target = 0
  let reverse = false
  function control() {
    if (!native) return
    controlSimulation(BASE_MPS * speed, !playing, reverse).catch(error => {
      toastError(error.message || '模擬控制失敗')
      stop()
    })
  }
  let dist = 0
  let speed = [1, 4, 10, 30].includes(initialSpeed) ? initialSpeed : 4
  let playing = true
  let last = performance.now()
  const alerted = new Set()
  let passing = null // 最近提醒、尚未通過的路口（用來播報「通過」）
  let frame = null
  let alertTimer = null
  const marker = L.marker(ROUTE.points[0], { icon: walkerIcon(), zIndexOffset: 2000 }).addTo(map)

  const panel = el(`
    <div class="walk-panel" style="position:fixed;left:12px;right:12px;bottom:calc(var(--tabbar-h) + 12px);z-index:60;max-width:560px;margin:0 auto">
      <div class="walk-alert" style="display:none;margin-bottom:10px"></div>
      <div class="glass-card" style="flex-direction:column;align-items:stretch;gap:10px;padding:14px">
        <div style="display:flex;align-items:center;gap:12px">
          <span class="cell-icon" style="background:var(--blue);width:40px;height:40px;border-radius:12px;font-size:22px">${icon(
            'walk'
          )}</span>
          <div style="flex:1;min-width:0">
            <div class="t-headline">模擬${
              { foot: '步行', bike: '騎車', car: '行車' }[ROUTE.mode] || '行走'
            }中</div>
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
        <div class="walk-actions">
          ${native ? `<button type="button" class="link-btn" data-w="maps">${icon('route')} Google 地圖</button>` : ''}
          <button type="button" class="walk-fold link-btn" data-w="fold" aria-expanded="true" aria-controls="walk-options">收起控制</button>
        </div>
        <div id="walk-options">
          <div class="hbar-track" style="height:6px"><div class="walk-prog" style="height:100%;width:0;background:var(--blue);border-radius:3px"></div></div>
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
  $('.seg-speed', panel).replaceWith(
    segmented(
      [
        { value: '1', label: '1× 實際' },
        { value: '4', label: '4×' },
        { value: '10', label: '10×' },
        { value: '30', label: '30×' },
      ],
      String(speed),
      (v) => {
        speed = +v
        control()
      }
    )
  )

  // 第一次互動時解鎖音效（瀏覽器規定要使用者觸發）
  if (prefs.style !== 'none' && prefs.sound) beep()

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
    control()
    setPlaybackButton('繼續模擬', 'play')
  }

  function showAlert(h) {
    if (!native && prefs.vibrate) haptic(300)
    if (!native && prefs.sound) beep()
    // 語音短一點：只說距離與風險等級（和背景守護一致），路名與事故數看畫面上的紅色卡片
    // 和背景守護一致：取最近 5 公尺，語音「前方 N 公尺，危險路口」
    const m = Math.max(5, Math.round(h.__ahead / 5) * 5)
    if (!native && prefs.voice)
      speak(h.__ahead < 5 ? '接近危險路口' : `前方${m}公尺危險路口`)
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
    alertTimer = setTimeout(() => {
      frame?.remove()
      frame = null
      box.style.display = 'none'
    }, 6000)
  }

  function tick(now) {
    if (!panel.isConnected) return
    const dt = Math.min(0.1, (now - last) / 1000)
    last = now
    if (playing) {
      // 原生定位是唯一進度來源。畫面只在已收到的兩筆里程之間平滑移動。
      if (native) {
        dist = reverse ? Math.max(target, dist - BASE_MPS * speed * dt * 1.2)
                       : Math.min(target, dist + BASE_MPS * speed * dt * 1.2)
      } else if (reverse) {
        dist = Math.max(0, dist - BASE_MPS * speed * dt)
        passing = null
        for (const h of getHotspots()) {
          if (h.along_m >= dist - 20) alerted.delete(h.id)
        }
        if (dist <= 0) {
          reverse = false
          playing = false
          renderReverseButton()
          setPlaybackButton('繼續模擬', 'play')
        }
      } else {
        dist = Math.min(total, dist + BASE_MPS * speed * dt)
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
      const hotspots = getHotspots()
      const ahead = hotspots
        .filter((h) => h.along_m >= dist - 10 && !alerted.has(h.id) && levelPasses(h.level, prefs))
        .sort((a, b) => a.along_m - b.along_m)[0]
      if (reverse) {
        $('.walk-next', panel).textContent = `倒退中・距離起點 ${fmt.dist(dist)}（切回前進會重新播報經過的路口）`
      } else if (ahead) {
        const gap = ahead.along_m - dist
        $('.walk-next', panel).textContent = `下一個危險路口：${ahead.name}（${fmt.dist(
          Math.max(0, gap)
        )}）`
        const triggerDist = prefs.distanceMeters + leadDistanceMeters(BASE_MPS * speed, prefs.distanceMeters)
        if (gap <= triggerDist && !alerted.has(ahead.id)) {
          alerted.add(ahead.id)
          if (levelPasses(ahead.level, prefs)) {
            for (const other of hotspots) {
              if (sameJunction(ahead, other))
                alerted.add(other.id)
            }
          }
          ahead.__ahead = Math.max(10, gap)
          if (levelPasses(ahead.level, prefs)) {
            showAlert(ahead) // 低於設定等級的路口不提醒
            passing = ahead // 密集路口：新提醒直接接手，前一個不另外說「通過」
          }
        }
      } else {
        $('.walk-next', panel).textContent = `沒有更多危險路口・剩 ${fmt.dist(total - dist)}`
      }
      if (passing && dist >= passing.along_m + passDistanceMeters(BASE_MPS * speed)) {
        // 密集路口：前方緊接著還有危險路口就先不說「通過」，整區離開才說一次。
        const next = hotspots.find((h) => h.id !== passing.id && !sameJunction(h, passing)
          && levelPasses(h.level, prefs) && h.along_m > dist - 10 && h.along_m - dist <= prefs.distanceMeters + 30)
        if (next && alerted.has(next.id)) passing = next
        else {
          if (!next && !native && prefs.voice && prefs.passVoice !== false && total - dist > 10) speak('通過')
          passing = null
        }
      }
      if (!native && dist >= total) {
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
    const w = e.target.closest('[data-w]')?.dataset.w
    if (w === 'reverse') {
      reverse = !reverse
      playing = true
      if (!native) {
        passing = null
        for (const h of getHotspots()) {
          if (h.along_m >= dist - 20) alerted.delete(h.id)
        }
      }
      control()
      last = performance.now()
      renderReverseButton()
      setPlaybackButton('暫停模擬', 'pause')
    }
    if (w === 'toggle') {
      if (!native && dist >= total) {
        dist = 0
        alerted.clear()
        passing = null
        reverse = false
        renderReverseButton()
      }
      playing = !playing
      control()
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
    if (w === 'maps') showSimulationInMaps().catch(error => toastError(error.message))
    if (w === 'stop') stop()
    if (w === 'open') onOpenReport?.(e.target.closest('[data-w]').__h)
  })

  function sync(status) {
    if (!native) return
    if (!status.running || status.source !== 'mock-navigation') return stop(false)
    if (!Number.isFinite(status.simDist)) return
    const rate = Math.round(status.simSpeed / BASE_MPS)
    if ([1, 4, 10, 30].includes(rate) && speed !== rate) {
      speed = rate
      panel.querySelectorAll('.segmented button').forEach((b, i) => {
        b.classList.toggle('active', [1,4,10,30][i] === speed)
      })
    }
    if (typeof status.mockReversed === 'boolean' && reverse !== status.mockReversed) {
      reverse = status.mockReversed
      renderReverseButton()
    }
    if (typeof status.mockPaused === 'boolean' && playing === status.mockPaused) {
      playing = !status.mockPaused
      setPlaybackButton(playing ? '暫停模擬' : '繼續模擬', playing ? 'pause' : 'play')
    }
    target = Math.min(total, status.simDist)
    if (target - dist > BASE_MPS * speed * 1.5 || document.hidden) {
      dist = target
      if (!document.hidden) updatePosition(positionAt(ROUTE.points, cum, dist))
    }
  }

  const pauseWebsite = () => {
    if (!native && document.hidden) pause()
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

  function stop(stopService = true) {
    if (!panel.isConnected) return
    window.removeEventListener('alert-prefs', updatePrefs)
    document.removeEventListener('visibilitychange', pauseWebsite)
    if (native && stopService) stopGuardian().catch(() => toastError('請從通知列停止模擬'))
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
    sync,
    recenter: () => updatePosition(marker.getLatLng()),
  }
}
