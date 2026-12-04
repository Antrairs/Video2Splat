import { SparkRenderer, SplatMesh } from '@sparkjsdev/spark'
import {
  Check,
  Copy,
  Cpu,
  Download,
  FlipVertical2,
  Gauge,
  HelpCircle,
  Loader2,
  Maximize2,
  Palette,
  RefreshCw,
  RotateCw,
  SlidersHorizontal,
  Sparkles,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import type { CaptureView } from '../types'

interface SplatViewerProps {
  plyUrl: string
  sceneKey?: string
  captureView?: CaptureView | null
  downloadUrl?: string
  title?: string
  liveBadge?: string
}

type BgTheme = 'slate' | 'black' | 'light'
type SpeedScale = 1 | 2 | 4
type RenderQuality = 'fast' | 'balanced' | 'high'
type ViewPreset = 'front' | 'top' | 'side'
type GpuKind = 'discrete' | 'integrated' | 'software' | 'unknown'

interface GpuBadgeInfo {
  raw: string
  shortName: string
  kind: GpuKind
}

interface QualitySpec {
  label: string
  hint: string
  maxDpr: number
  dragDpr: number
  maxStdDev: number
  minAlpha: number
  maxPixelRadius: number
  clipXY: number
  minSortIntervalMs: number
}

interface CameraTransition {
  startTime: number
  durationMs: number
  fromPos: THREE.Vector3
  toPos: THREE.Vector3
  fromTarget: THREE.Vector3
  toTarget: THREE.Vector3
}

const BG_COLORS: Record<BgTheme, string> = {
  slate: '#0b0f17',
  black: '#000000',
  light: '#e2e8f0',
}

const QUALITY_ORDER: readonly RenderQuality[] = ['fast', 'balanced', 'high']

const QUALITY_CONFIG: Record<RenderQuality, QualitySpec> = {
  fast: {
    label: '流畅',
    hint: 'DPR≤1.0 (拖拽0.75×) · 强裁剪高帧率，适合核显或大模型',
    maxDpr: 1.0,
    dragDpr: 0.75,
    maxStdDev: Math.sqrt(5),
    minAlpha: 2 / 255,
    maxPixelRadius: 256,
    clipXY: 1.2,
    minSortIntervalMs: 45,
  },
  balanced: {
    label: '均衡',
    hint: 'DPR≤1.25 (拖拽0.95×) · 兼顾锐度与帧率，日常推荐',
    maxDpr: 1.25,
    dragDpr: 0.95,
    maxStdDev: Math.sqrt(6.5),
    minAlpha: 1 / 255,
    maxPixelRadius: 384,
    clipXY: 1.3,
    minSortIntervalMs: 25,
  },
  high: {
    label: '高清',
    hint: 'DPR≤2.0 原生超清 · 完整高斯边缘细节，推荐独显使用',
    maxDpr: 2.0,
    dragDpr: 2.0,
    maxStdDev: Math.sqrt(8),
    minAlpha: 0.5 / 255,
    maxPixelRadius: 512,
    clipXY: 1.4,
    minSortIntervalMs: 0,
  },
}

function detectWebglGpu(renderer: THREE.WebGLRenderer): GpuBadgeInfo {
  const gl = renderer.getContext()
  const ext = gl.getExtension('WEBGL_debug_renderer_info')
  const rawVal = ext
    ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)
    : gl.getParameter(gl.RENDERER)
  const raw = typeof rawVal === 'string' && rawVal.trim() ? rawVal.trim() : 'WebGL GPU'

  const isSoftware = /swiftshader|llvmpipe|microsoft basic render|software/i.test(raw)
  const isDiscrete =
    !isSoftware &&
    /nvidia|geforce|\brtx\b|\bgtx\b|quadro|radeon rx|arc\s*a\d/i.test(raw)
  const isIntegrated =
    !isSoftware &&
    !isDiscrete &&
    /intel|uhd|iris|radeon\(tm\)\s*graphics|\bvega\b|apple m\d/i.test(raw)

  const kind: GpuKind = isSoftware
    ? 'software'
    : isDiscrete
      ? 'discrete'
      : isIntegrated
        ? 'integrated'
        : 'unknown'

  let shortName = raw
  const nvidiaMatch = raw.match(/(?:RTX|GTX)\s*\d{3,4}(?:\s*(?:Ti|SUPER|Laptop\s*GPU))?/i)
  const radeonRxMatch = raw.match(/Radeon\s*RX\s*\d{3,4}\w*/i)
  const intelMatch = raw.match(/Intel(?:\(R\))?\s*(?:UHD|Iris(?:\(R\))?\s*Xe|Arc(?:\(TM\))?)\s*(?:Graphics)?/i)

  if (isSoftware) {
    shortName = '软件渲染 (CPU)'
  } else if (nvidiaMatch) {
    shortName = nvidiaMatch[0].replace(/\s*Laptop\s*GPU/i, '').trim()
  } else if (radeonRxMatch) {
    shortName = radeonRxMatch[0].trim()
  } else if (intelMatch) {
    shortName = intelMatch[0].replace(/\(R\)|\(TM\)|Graphics/gi, '').replace(/\s+/g, ' ').trim() + ' 核显'
  } else {
    const cleaned = raw.replace(/^ANGLE\s*\([^,]+,\s*/i, '').replace(/Direct3D.*$/i, '').trim()
    shortName = cleaned.length > 18 ? `${cleaned.slice(0, 17)}…` : cleaned || 'WebGL GPU'
  }

  return { raw, shortName, kind }
}

function applySparkQuality(
  spark: SparkRenderer,
  renderer: THREE.WebGLRenderer,
  quality: RenderQuality,
  isInteracting: boolean,
  appliedDprRef: { current: number },
): void {
  const cfg = QUALITY_CONFIG[quality]
  spark.maxStdDev = cfg.maxStdDev
  spark.minAlpha = cfg.minAlpha
  spark.maxPixelRadius = cfg.maxPixelRadius
  spark.clipXY = cfg.clipXY
  spark.minSortIntervalMs = cfg.minSortIntervalMs

  const nativeDpr = window.devicePixelRatio || 1
  const targetDpr = Math.max(0.5, Math.min(nativeDpr, isInteracting ? cfg.dragDpr : cfg.maxDpr))
  if (Math.abs(targetDpr - appliedDprRef.current) > 0.01) {
    renderer.setPixelRatio(targetDpr)
    appliedDprRef.current = targetDpr
  }
}

const Y_UP = new THREE.Vector3(0, 1, 0)
const X_AXIS = new THREE.Vector3(1, 0, 0)
const Z_AXIS = new THREE.Vector3(0, 0, 1)

function computeMeshQuaternion(
  captureView: CaptureView | null | undefined,
  userFlip: boolean,
  rotZSteps: number,
): THREE.Quaternion {
  const baseQuat = new THREE.Quaternion()
  if (
    captureView?.up &&
    captureView.up.length === 3 &&
    captureView.up.every((n) => Number.isFinite(n))
  ) {
    const upVec = new THREE.Vector3(
      captureView.up[0],
      captureView.up[1],
      captureView.up[2],
    )
    if (upVec.lengthSq() > 1e-8) {
      upVec.normalize()
      if (upVec.dot(Y_UP) < -0.99999) {
        baseQuat.setFromAxisAngle(X_AXIS, Math.PI)
      } else {
        baseQuat.setFromUnitVectors(upVec, Y_UP)
      }
    } else {
      baseQuat.setFromAxisAngle(X_AXIS, Math.PI)
    }
  } else {
    baseQuat.setFromAxisAngle(X_AXIS, Math.PI)
  }

  if (userFlip) {
    baseQuat.premultiply(new THREE.Quaternion().setFromAxisAngle(X_AXIS, Math.PI))
  }
  if (rotZSteps !== 0) {
    baseQuat.premultiply(
      new THREE.Quaternion().setFromAxisAngle(Z_AXIS, rotZSteps * (Math.PI / 2)),
    )
  }
  return baseQuat
}

function computeRobustBounds(mesh: SplatMesh): {
  center: THREE.Vector3
  radius: number
} {
  mesh.updateMatrixWorld(true)
  const total = mesh.packedSplats?.numSplats ?? mesh.splats?.getNumSplats() ?? 0
  if (total >= 20) {
    const maxSamples = 4000
    const stride = Math.max(1, Math.floor(total / maxSamples))
    const xs: number[] = []
    const ys: number[] = []
    const zs: number[] = []
    const tmp = new THREE.Vector3()

    mesh.forEachSplat((idx, center) => {
      if (idx % stride !== 0) return
      tmp.copy(center).applyMatrix4(mesh.matrixWorld)
      if (
        Number.isFinite(tmp.x) &&
        Number.isFinite(tmp.y) &&
        Number.isFinite(tmp.z)
      ) {
        xs.push(tmp.x)
        ys.push(tmp.y)
        zs.push(tmp.z)
      }
    })

    if (xs.length >= 20) {
      xs.sort((a, b) => a - b)
      ys.sort((a, b) => a - b)
      zs.sort((a, b) => a - b)
      const p15 = Math.floor(xs.length * 0.15)
      const p50 = Math.floor(xs.length * 0.5)
      const p85 = Math.min(xs.length - 1, Math.floor(xs.length * 0.85))
      const dx = xs[p85] - xs[p15]
      const dy = ys[p85] - ys[p15]
      const dz = zs[p85] - zs[p15]
      const radius = Math.max(0.35, Math.min(25, Math.hypot(dx, dy, dz) * 0.5))
      return {
        center: new THREE.Vector3(xs[p50], ys[p50], zs[p50]),
        radius,
      }
    }
  }

  const box = mesh.getBoundingBox(true)
  const center = new THREE.Vector3()
  const size = new THREE.Vector3()
  box.getCenter(center)
  box.getSize(size)
  const radius = Math.max(0.4, Math.min(25, size.length() * 0.5))
  return { center, radius }
}

export function SplatViewer({
  plyUrl,
  sceneKey,
  captureView,
  downloadUrl,
  title,
  liveBadge,
}: SplatViewerProps) {
  const wrapperRef = useRef<HTMLDivElement | null>(null)
  const canvasHostRef = useRef<HTMLDivElement | null>(null)

  const rendererRef = useRef<THREE.WebGLRenderer | null>(null)
  const sparkRef = useRef<SparkRenderer | null>(null)
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null)
  const controlsRef = useRef<OrbitControls | null>(null)
  const splatRef = useRef<SplatMesh | null>(null)
  const sceneRef = useRef<THREE.Scene | null>(null)
  const framedKeyRef = useRef<string | null>(null)
  const sceneRadiusRef = useRef<number>(1.8)
  const initialCamPosRef = useRef<THREE.Vector3>(new THREE.Vector3(0, 0.8, 3.2))
  const initialTargetRef = useRef<THREE.Vector3>(new THREE.Vector3(0, 0, 0))
  const frontDirRef = useRef<THREE.Vector3>(new THREE.Vector3(0, 0, 1))
  const captureViewRef = useRef<CaptureView | null | undefined>(captureView)

  const dirtyFramesRef = useRef<number>(4)
  const interactingRef = useRef<boolean>(false)
  const interactTimerRef = useRef<number | null>(null)
  const appliedDprRef = useRef<number>(0)
  const camAnimRef = useRef<CameraTransition | null>(null)
  const toastTimerRef = useRef<number | null>(null)

  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [loadPct, setLoadPct] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [splatCount, setSplatCount] = useState<number | null>(null)
  const [autoRotate, setAutoRotate] = useState(false)
  const [userFlip, setUserFlip] = useState(false)
  const [rotZSteps, setRotZSteps] = useState(0)
  const [bgTheme, setBgTheme] = useState<BgTheme>('slate')
  const [speedScale, setSpeedScale] = useState<SpeedScale>(2)
  const [renderQuality, setRenderQuality] = useState<RenderQuality>('balanced')
  const [gpuInfo, setGpuInfo] = useState<GpuBadgeInfo | null>(null)
  const [fps, setFps] = useState<number | null>(null)
  const [gpuGuideOpen, setGpuGuideOpen] = useState(false)
  const [helpOpen, setHelpOpen] = useState(false)
  const [copiedCmd, setCopiedCmd] = useState(false)
  const [focusToast, setFocusToast] = useState<string | null>(null)

  const prefsRef = useRef({
    autoRotate,
    userFlip,
    rotZSteps,
    bgTheme,
    speedScale,
    renderQuality,
  })
  useEffect(() => {
    captureViewRef.current = captureView
    prefsRef.current = {
      autoRotate,
      userFlip,
      rotZSteps,
      bgTheme,
      speedScale,
      renderQuality,
    }
  }, [captureView, autoRotate, userFlip, rotZSteps, bgTheme, speedScale, renderQuality])

  const markDirty = useCallback((frames = 2) => {
    dirtyFramesRef.current = Math.max(dirtyFramesRef.current, frames)
  }, [])

  const showToast = useCallback((text: string) => {
    setFocusToast(text)
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current)
    }
    toastTimerRef.current = window.setTimeout(() => {
      setFocusToast(null)
      toastTimerRef.current = null
    }, 1400)
  }, [])

  const startCameraTransition = useCallback(
    (toPos: THREE.Vector3, toTarget: THREE.Vector3, durationMs = 360) => {
      const camera = cameraRef.current
      const controls = controlsRef.current
      if (!camera || !controls) return
      camAnimRef.current = {
        startTime: performance.now(),
        durationMs,
        fromPos: camera.position.clone(),
        toPos: toPos.clone(),
        fromTarget: controls.target.clone(),
        toTarget: toTarget.clone(),
      }
      markDirty(4)
    },
    [markDirty],
  )

  const handleResetView = useCallback(() => {
    startCameraTransition(initialCamPosRef.current, initialTargetRef.current)
  }, [startCameraTransition])

  const handlePresetView = useCallback(
    (preset: ViewPreset) => {
      const controls = controlsRef.current
      if (!controls) return
      const target = controls.target.clone()
      const r = Math.max(0.5, sceneRadiusRef.current)
      const dist = Math.max(0.5, Math.min(25, r * 1.9))
      const front = frontDirRef.current.clone()
      front.y = 0
      if (front.lengthSq() < 1e-6) {
        front.set(0, 0, 1)
      } else {
        front.normalize()
      }
      const right = new THREE.Vector3().crossVectors(Y_UP, front).normalize()

      const offset =
        preset === 'front'
          ? front.clone().multiplyScalar(dist).add(new THREE.Vector3(0, r * 0.2, 0))
          : preset === 'top'
            ? front.clone().multiplyScalar(dist * 0.48).add(new THREE.Vector3(0, dist * 0.88, 0))
            : right.clone().multiplyScalar(dist).add(new THREE.Vector3(0, r * 0.2, 0))
      startCameraTransition(target.clone().add(offset), target)
    },
    [startCameraTransition],
  )

  const handleCycleSpeed = useCallback(() => {
    setSpeedScale((prev) => (prev === 1 ? 2 : prev === 2 ? 4 : 1))
  }, [])

  const handleCycleQuality = useCallback(() => {
    setRenderQuality((prev) => {
      const idx = QUALITY_ORDER.indexOf(prev)
      return QUALITY_ORDER[(idx + 1) % QUALITY_ORDER.length]
    })
  }, [])

  const handleCycleBg = useCallback(() => {
    setBgTheme((prev) =>
      prev === 'slate' ? 'black' : prev === 'black' ? 'light' : 'slate',
    )
  }, [])

  const handleFullscreen = useCallback(() => {
    if (!wrapperRef.current) return
    if (document.fullscreenElement) {
      void document.exitFullscreen()
    } else {
      void wrapperRef.current.requestFullscreen()
    }
  }, [])

  const handleCopyGpuCmd = useCallback(() => {
    const cmd = 'ms-settings:display-advancedgraphics'
    void navigator.clipboard.writeText(cmd).then(() => {
      setCopiedCmd(true)
      window.setTimeout(() => setCopiedCmd(false), 1800)
    })
  }, [])

  const actionsRef = useRef({
    resetView: handleResetView,
    presetView: handlePresetView,
    fullscreen: handleFullscreen,
    showToast,
    startCameraTransition,
  })
  useEffect(() => {
    actionsRef.current = {
      resetView: handleResetView,
      presetView: handlePresetView,
      fullscreen: handleFullscreen,
      showToast,
      startCameraTransition,
    }
  }, [
    handleResetView,
    handlePresetView,
    handleFullscreen,
    showToast,
    startCameraTransition,
  ])

  const activeSceneKey = sceneKey ?? plyUrl

  // 1. Initialize WebGL / SparkRenderer / OrbitControls + on-demand render loop & shortcuts
  useEffect(() => {
    const host = canvasHostRef.current
    if (!host) return

    let disposed = false
    const width = Math.max(host.clientWidth, 1)
    const height = Math.max(host.clientHeight, 1)

    const scene = new THREE.Scene()
    scene.background = new THREE.Color(BG_COLORS[prefsRef.current.bgTheme])
    sceneRef.current = scene

    const camera = new THREE.PerspectiveCamera(55, width / height, 0.01, 1000)
    camera.position.set(0, 0.8, 3.2)
    cameraRef.current = camera

    const renderer = new THREE.WebGLRenderer({
      antialias: false,
      powerPreference: 'high-performance',
      stencil: false,
      alpha: false,
    })
    rendererRef.current = renderer
    appliedDprRef.current = 0

    const detectedGpu = detectWebglGpu(renderer)
    const initialQuality: RenderQuality =
      detectedGpu.kind === 'integrated' || detectedGpu.kind === 'software'
        ? 'fast'
        : 'balanced'
    prefsRef.current.renderQuality = initialQuality

    const spark = new SparkRenderer({
      renderer,
      onDirty: () => {
        dirtyFramesRef.current = Math.max(dirtyFramesRef.current, 2)
      },
    })
    sparkRef.current = spark
    applySparkQuality(spark, renderer, initialQuality, false, appliedDprRef)
    renderer.setSize(width, height)
    host.innerHTML = ''
    host.appendChild(renderer.domElement)
    scene.add(spark)

    const initRaf = window.requestAnimationFrame(() => {
      if (disposed) return
      setGpuInfo(detectedGpu)
      setRenderQuality(initialQuality)
    })

    const controls = new OrbitControls(camera, renderer.domElement)
    controls.enableDamping = true
    controls.dampingFactor = 0.08
    controls.screenSpacePanning = true
    controls.zoomToCursor = true
    controls.minDistance = 0.01
    controls.maxDistance = 300
    const initSpeed = prefsRef.current.speedScale
    controls.panSpeed = 1.6 * initSpeed
    controls.zoomSpeed = 1.6 * initSpeed
    controls.rotateSpeed = 0.85 + 0.15 * initSpeed
    controls.autoRotate = prefsRef.current.autoRotate
    controls.autoRotateSpeed = 1.2
    controlsRef.current = controls

    let controlsDirty = true
    const onControlsChange = () => {
      controlsDirty = true
      dirtyFramesRef.current = Math.max(dirtyFramesRef.current, 2)
    }

    const onInteractStart = () => {
      camAnimRef.current = null
      if (interactTimerRef.current !== null) {
        window.clearTimeout(interactTimerRef.current)
        interactTimerRef.current = null
      }
      if (!interactingRef.current) {
        interactingRef.current = true
        applySparkQuality(
          spark,
          renderer,
          prefsRef.current.renderQuality,
          true,
          appliedDprRef,
        )
      }
      dirtyFramesRef.current = Math.max(dirtyFramesRef.current, 2)
    }

    const onInteractEnd = () => {
      if (interactTimerRef.current !== null) {
        window.clearTimeout(interactTimerRef.current)
      }
      interactTimerRef.current = window.setTimeout(() => {
        interactTimerRef.current = null
        interactingRef.current = false
        if (!disposed) {
          applySparkQuality(
            spark,
            renderer,
            prefsRef.current.renderQuality,
            false,
            appliedDprRef,
          )
          dirtyFramesRef.current = Math.max(dirtyFramesRef.current, 3)
        }
      }, 180)
    }

    controls.addEventListener('change', onControlsChange)
    controls.addEventListener('start', onInteractStart)
    controls.addEventListener('end', onInteractEnd)

    const onWheel = () => {
      camAnimRef.current = null
      onInteractStart()
      onInteractEnd()
    }
    renderer.domElement.addEventListener('wheel', onWheel, { passive: true })

    // Double-click any point on splat mesh to smoothly focus & orbit around it
    const raycaster = new THREE.Raycaster()
    const ndc = new THREE.Vector2()
    const onDblClick = (ev: MouseEvent) => {
      const mesh = splatRef.current
      if (!mesh) return
      const rect = renderer.domElement.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      ndc.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1
      ndc.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1
      raycaster.setFromCamera(ndc, camera)
      const hits = raycaster.intersectObject(mesh, false)
      if (hits.length === 0) return

      const hitPoint = hits[0].point.clone()
      const dir = camera.position.clone().sub(hitPoint)
      if (dir.lengthSq() < 1e-6) {
        dir.set(0, 0.25, 1)
      }
      dir.normalize()
      const r = Math.max(0.35, sceneRadiusRef.current)
      const curDist = camera.position.distanceTo(hitPoint)
      const nextDist = Math.max(Math.max(0.25, r * 0.35), Math.min(Math.max(1.2, r * 1.5), curDist * 0.72))
      actionsRef.current.startCameraTransition(
        hitPoint.clone().addScaledVector(dir, nextDist),
        hitPoint,
        360,
      )
      actionsRef.current.showToast('已聚焦点击位置')
    }
    renderer.domElement.addEventListener('dblclick', onDblClick)

    const pressedKeys = new Set<string>()
    let altDown = false
    const forwardVec = new THREE.Vector3()
    const rightVec = new THREE.Vector3()
    const upVec = new THREE.Vector3()
    const moveVec = new THREE.Vector3()

    const onKeyDown = (ev: KeyboardEvent) => {
      altDown = ev.altKey
      const tag = (document.activeElement?.tagName ?? '').toUpperCase()
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return

      const key = ev.key.toLowerCase()
      if (
        key === 'w' ||
        key === 'a' ||
        key === 's' ||
        key === 'd' ||
        key === 'q' ||
        key === 'e' ||
        key === 'shift'
      ) {
        if (key !== 'shift') {
          camAnimRef.current = null
        }
        pressedKeys.add(key)
        dirtyFramesRef.current = Math.max(dirtyFramesRef.current, 2)
        return
      }

      if (ev.ctrlKey || ev.metaKey || ev.altKey) return

      if (key === 'r') {
        actionsRef.current.resetView()
      } else if (key === ' ') {
        ev.preventDefault()
        setAutoRotate((v) => !v)
      } else if (key === 'f') {
        actionsRef.current.fullscreen()
      } else if (key === '1') {
        actionsRef.current.presetView('front')
      } else if (key === '2') {
        actionsRef.current.presetView('top')
      } else if (key === '3') {
        actionsRef.current.presetView('side')
      } else if (key === 'h' || ev.key === '?') {
        setHelpOpen((v) => !v)
      } else if (key === 'escape') {
        setHelpOpen(false)
        setGpuGuideOpen(false)
      }
    }

    const onKeyUp = (ev: KeyboardEvent) => {
      altDown = ev.altKey
      pressedKeys.delete(ev.key.toLowerCase())
    }

    const onBlur = () => {
      altDown = false
      pressedKeys.clear()
    }

    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)

    const resizeObserver = new ResizeObserver((entries) => {
      if (disposed) return
      const rect = entries[0]?.contentRect
      if (!rect || rect.width <= 0 || rect.height <= 0) return
      camera.aspect = rect.width / rect.height
      camera.updateProjectionMatrix()
      renderer.setSize(rect.width, rect.height)
      dirtyFramesRef.current = Math.max(dirtyFramesRef.current, 3)
    })
    resizeObserver.observe(host)

    let lastTime = performance.now()
    let fpsWindowStart = lastTime
    let fpsFrameCount = 0
    let lastRenderTimestamp = lastTime
    let lastIdleReported = false

    renderer.setAnimationLoop((now) => {
      if (disposed) return
      const dt = Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000))
      lastTime = now

      let moved = false
      if (pressedKeys.size > 0) {
        camera.getWorldDirection(forwardVec)
        rightVec.crossVectors(forwardVec, camera.up).normalize()
        upVec.crossVectors(rightVec, forwardVec).normalize()
        moveVec.set(0, 0, 0)

        if (pressedKeys.has('w')) moveVec.add(forwardVec)
        if (pressedKeys.has('s')) moveVec.sub(forwardVec)
        if (pressedKeys.has('d')) moveVec.add(rightVec)
        if (pressedKeys.has('a')) moveVec.sub(rightVec)
        if (pressedKeys.has('e')) moveVec.add(upVec)
        if (pressedKeys.has('q')) moveVec.sub(upVec)

        if (moveVec.lengthSq() > 0) {
          const boost = pressedKeys.has('shift') ? 2.5 : altDown ? 0.35 : 1.0
          const step =
            sceneRadiusRef.current *
            0.65 *
            prefsRef.current.speedScale *
            boost *
            dt
          moveVec.normalize().multiplyScalar(step)
          camera.position.add(moveVec)
          controls.target.add(moveVec)
          moved = true
        }
      }

      let animating = false
      const anim = camAnimRef.current
      if (anim) {
        const rawT = Math.min(1, Math.max(0, (now - anim.startTime) / anim.durationMs))
        const eased = 1 - Math.pow(1 - rawT, 3)
        camera.position.lerpVectors(anim.fromPos, anim.toPos, eased)
        controls.target.lerpVectors(anim.fromTarget, anim.toTarget, eased)
        animating = true
        if (rawT >= 1) {
          camAnimRef.current = null
        }
      }

      const dampingChanged = controls.update()
      const shouldRender =
        controlsDirty ||
        dampingChanged ||
        moved ||
        animating ||
        prefsRef.current.autoRotate ||
        dirtyFramesRef.current > 0

      if (shouldRender) {
        controlsDirty = false
        if (dirtyFramesRef.current > 0) {
          dirtyFramesRef.current -= 1
        }
        renderer.render(scene, camera)
        fpsFrameCount += 1
        lastRenderTimestamp = now
        lastIdleReported = false

        const elapsed = now - fpsWindowStart
        if (elapsed >= 500) {
          const measuredFps = Math.round((fpsFrameCount * 1000) / elapsed)
          setFps(measuredFps)
          fpsWindowStart = now
          fpsFrameCount = 0
        }
      } else if (!lastIdleReported && now - lastRenderTimestamp > 600) {
        lastIdleReported = true
        fpsWindowStart = now
        fpsFrameCount = 0
        setFps(null)
      }
    })

    return () => {
      disposed = true
      window.cancelAnimationFrame(initRaf)
      if (interactTimerRef.current !== null) {
        window.clearTimeout(interactTimerRef.current)
        interactTimerRef.current = null
      }
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current)
        toastTimerRef.current = null
      }
      controls.removeEventListener('change', onControlsChange)
      controls.removeEventListener('start', onInteractStart)
      controls.removeEventListener('end', onInteractEnd)
      renderer.domElement.removeEventListener('wheel', onWheel)
      renderer.domElement.removeEventListener('dblclick', onDblClick)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onBlur)
      resizeObserver.disconnect()
      renderer.setAnimationLoop(null)
      controls.dispose()
      if (splatRef.current) {
        scene.remove(splatRef.current)
        splatRef.current.dispose()
        splatRef.current = null
      }
      renderer.dispose()
      if (renderer.domElement.parentNode === host) {
        host.removeChild(renderer.domElement)
      }
      rendererRef.current = null
      sparkRef.current = null
      cameraRef.current = null
      controlsRef.current = null
      sceneRef.current = null
      framedKeyRef.current = null
    }
  }, [])

  // 2. Load / hot-swap SplatMesh when plyUrl updates (preserving camera on checkpoint refresh)
  useEffect(() => {
    const scene = sceneRef.current
    const camera = cameraRef.current
    const controls = controlsRef.current
    if (!scene || !camera || !controls) return

    let cancelled = false
    const isInitialForScene =
      splatRef.current === null || framedKeyRef.current !== activeSceneKey

    if (isInitialForScene) {
      setLoading(true)
      setSplatCount(null)
    } else {
      setRefreshing(true)
    }
    setLoadPct(null)
    setError(null)

    const nextMesh = new SplatMesh({
      url: plyUrl,
      raycastable: true,
      onProgress: (ev) => {
        if (cancelled) return
        if (ev.lengthComputable && ev.total > 0) {
          setLoadPct(Math.round((ev.loaded / ev.total) * 100))
        }
      },
    })
    nextMesh.quaternion.copy(
      computeMeshQuaternion(
        captureViewRef.current,
        prefsRef.current.userFlip,
        prefsRef.current.rotZSteps,
      ),
    )

    nextMesh.initialized
      .then(() => {
        if (cancelled || !sceneRef.current) {
          nextMesh.dispose()
          return
        }

        const meshQuat = computeMeshQuaternion(
          captureViewRef.current,
          prefsRef.current.userFlip,
          prefsRef.current.rotZSteps,
        )
        nextMesh.quaternion.copy(meshQuat)

        const prevMesh = splatRef.current
        scene.add(nextMesh)
        splatRef.current = nextMesh
        if (prevMesh) {
          scene.remove(prevMesh)
          prevMesh.dispose()
        }

        const count =
          nextMesh.packedSplats?.numSplats ??
          nextMesh.splats?.getNumSplats() ??
          null
        setSplatCount(count)

        if (framedKeyRef.current !== activeSceneKey) {
          framedKeyRef.current = activeSceneKey
          try {
            const cv = captureViewRef.current
            if (cv) {
              const worldCenter = new THREE.Vector3(
                cv.center[0],
                cv.center[1],
                cv.center[2],
              ).applyQuaternion(meshQuat)
              const worldCamPos = new THREE.Vector3(
                cv.camera_pos[0],
                cv.camera_pos[1],
                cv.camera_pos[2],
              ).applyQuaternion(meshQuat)

              sceneRadiusRef.current = Math.max(0.35, cv.radius)
              const horiz = worldCamPos.clone().sub(worldCenter)
              horiz.y = 0
              if (horiz.lengthSq() > 1e-6) {
                frontDirRef.current.copy(horiz.normalize())
              } else {
                frontDirRef.current.set(0, 0, 1)
              }

              initialTargetRef.current.copy(worldCenter)
              initialCamPosRef.current.copy(worldCamPos)
              controls.target.copy(worldCenter)
              camera.position.copy(worldCamPos)
              controls.update()
            } else {
              const { center, radius } = computeRobustBounds(nextMesh)
              sceneRadiusRef.current = radius
              frontDirRef.current.set(0, 0, 1)
              const dist = Math.max(0.5, Math.min(25, radius * 1.9))
              const camPos = new THREE.Vector3(
                center.x,
                center.y + radius * 0.25,
                center.z + dist,
              )

              initialTargetRef.current.copy(center)
              initialCamPosRef.current.copy(camPos)
              controls.target.copy(center)
              camera.position.copy(camPos)
              controls.update()
            }
          } catch {
            // Keep default framing if bounds cannot be computed
          }
        }
        markDirty(5)
        setLoading(false)
        setRefreshing(false)
      })
      .catch((err: unknown) => {
        if (cancelled) return
        nextMesh.dispose()
        const msg = err instanceof Error ? err.message : '无法解析或渲染 .ply 点云'
        setError(msg)
        setLoading(false)
        setRefreshing(false)
      })

    return () => {
      cancelled = true
    }
  }, [plyUrl, activeSceneKey, markDirty])

  useEffect(() => {
    if (controlsRef.current) {
      controlsRef.current.autoRotate = autoRotate
      markDirty(2)
    }
  }, [autoRotate, markDirty])

  useEffect(() => {
    if (controlsRef.current) {
      controlsRef.current.panSpeed = 1.6 * speedScale
      controlsRef.current.zoomSpeed = 1.6 * speedScale
      controlsRef.current.rotateSpeed = 0.85 + 0.15 * speedScale
    }
  }, [speedScale])

  useEffect(() => {
    if (sparkRef.current && rendererRef.current) {
      applySparkQuality(
        sparkRef.current,
        rendererRef.current,
        renderQuality,
        interactingRef.current,
        appliedDprRef,
      )
      markDirty(4)
    }
  }, [renderQuality, markDirty])

  useEffect(() => {
    if (splatRef.current) {
      splatRef.current.quaternion.copy(
        computeMeshQuaternion(captureView, userFlip, rotZSteps),
      )
      markDirty(3)
    }
  }, [captureView, userFlip, rotZSteps, markDirty])

  useEffect(() => {
    if (sceneRef.current) {
      sceneRef.current.background = new THREE.Color(BG_COLORS[bgTheme])
      markDirty(2)
    }
  }, [bgTheme, markDirty])

  const isLowPerfGpu =
    gpuInfo?.kind === 'integrated' || gpuInfo?.kind === 'software'
  const qualitySpec = QUALITY_CONFIG[renderQuality]

  return (
    <div
      ref={wrapperRef}
      className="relative flex h-full min-h-[360px] w-full flex-col overflow-hidden rounded-2xl border border-slate-800 bg-[#0b0f17]"
    >
      <div
        ref={canvasHostRef}
        className="h-full w-full cursor-grab active:cursor-grabbing"
      />

      {/* Top-left HUD info */}
      <div className="pointer-events-none absolute left-3.5 top-3.5 flex max-w-[calc(100%-8.5rem)] flex-wrap items-center gap-2">
        {title && (
          <div className="rounded-lg border border-slate-700/80 bg-slate-950/80 px-2.5 py-1 text-xs font-medium text-slate-200 backdrop-blur">
            {title}
          </div>
        )}
        {splatCount !== null && (
          <div className="rounded-lg border border-slate-700/80 bg-slate-950/80 px-2.5 py-1 font-mono text-[11px] text-cyan-300 backdrop-blur">
            {splatCount.toLocaleString()} Splats
          </div>
        )}
        {gpuInfo && (
          <button
            type="button"
            onClick={() => isLowPerfGpu && setGpuGuideOpen((v) => !v)}
            title={
              isLowPerfGpu
                ? `当前使用 ${gpuInfo.raw}，点击查看切换 RTX 独显提速指引`
                : `WebGL GPU: ${gpuInfo.raw}`
            }
            className={`pointer-events-auto inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-medium backdrop-blur transition ${
              isLowPerfGpu
                ? 'cursor-pointer border-amber-500/45 bg-amber-500/15 text-amber-200 hover:bg-amber-500/25'
                : 'cursor-default border-emerald-500/35 bg-slate-950/80 text-emerald-300'
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                isLowPerfGpu ? 'bg-amber-400' : 'bg-emerald-400'
              }`}
            />
            <Cpu className="h-3 w-3 shrink-0" />
            <span>
              {gpuInfo.shortName}
              {isLowPerfGpu ? ' · 切独显提速' : ''}
            </span>
            <span className="border-l border-current/25 pl-1.5 font-mono opacity-90">
              {fps !== null ? `${fps} FPS` : '省电待机'}
            </span>
          </button>
        )}
        {liveBadge && (
          <div className="inline-flex items-center gap-1.5 rounded-lg border border-cyan-500/40 bg-cyan-500/15 px-2.5 py-1 text-[11px] font-medium text-cyan-200 backdrop-blur">
            <span className="h-2 w-2 animate-pulse rounded-full bg-cyan-400" />
            <span>{liveBadge}</span>
          </div>
        )}
        {refreshing && (
          <div className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-500/40 bg-indigo-500/20 px-2.5 py-1 text-[11px] text-indigo-200 backdrop-blur">
            <Loader2 className="h-3 w-3 animate-spin" />
            <span>更新检查点中...</span>
          </div>
        )}
      </div>

      {/* Windows 11 Discrete GPU Guide Popover */}
      {gpuGuideOpen && gpuInfo && (
        <div className="absolute left-3.5 top-14 z-20 w-[min(25rem,calc(100%-1.75rem))] rounded-xl border border-amber-500/40 bg-slate-950/95 p-3.5 text-xs text-slate-200 shadow-2xl backdrop-blur">
          <div className="flex items-start justify-between gap-2">
            <div className="font-semibold text-amber-300">
              如何切换为 NVIDIA RTX 独显渲染？
            </div>
            <button
              type="button"
              onClick={() => setGpuGuideOpen(false)}
              className="rounded p-0.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <p className="mt-1.5 leading-relaxed text-slate-400">
            在 Windows 11 双显卡笔记本上，系统会自动覆盖网页设置，强制浏览器跑在核显（当前：{gpuInfo.raw}）。按以下 3 步绑定为独显后帧率可提升数倍：
          </p>
          <ol className="mt-2 list-decimal space-y-1.5 pl-4 text-[11px] text-slate-300">
            <li>
              按 <kbd className="rounded bg-slate-800 px-1 py-0.5 font-mono text-amber-200">Win + R</kbd>，粘贴以下地址回车打开显卡设置：
              <div className="mt-1 flex items-center gap-1.5">
                <code className="flex-1 truncate rounded bg-slate-900 px-2 py-1 font-mono text-[11px] text-cyan-300">
                  ms-settings:display-advancedgraphics
                </code>
                <button
                  type="button"
                  onClick={handleCopyGpuCmd}
                  className="inline-flex shrink-0 items-center gap-1 rounded bg-slate-800 px-2 py-1 text-[11px] text-slate-200 hover:bg-slate-700"
                >
                  {copiedCmd ? (
                    <>
                      <Check className="h-3 w-3 text-emerald-400" />
                      <span>已复制</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3 w-3" />
                      <span>复制</span>
                    </>
                  )}
                </button>
              </div>
            </li>
            <li>
              找到当前浏览器（Edge <code className="text-slate-200">msedge.exe</code> / Chrome <code className="text-slate-200">chrome.exe</code>），选项设为{' '}
              <span className="font-semibold text-emerald-300">「高性能 (NVIDIA RTX 4060)」</span>。
            </li>
            <li>
              <span className="font-semibold text-amber-200">完全退出并重启浏览器</span>（注意关闭托盘驻留后台），再刷新本页面即可看到左上角变为绿色独显加速。
            </li>
          </ol>
        </div>
      )}

      {/* Top-right Export button */}
      {downloadUrl && (
        <div className="absolute right-3.5 top-3.5">
          <a
            href={downloadUrl}
            download
            className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-600/90 px-3 py-1.5 text-xs font-semibold text-white shadow-lg backdrop-blur transition hover:bg-emerald-500"
          >
            <Download className="h-3.5 w-3.5" />
            <span>导出 .PLY</span>
          </a>
        </div>
      )}

      {/* Brief Focus Toast */}
      {focusToast && (
        <div className="pointer-events-none absolute left-1/2 top-14 -translate-x-1/2 rounded-lg border border-cyan-500/40 bg-slate-950/90 px-3 py-1 text-xs text-cyan-200 shadow-lg backdrop-blur">
          {focusToast}
        </div>
      )}

      {/* Shortcuts Help Popover */}
      {helpOpen && (
        <div className="absolute bottom-16 left-1/2 z-20 w-[min(22rem,calc(100%-1.5rem))] -translate-x-1/2 rounded-xl border border-slate-700/90 bg-slate-950/95 p-3.5 text-[11px] text-slate-300 shadow-2xl backdrop-blur">
          <div className="mb-2 flex items-center justify-between">
            <span className="font-semibold text-slate-100">3D 视图操作说明</span>
            <button
              type="button"
              onClick={() => setHelpOpen(false)}
              className="rounded p-0.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="grid grid-cols-2 gap-x-3 gap-y-1.5">
            <span><b className="text-slate-100">左键拖拽</b>：旋转视角</span>
            <span><b className="text-slate-100">右键拖拽</b>：平移视角</span>
            <span><b className="text-slate-100">滚轮</b>：按光标缩放</span>
            <span><b className="text-slate-100">双击模型</b>：聚焦该点</span>
            <span><b className="text-slate-100">WASD / QE</b>：自由漫游</span>
            <span><b className="text-slate-100">Shift / Alt</b>：2.5×快 / 0.35×慢</span>
            <span><b className="text-slate-100">1 / 2 / 3</b>：正 / 俯 / 侧视</span>
            <span><b className="text-slate-100">R / 空格 / F</b>：重置/自转/全屏</span>
          </div>
        </div>
      )}

      {/* Bottom floating controls toolbar */}
      <div className="absolute bottom-3.5 left-1/2 flex max-w-[calc(100%-1.5rem)] -translate-x-1/2 flex-wrap items-center justify-center gap-0.5 rounded-xl border border-slate-700/80 bg-slate-950/85 p-1.5 shadow-xl backdrop-blur">
        <button
          type="button"
          onClick={handleResetView}
          title={captureView ? '平滑重置到拍摄中心视角 (R)' : '平滑重置视角 (R)'}
          className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs text-slate-200 transition hover:bg-slate-800"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">重置</span>
        </button>

        {/* Quick View Presets */}
        <div className="hidden items-center rounded-lg border border-slate-800 bg-slate-900/80 p-0.5 md:flex">
          <button
            type="button"
            onClick={() => handlePresetView('front')}
            title="正视角 (1)"
            className="rounded px-1.5 py-0.5 text-[11px] text-slate-300 transition hover:bg-slate-800 hover:text-white"
          >
            正
          </button>
          <button
            type="button"
            onClick={() => handlePresetView('top')}
            title="45° 俯视角 (2)"
            className="rounded px-1.5 py-0.5 text-[11px] text-slate-300 transition hover:bg-slate-800 hover:text-white"
          >
            俯
          </button>
          <button
            type="button"
            onClick={() => handlePresetView('side')}
            title="侧视角 (3)"
            className="rounded px-1.5 py-0.5 text-[11px] text-slate-300 transition hover:bg-slate-800 hover:text-white"
          >
            侧
          </button>
        </div>

        <button
          type="button"
          onClick={handleCycleSpeed}
          title="切换平移、缩放与漫游速度 (1× / 2× / 4×)"
          className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs text-cyan-300 transition hover:bg-slate-800"
        >
          <Gauge className="h-3.5 w-3.5" />
          <span>{speedScale}×</span>
        </button>

        <button
          type="button"
          onClick={handleCycleQuality}
          title={`渲染画质档位：${qualitySpec.label}（${qualitySpec.hint}），点击切换`}
          className={`inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs transition hover:bg-slate-800 ${
            renderQuality === 'fast'
              ? 'text-emerald-300'
              : renderQuality === 'high'
                ? 'text-indigo-300'
                : 'text-slate-200'
          }`}
        >
          <SlidersHorizontal className="h-3.5 w-3.5" />
          <span>{qualitySpec.label}</span>
        </button>

        <button
          type="button"
          onClick={() => setUserFlip((v) => !v)}
          title="额外上下翻转 180°"
          className={`inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs transition ${
            userFlip
              ? 'bg-indigo-600/30 text-indigo-200'
              : 'text-slate-200 hover:bg-slate-800'
          }`}
        >
          <FlipVertical2 className="h-3.5 w-3.5" />
          <span className="hidden lg:inline">翻转</span>
        </button>

        <button
          type="button"
          onClick={() => setRotZSteps((s) => (s + 1) % 4)}
          title="顺时针旋转 90°"
          className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs text-slate-200 transition hover:bg-slate-800"
        >
          <RotateCw className="h-3.5 w-3.5" />
          <span className="hidden lg:inline">90°</span>
        </button>

        <button
          type="button"
          onClick={() => setAutoRotate((v) => !v)}
          title="自动环绕旋转 (空格)"
          className={`inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs transition ${
            autoRotate
              ? 'bg-indigo-600 text-white'
              : 'text-slate-200 hover:bg-slate-800'
          }`}
        >
          <Sparkles className="h-3.5 w-3.5" />
          <span className="hidden xl:inline">自转</span>
        </button>

        <button
          type="button"
          onClick={handleCycleBg}
          title="切换背景色"
          className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs text-slate-200 transition hover:bg-slate-800"
        >
          <Palette className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          onClick={() => setHelpOpen((v) => !v)}
          title="快捷键与操作说明 (? / H)"
          className={`inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs transition ${
            helpOpen
              ? 'bg-slate-800 text-cyan-300'
              : 'text-slate-300 hover:bg-slate-800'
          }`}
        >
          <HelpCircle className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          onClick={handleFullscreen}
          title="全屏查看 (F)"
          className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs text-slate-200 transition hover:bg-slate-800"
        >
          <Maximize2 className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Initial Loading Overlay */}
      {loading && (
        <div className="absolute inset-0 flex flex-col items-center justify-center bg-slate-950/85 backdrop-blur-sm">
          <Loader2 className="h-8 w-8 animate-spin text-indigo-400" />
          <div className="mt-3 text-sm font-medium text-slate-200">
            正在加载 3D Gaussian Splats{loadPct !== null ? ` (${loadPct}%)` : '...'}
          </div>
          <div className="mt-1 text-xs text-slate-400">
            WebGL2 SparkJS 实时渲染初始化中
          </div>
        </div>
      )}

      {/* Error Overlay */}
      {error && (
        <div className="absolute inset-0 flex flex-col items-center justify-center bg-slate-950/90 p-6 text-center">
          <div className="text-sm font-semibold text-rose-400">3DGS 模型加载失败</div>
          <div className="mt-1 max-w-md text-xs text-slate-400">{error}</div>
        </div>
      )}
    </div>
  )
}
