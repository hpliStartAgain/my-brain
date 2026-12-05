export interface PanZoomController {
  destroy: () => void
  fitToViewport: () => void
  reset: () => void
}

interface PointerPoint {
  x: number
  y: number
}

function getMedia(canvas: HTMLElement): SVGSVGElement | HTMLImageElement | null {
  return canvas.querySelector<SVGSVGElement | HTMLImageElement>("svg, img")
}

function mediaReady(media: SVGSVGElement | HTMLImageElement | null): Promise<void> {
  if (!(media instanceof HTMLImageElement) || media.complete) return Promise.resolve()
  return new Promise((resolve) => {
    const done = () => resolve()
    media.addEventListener("load", done, { once: true })
    media.addEventListener("error", done, { once: true })
  })
}

export function attachPanZoom(viewport: HTMLElement, canvas: HTMLElement): PanZoomController {
  let scale = 1
  let tx = 0
  let ty = 0
  let dragging = false
  let startX = 0
  let startY = 0
  let destroyed = false
  let pinchStartDistance = 0
  let pinchStartScale = 1
  let pinchStartCenter: PointerPoint | null = null
  let pinchStartTx = 0
  let pinchStartTy = 0
  const activePointers = new Map<number, PointerPoint>()

  const apply = () => {
    canvas.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`
  }

  const getFitScale = () => {
    const media = getMedia(canvas)
    if (!media) return 1
    const savedScale = scale
    const savedTx = tx
    const savedTy = ty
    scale = 1
    tx = 0
    ty = 0
    apply()
    const vpRect = viewport.getBoundingClientRect()
    const mediaRect = media.getBoundingClientRect()
    scale = savedScale
    tx = savedTx
    ty = savedTy
    apply()
    if (mediaRect.width <= 0 || mediaRect.height <= 0) return 1
    const ratio = Math.min((vpRect.width * 0.88) / mediaRect.width, (vpRect.height * 0.86) / mediaRect.height, 2.0)
    return Math.max(0.12, ratio)
  }

  const fitToViewport = () => {
    scale = getFitScale()
    tx = 0
    ty = 0
    apply()
  }

  const reset = () => {
    scale = 1
    tx = 0
    ty = 0
    apply()
  }

  const zoomAt = (factor: number, clientX?: number, clientY?: number) => {
    const next = Math.min(Math.max(scale * factor, 0.1), 6)
    if (clientX !== undefined && clientY !== undefined) {
      const rect = viewport.getBoundingClientRect()
      const ox = clientX - rect.left - rect.width / 2
      const oy = clientY - rect.top - rect.height / 2
      const ratio = next / scale
      tx = ox - (ox - tx) * ratio
      ty = oy - (oy - ty) * ratio
    }
    scale = next
    apply()
  }

  const distance = (a: PointerPoint, b: PointerPoint) => Math.hypot(a.x - b.x, a.y - b.y)
  const center = (a: PointerPoint, b: PointerPoint): PointerPoint => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })

  const updatePinchStart = () => {
    const pts = Array.from(activePointers.values())
    if (pts.length < 2) return
    pinchStartDistance = Math.max(1, distance(pts[0], pts[1]))
    pinchStartScale = scale
    pinchStartCenter = center(pts[0], pts[1])
    pinchStartTx = tx
    pinchStartTy = ty
  }

  const onWheel = (e: WheelEvent) => {
    e.preventDefault()
    zoomAt(e.deltaY < 0 ? 1.12 : 0.89, e.clientX, e.clientY)
  }

  const onPointerDown = (e: PointerEvent) => {
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
    try {
      viewport.setPointerCapture(e.pointerId)
    } catch {}
    if (activePointers.size === 2) {
      dragging = false
      updatePinchStart()
      viewport.style.cursor = "grabbing"
      return
    }
    if (e.button !== 0 || activePointers.size > 1) return
    dragging = true
    startX = e.clientX - tx
    startY = e.clientY - ty
    viewport.style.cursor = "grabbing"
  }

  const onPointerMove = (e: PointerEvent) => {
    if (!activePointers.has(e.pointerId)) return
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY })

    if (activePointers.size >= 2 && pinchStartCenter) {
      const pts = Array.from(activePointers.values())
      const nextCenter = center(pts[0], pts[1])
      const nextDistance = Math.max(1, distance(pts[0], pts[1]))
      const next = Math.min(Math.max(pinchStartScale * (nextDistance / pinchStartDistance), 0.1), 6)
      const rect = viewport.getBoundingClientRect()
      const ox = pinchStartCenter.x - rect.left - rect.width / 2
      const oy = pinchStartCenter.y - rect.top - rect.height / 2
      const ratio = next / pinchStartScale
      tx = ox - (ox - pinchStartTx) * ratio + nextCenter.x - pinchStartCenter.x
      ty = oy - (oy - pinchStartTy) * ratio + nextCenter.y - pinchStartCenter.y
      scale = next
      apply()
      return
    }

    if (!dragging) return
    tx = e.clientX - startX
    ty = e.clientY - startY
    apply()
  }

  const onPointerUp = (e: PointerEvent) => {
    activePointers.delete(e.pointerId)
    try {
      viewport.releasePointerCapture(e.pointerId)
    } catch {}
    if (activePointers.size >= 2) {
      updatePinchStart()
      return
    }
    if (activePointers.size === 1) {
      const remaining = Array.from(activePointers.values())[0]
      dragging = true
      startX = remaining.x - tx
      startY = remaining.y - ty
      return
    }
    dragging = false
    pinchStartCenter = null
    viewport.style.cursor = "grab"
  }

  const onDoubleClick = (e: MouseEvent) => {
    e.preventDefault()
    const fitScale = getFitScale()
    const isFitted = Math.abs(scale - fitScale) < 0.03 && Math.abs(tx) < 2 && Math.abs(ty) < 2
    if (isFitted) reset()
    else fitToViewport()
  }

  viewport.addEventListener("wheel", onWheel, { passive: false })
  viewport.addEventListener("pointerdown", onPointerDown)
  viewport.addEventListener("pointermove", onPointerMove)
  viewport.addEventListener("pointerup", onPointerUp)
  viewport.addEventListener("pointercancel", onPointerUp)
  viewport.addEventListener("dblclick", onDoubleClick)

  const modal = viewport.closest("#diagram-modal")
  const zoomInBtn = modal?.querySelector<HTMLButtonElement>("[data-modal-zoom-in]")
  const zoomOutBtn = modal?.querySelector<HTMLButtonElement>("[data-modal-zoom-out]")
  const fitBtn = modal?.querySelector<HTMLButtonElement>("[data-modal-fit]")
  const resetBtn = modal?.querySelector<HTMLButtonElement>("[data-modal-reset]")

  const handleIn = () => zoomAt(1.2)
  const handleOut = () => zoomAt(0.82)
  const handleFit = () => fitToViewport()
  const handleReset = () => reset()

  zoomInBtn?.addEventListener("click", handleIn)
  zoomOutBtn?.addEventListener("click", handleOut)
  fitBtn?.addEventListener("click", handleFit)
  resetBtn?.addEventListener("click", handleReset)

  const media = getMedia(canvas)
  void mediaReady(media).then(() => {
    if (!destroyed) requestAnimationFrame(fitToViewport)
  })

  return {
    fitToViewport,
    reset,
    destroy() {
      destroyed = true
      viewport.removeEventListener("wheel", onWheel)
      viewport.removeEventListener("pointerdown", onPointerDown)
      viewport.removeEventListener("pointermove", onPointerMove)
      viewport.removeEventListener("pointerup", onPointerUp)
      viewport.removeEventListener("pointercancel", onPointerUp)
      viewport.removeEventListener("dblclick", onDoubleClick)
      zoomInBtn?.removeEventListener("click", handleIn)
      zoomOutBtn?.removeEventListener("click", handleOut)
      fitBtn?.removeEventListener("click", handleFit)
      resetBtn?.removeEventListener("click", handleReset)
    },
  }
}
