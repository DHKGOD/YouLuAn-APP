import L from 'leaflet'

const radians = Math.PI / 180
const wrap = degrees => ((degrees + 540) % 360) - 180
function turn(point, degrees) {
  const a = degrees * radians
  return L.point(point.x * Math.cos(a) - point.y * Math.sin(a),
    point.x * Math.sin(a) + point.y * Math.cos(a))
}

// 只套在主地圖。保留 Leaflet 的經緯度座標，手勢和畫面位移才需要轉換方向。
export function enableRotation(map, pauseFollow) {
  const el = map.getContainer()
  const pane = map.getPane('mapPane')
  const compass = document.createElement('button')
  compass.className = 'map-compass'
  compass.type = 'button'
  compass.hidden = true
  compass.setAttribute('aria-label', '回到正北')
  compass.innerHTML = '<svg viewBox="0 0 32 32" width="32" height="32" aria-hidden="true"><path fill="#e85049" d="M16 1 22 17 16 15 10 17Z"/><path fill="#8793a4" d="M16 31 22 17 16 15 10 17Z"/><circle cx="16" cy="16" r="2.3" fill="white"/></svg>'
  el.after(compass)
  let angle = 0, gesture, frame, glLayer
  const middle = () => map.getSize().divideBy(2)
  const around = (p, rotation) => middle().add(turn(p.subtract(middle()), rotation))
  map.toMapOffset = p => turn(L.point(p), -angle)
  map.screenPoint = ll => around(map.latLngToContainerPoint(ll), angle)
  const mousePoint = map.mouseEventToContainerPoint.bind(map)
  map.mouseEventToContainerPoint = e => around(mousePoint(e), -angle)

  function orient(value) {
    angle = wrap(value)
    const origin = middle()
    pane.style.transformOrigin = origin.x + 'px ' + origin.y + 'px'
    pane.style.rotate = angle + 'deg'
    pane.style.setProperty('--upright', -angle + 'deg')
    compass.hidden = !angle
    compass.firstElementChild.style.rotate = angle + 'deg'
    // 向量底圖由 MapLibre 原生旋轉，文字維持直立，四角不留空。
    const gl = glLayer?.getMaplibreMap()
    if (gl) {
      const canvas = gl.getCanvas()
      canvas.style.transformOrigin = angle ? '50% 50%' : ''
      canvas.style.rotate = -angle + 'deg'
      gl.jumpTo({ bearing: -angle })
    }
  }
  map.northUp = () => orient(0)
  compass.onclick = map.northUp
  map.on('resize', () => orient(angle))
  function prepare(layer) {
    if (layer.getMaplibreMap) glLayer = layer
    if (layer instanceof L.TileLayer && !layer.rotationReady) {
      // 旋轉時矩形螢幕露出原視窗外的圖磚。
      const bounds = layer._getTiledPixelBounds.bind(layer)
      layer._getTiledPixelBounds = center => {
        const box = bounds(center)
        if (!angle && !gesture) return box
        const half = box.getSize().distanceTo(L.point(0, 0)) / 2
        const edge = L.point(half, half)
        return L.bounds(box.getCenter().subtract(edge), box.getCenter().add(edge))
      }
      layer.rotationReady = true
    }
  }
  map.eachLayer(prepare)
  map.on('layeradd', ({layer}) => prepare(layer))
  const drag = map.dragging._draggable
  drag.on('predrag', () => {
    if (angle) drag._newPos = drag._startPos.add(map.toMapOffset(drag._newPos.subtract(drag._startPos)))
  })

  function fingers(touches) {
    const a = mousePoint(touches[0]), b = mousePoint(touches[1])
    const d = b.subtract(a)
    return { point: a.add(b).divideBy(2), span: Math.max(1, a.distanceTo(b)),
      degrees: Math.atan2(d.y, d.x) / radians }
  }
  function start(e) {
    if (e.touches.length !== 2 || gesture || !map._loaded || map._animatingZoom) return
    e.preventDefault()
    map.stop()
    map.dragging.disable()
    pauseFollow()
    const initial = fingers(e.touches)
    gesture = { initial, zoom: map.getZoom(), angle,
      anchor: map.containerPointToLatLng(around(initial.point, -angle)) }
  }
  function draw(final) {
    const { initial, current, anchor, zoom, angle: base } = gesture
    if (!current) return
    const change = wrap(current.degrees - initial.degrees)
    if (Math.abs(change) > 4) gesture.rotating = true
    const value = base + (gesture.rotating ? change : 0)
    orient(final && Math.abs(wrap(value)) < 3 ? 0 : value)
    let z = map.getScaleZoom(current.span / initial.span, zoom)
    z = Math.max(map.getMinZoom(), Math.min(map.getMaxZoom(), z))
    if (final) z = map._limitZoom(z)
    const delta = map.toMapOffset(current.point.subtract(middle()))
    const center = map.unproject(map.project(anchor, z).subtract(delta), z)
    // 與 Leaflet 1.9 的雙指縮放使用同一組事件，放手才查詢附近路口。
    map._move(center, z, {pinch: true, round: false})
  }
  function move(e) {
    if (!gesture || e.touches.length !== 2) return
    e.preventDefault()
    gesture.current = fingers(e.touches)
    if (!gesture.started) {
      gesture.started = true
      map.closePopup()
      map._moveStart(true)
    }
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(() => draw(false))
  }
  function finish(e) {
    if (!gesture || (e.touches.length >= 2 && e.type !== 'touchcancel')) return
    cancelAnimationFrame(frame)
    if (gesture.started) {
      draw(true)
      map._moveEnd(true)
      map.fire('viewreset')
    }
    gesture = null
    map.dragging.enable()
    pauseFollow()
  }
  const events = { touchstart: start, touchmove: move, touchend: finish, touchcancel: finish }
  for (const [name, fn] of Object.entries(events)) el.addEventListener(name, fn, {capture:true, passive:false})
  map.on('unload', () => {
    cancelAnimationFrame(frame)
    compass.remove()
    for (const [name, fn] of Object.entries(events)) el.removeEventListener(name, fn, true)
  })
}
