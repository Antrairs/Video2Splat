import { SparkRenderer, SplatMesh } from '@sparkjsdev/spark'
import {
  Download,
  FlipVertical2,
  Gauge,
  Loader2,
  Maximize2,
  Palette,
  RefreshCw,
  RotateCw,
  Sparkles,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'

interface SplatViewerProps {
  plyUrl: string
  sceneKey?: string
  downloadUrl?: string
  title?: string
  liveBadge?: string
}

type BgTheme = 'slate' | 'black' | 'light'
type SpeedScale = 1 | 2 | 4

const BG_COLORS: Record<BgTheme, string> = {
  slate: '#0b0f17',
  black: '#000000',
  light: '#e2e8f0',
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
  downloadUrl,
  title,
  liveBadge,
}: SplatViewerProps) {
  const wrapperRef = useRef<HTMLDivElement | null>(null)
  const canvasHostRef = useRef<HTMLDivElement | null>(null)

  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null)
  const controlsRef = useRef<OrbitControls | null>(null)
  const splatRef = useRef<SplatMesh | null>(null)
  const sceneRef = useRef<THREE.Scene | null>(null)
  const framedKeyRef = useRef<string | null>(null)
  const sceneRadiusRef = useRef<number>(1.8)
  const initialCamPosRef = useRef<THREE.Vector3>(new THREE.Vector3(0, 0.8, 3.2))
  const initialTargetRef = useRef<THREE.Vector3>(new THREE.Vector3(0, 0, 0))

  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [loadPct, setLoadPct] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [splatCount, setSplatCount] = useState<number | null>(null)
  const [autoRotate, setAutoRotate] = useState(false)
  const [flippedX, setFlippedX] = useState(true)
  const [rotZSteps, setRotZSteps] = useState(0)
  const [bgTheme, setBgTheme] = useState<BgTheme>('slate')
  const [speedScale, setSpeedScale] = useState<SpeedScale>(2)

  const prefsRef = useRef({
    autoRotate,
    flippedX,
    rotZSteps,
    bgTheme,
    speedScale,
  })
  useEffect(() => {
    prefsRef.current = { autoRotate, flippedX, rotZSteps, bgTheme, speedScale }
  }, [autoRotate, flippedX, rotZSteps, bgTheme, speedScale])

  const activeSceneKey = sceneKey ?? plyUrl

  // 1. Initialize WebGL / SparkRenderer / OrbitControls + WASD keyboard glide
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
    })
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
    renderer.setSize(width, height)
    host.innerHTML = ''
    host.appendChild(renderer.domElement)

    const spark = new SparkRenderer({ renderer })
    scene.add(spark)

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

    const pressedKeys = new Set<string>()
    const forwardVec = new THREE.Vector3()
    const rightVec = new THREE.Vector3()
    const upVec = new THREE.Vector3()
    const moveVec = new THREE.Vector3()

    const onKeyDown = (ev: KeyboardEvent) => {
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
        pressedKeys.add(key)
      }
    }

    const onKeyUp = (ev: KeyboardEvent) => {
      pressedKeys.delete(ev.key.toLowerCase())
    }

    const onBlur = () => {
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
    })
    resizeObserver.observe(host)

    let lastTime = performance.now()
    renderer.setAnimationLoop((now) => {
      if (disposed) return
      const dt = Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000))
      lastTime = now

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
          const boost = pressedKeys.has('shift') ? 2.5 : 1.0
          const step =
            sceneRadiusRef.current *
            0.65 *
            prefsRef.current.speedScale *
            boost *
            dt
          moveVec.normalize().multiplyScalar(step)
          camera.position.add(moveVec)
          controls.target.add(moveVec)
        }
      }

      controls.update()
      renderer.render(scene, camera)
    })

    return () => {
      disposed = true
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
      onProgress: (ev) => {
        if (cancelled) return
        if (ev.lengthComputable && ev.total > 0) {
          setLoadPct(Math.round((ev.loaded / ev.total) * 100))
        }
      },
    })
    nextMesh.rotation.set(
      prefsRef.current.flippedX ? Math.PI : 0,
      0,
      prefsRef.current.rotZSteps * (Math.PI / 2),
    )

    nextMesh.initialized
      .then(() => {
        if (cancelled || !sceneRef.current) {
          nextMesh.dispose()
          return
        }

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
            const { center, radius } = computeRobustBounds(nextMesh)
            sceneRadiusRef.current = radius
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
          } catch {
            // Keep default framing if bounds cannot be computed
          }
        }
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
  }, [plyUrl, activeSceneKey])

  useEffect(() => {
    if (controlsRef.current) {
      controlsRef.current.autoRotate = autoRotate
    }
  }, [autoRotate])

  useEffect(() => {
    if (controlsRef.current) {
      controlsRef.current.panSpeed = 1.6 * speedScale
      controlsRef.current.zoomSpeed = 1.6 * speedScale
      controlsRef.current.rotateSpeed = 0.85 + 0.15 * speedScale
    }
  }, [speedScale])

  useEffect(() => {
    if (splatRef.current) {
      splatRef.current.rotation.set(
        flippedX ? Math.PI : 0,
        0,
        rotZSteps * (Math.PI / 2),
      )
    }
  }, [flippedX, rotZSteps])

  useEffect(() => {
    if (sceneRef.current) {
      sceneRef.current.background = new THREE.Color(BG_COLORS[bgTheme])
    }
  }, [bgTheme])

  const handleResetView = () => {
    if (!cameraRef.current || !controlsRef.current) return
    cameraRef.current.position.copy(initialCamPosRef.current)
    controlsRef.current.target.copy(initialTargetRef.current)
    controlsRef.current.update()
  }

  const handleCycleSpeed = () => {
    setSpeedScale((prev) => (prev === 1 ? 2 : prev === 2 ? 4 : 1))
  }

  const handleCycleBg = () => {
    setBgTheme((prev) =>
      prev === 'slate' ? 'black' : prev === 'black' ? 'light' : 'slate',
    )
  }

  const handleFullscreen = () => {
    if (!wrapperRef.current) return
    if (document.fullscreenElement) {
      void document.exitFullscreen()
    } else {
      void wrapperRef.current.requestFullscreen()
    }
  }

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
      <div className="pointer-events-none absolute left-3.5 top-3.5 flex flex-wrap items-center gap-2">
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

      {/* Bottom floating controls toolbar */}
      <div className="absolute bottom-3.5 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-xl border border-slate-700/80 bg-slate-950/85 p-1.5 shadow-xl backdrop-blur">
        <button
          type="button"
          onClick={handleResetView}
          title="重置视角"
          className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs text-slate-200 transition hover:bg-slate-800"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">重置</span>
        </button>

        <button
          type="button"
          onClick={handleCycleSpeed}
          title="切换平移与缩放灵敏度 (1× / 2× / 4×)"
          className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs text-cyan-300 transition hover:bg-slate-800"
        >
          <Gauge className="h-3.5 w-3.5" />
          <span>{speedScale}×</span>
        </button>

        <button
          type="button"
          onClick={() => setFlippedX((v) => !v)}
          title="上下翻转 (切换 Y-Up / Y-Down)"
          className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs transition ${
            flippedX
              ? 'bg-indigo-600/30 text-indigo-200'
              : 'text-slate-200 hover:bg-slate-800'
          }`}
        >
          <FlipVertical2 className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">翻转</span>
        </button>

        <button
          type="button"
          onClick={() => setRotZSteps((s) => (s + 1) % 4)}
          title="顺时针旋转 90°"
          className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs text-slate-200 transition hover:bg-slate-800"
        >
          <RotateCw className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">旋转90°</span>
        </button>

        <button
          type="button"
          onClick={() => setAutoRotate((v) => !v)}
          title="自动环绕旋转"
          className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs transition ${
            autoRotate
              ? 'bg-indigo-600 text-white'
              : 'text-slate-200 hover:bg-slate-800'
          }`}
        >
          <Sparkles className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">自动旋转</span>
        </button>

        <button
          type="button"
          onClick={handleCycleBg}
          title="切换背景色"
          className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs text-slate-200 transition hover:bg-slate-800"
        >
          <Palette className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">背景</span>
        </button>

        <button
          type="button"
          onClick={handleFullscreen}
          title="全屏查看"
          className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs text-slate-200 transition hover:bg-slate-800"
        >
          <Maximize2 className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Controls hint */}
      <div className="pointer-events-none absolute bottom-4 right-4 hidden text-[11px] text-slate-400 lg:block">
        左键旋转 · 右键平移 · 滚轮缩放 · WASD/QE 移动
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
