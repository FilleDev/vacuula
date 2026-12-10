import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { useTranslation } from 'react-i18next'
import { FaRedo, FaUndo } from 'react-icons/fa'
import { PiChargingStation, PiEraser, PiHandGrabbing, PiLineSegment, PiPaintBrush, PiRectangle } from 'react-icons/pi'
import styles from './mapEditor.module.scss'
import Drawer from '../../components/drawer/drawer'
import Input from '../../components/input/input'
import Button from '../../components/button/button'
import { Http } from '../../http'
import { useRobot } from '../../context/useRobot'
import { usePersistentMaps } from '../../loaders/resources'
import type { Floorplan } from '../../types/neato/gen4'
import type { NoGoLine, Offset, Zone } from '../../components/map/types'
import { drawBase, drawNoGoLines, drawZones, getShape, onDockImageReady } from '../../components/map/drawingFunctions'
import { MapLayer } from '../../components/map/mapLayer'
import { readMapToken } from '../../components/map/constants'
import { calcFitZoomAndOffset } from '../../components/map/utils'
import { loadSelectedMapShape } from '../settings/mapshapes'
import { PAINT, buildPgm, classify, isObstacle, deflate, inflate, parsePgm, toBase64, type PaintKind, type Pgm } from './pgm'

// Map editor (Gen4): paint walls, floor and unknown into the robot's rank map
// (and the matching track map), move the charging base, and save the result
// as a NEW floor plan. The server copies the zones and No-Go lines over and
// keeps the original, so going back is using the original map again.

type Tool = 'pan' | 'brush' | 'erase' | 'line' | 'rect' | 'base'
type Base = [number, number, number]

interface EditorMap {
    rankPgm: Pgm
    realPgm: Pgm | null      // null when the track map does not match the rank map's size
    rank: Uint8Array
    real: Uint8Array | null
    classes: Uint8Array      // unknown / free / wall per cell, for drawMap
    changed: Set<number>     // cells that differ from the original
    obstacles: Set<number>   // cells of 0xdd..0xfe (an obstacle, not a 0xff wall)
    width: number
    height: number
}

type Step =
    | { kind: 'cells', idx: Int32Array, rankBefore: Uint8Array, realBefore: Uint8Array, rankAfter: Uint8Array, realAfter: Uint8Array }
    | { kind: 'base', before: Base | null, after: Base, fromSlider?: boolean }

type Gesture =
    | { kind: 'none' }
    | { kind: 'pan', x: number, y: number }
    | { kind: 'paint', last: [number, number] }
    | { kind: 'shape', start: [number, number], end: [number, number] }
    | { kind: 'base', before: Base | null, current: Base }
    | { kind: 'pinch', distance: number, zoom: number, mid: [number, number], offset: Offset }

const NO_BASE = 2147483647
const MIN_ZOOM = 0.2
const MAX_ZOOM = 60
const TOOLBAR_SPACE = 64          // px kept free above the map for the tool buttons
const DRAWER_OPEN_PERCENT = 45
const MAX_BRUSH = 25              // cells, 1 m at the robot's 40 mm

export default function MapEditor() {
    const { t } = useTranslation()
    const navigate = useNavigate()
    const { mapId } = useParams()
    const { robot } = useRobot()
    const { data: persistentMaps, refresh: refreshMaps } = usePersistentMaps()
    const floorplan = (persistentMaps as Floorplan[] | undefined)?.find(m => m.id === mapId)

    const canvasRef = useRef<HTMLCanvasElement>(null)
    const mapRef = useRef<EditorMap | null>(null)
    const zoomRef = useRef(4)
    const offsetRef = useRef<Offset>({ x: 0, y: 0 })
    const gestureRef = useRef<Gesture>({ kind: 'none' })
    const pointersRef = useRef(new Map<number, [number, number]>())
    const strokeRef = useRef(new Map<number, [number, number]>())
    const undoRef = useRef<Step[]>([])
    const redoRef = useRef<Step[]>([])
    const frameRef = useRef(0)
    // the map's dots, drawn once and copied while panning (see mapLayer.ts)
    const layerRef = useRef<MapLayer | null>(null)
    if (!layerRef.current) layerRef.current = new MapLayer(() => requestDraw())
    useEffect(() => () => layerRef.current?.dispose(), [])

    const [loadError, setLoadError] = useState<string>()
    const [loaded, setLoaded] = useState(false)
    const [boundaries, setBoundaries] = useState<(NoGoLine | Zone)[]>([])
    const [tool, setTool] = useState<Tool>('brush')
    const [paint, setPaint] = useState<PaintKind>('wall')
    const [brush, setBrush] = useState(3)
    const [showBoundaries, setShowBoundaries] = useState(true)
    // off: painted cells look exactly like the same kind of cell already on the map
    const [showChanges, setShowChanges] = useState(false)
    const [base, setBase] = useState<Base | null>(null)
    const [name, setName] = useState('')
    const [sendToRobot, setSendToRobot] = useState(true)
    const [drawerOpen, setDrawerOpen] = useState(true)
    const [changedCount, setChangedCount] = useState(0)
    const [history, setHistory] = useState({ undo: 0, redo: 0 })
    const [saving, setSaving] = useState(false)
    const [status, setStatus] = useState<string>()
    const [savedId, setSavedId] = useState<string>()

    // values the canvas handlers and draw() read without re-binding
    const live = useRef({ tool, paint, brush, showBoundaries, showChanges, base, boundaries, floorplan })
    live.current = { tool, paint, brush, showBoundaries, showChanges, base, boundaries, floorplan }

    // ─────────────────────────────
    // Loading
    // ─────────────────────────────

    useEffect(() => {
        if (!persistentMaps) refreshMaps()
        onDockImageReady(() => requestDraw())
    }, [])

    useEffect(() => {
        if (!floorplan || mapRef.current) return
        let cancelled = false
        const load = async (which: 'rank' | 'real') =>
            parsePgm(await inflate(new Uint8Array((await Http.getRawMap(robot.serial, floorplan.id, which)).data)))
        Promise.all([load('rank'), load('real').catch(() => null), Http.getBoundaries(robot.serial, floorplan.id)])
            .then(([rankPgm, realPgm, b]) => {
                if (cancelled) return
                const sameSize = !!realPgm && realPgm.width === rankPgm.width && realPgm.height === rankPgm.height
                mapRef.current = {
                    rankPgm,
                    realPgm: sameSize ? realPgm : null,
                    rank: rankPgm.cells.slice(),
                    real: sameSize ? realPgm!.cells.slice() : null,
                    classes: rankPgm.cells.map(classify),
                    changed: new Set(),
                    obstacles: new Set(rankPgm.cells.reduce<number[]>((a, v, i) => (isObstacle(v) && a.push(i), a), [])),
                    width: rankPgm.width,
                    height: rankPgm.height,
                }
                setBoundaries(b.data ?? [])
                const fb = floorplan.base
                setBase(Array.isArray(fb) && fb[0] !== NO_BASE && fb[1] !== NO_BASE ? [fb[0], fb[1], fb[2] ?? 0] : null)
                setName(t('mapEditor.editedName', { name: floorplan.name }))
                setSendToRobot(floorplan.promoted)
                setLoaded(true)
            })
            .catch(e => !cancelled && setLoadError(errorText(e)))
        return () => { cancelled = true }
    }, [floorplan?.id])

    // ─────────────────────────────
    // Drawing
    // ─────────────────────────────

    const draw = () => {
        frameRef.current = 0
        const canvas = canvasRef.current
        const m = mapRef.current
        const fp = live.current.floorplan
        if (!canvas || !m || !fp) return
        const ctx = canvas.getContext('2d')
        if (!ctx) return
        const zoom = zoomRef.current, offset = offsetRef.current
        const size = { width: m.width, height: m.height }

        const layer = layerRef.current!
        layer.setCells(m.classes, m.width, m.height)
        layer.draw(ctx, canvas, zoom, offset, { shape: loadSelectedMapShape(), backgroundToken: '--map-editor-bg', shownUnknown: m.changed })

        // changed cells, tinted in the accent colour
        if (live.current.showChanges && m.changed.size) {
            const c0 = Math.floor(-offset.x / zoom) - 1, r0 = Math.floor(-offset.y / zoom) - 1
            const c1 = c0 + canvas.width / zoom + 2, r1 = r0 + canvas.height / zoom + 2
            const px = Math.max(1, zoom)
            ctx.save()
            ctx.globalAlpha = 0.35
            ctx.fillStyle = readMapToken('--accent')
            for (const i of m.changed) {
                const c = i % m.width, r = (i / m.width) | 0
                if (c < c0 || c > c1 || r < r0 || r > r1) continue
                ctx.fillRect(offset.x + c * zoom, offset.y + r * zoom, px, px)
            }
            ctx.restore()
        }

        // obstacles over the walls drawMap drew there (and over the tint), in the warning colour
        // and the same cell shape and size as drawMap's walls
        if (m.obstacles.size) {
            const c0 = Math.floor(-offset.x / zoom) - 1, r0 = Math.floor(-offset.y / zoom) - 1
            const c1 = c0 + canvas.width / zoom + 2, r1 = r0 + canvas.height / zoom + 2
            const shape = getShape(loadSelectedMapShape(), Math.max(1.5, zoom * 0.75))
            ctx.save()
            ctx.fillStyle = readMapToken('--warn')
            for (const i of m.obstacles) {
                const c = i % m.width, r = (i / m.width) | 0
                if (c < c0 || c > c1 || r < r0 || r > r1) continue
                ctx.setTransform(1, 0, 0, 1, offset.x + c * zoom + zoom / 2, offset.y + r * zoom + zoom / 2)
                ctx.fill(shape)
            }
            ctx.restore()
        }

        if (live.current.showBoundaries) {
            const b = live.current.boundaries
            drawZones(ctx, b.filter(x => x.type === 'polygon') as Zone[], zoom, offset, size, true)
            drawNoGoLines(ctx, b.filter(x => x.type === 'polyline') as NoGoLine[], zoom, offset, size, true)
        }

        const bs = live.current.base
        if (bs) {
            // rows run from the highest y down, and the robot's angles turn
            // counter-clockwise with y up: flip both for the screen
            const [cx, cy] = mmToCell(bs[0], bs[1])
            drawBase(ctx, { x: cx / m.width, y: cy / m.height, dir: -bs[2] }, zoom, offset, size, fp.resolution)
        }

        // line / box being dragged
        const g = gestureRef.current
        if (g.kind === 'shape') {
            ctx.save()
            ctx.strokeStyle = readMapToken('--map-in-progress')
            ctx.fillStyle = readMapToken('--map-in-progress')
            ctx.globalAlpha = 0.6
            if (live.current.tool === 'rect') {
                const [a, b] = [Math.min(g.start[0], g.end[0]), Math.min(g.start[1], g.end[1])]
                const [w, h] = [Math.abs(g.end[0] - g.start[0]) + 1, Math.abs(g.end[1] - g.start[1]) + 1]
                ctx.fillRect(offset.x + a * zoom, offset.y + b * zoom, w * zoom, h * zoom)
            } else {
                ctx.lineWidth = Math.max(2, live.current.brush * zoom)
                ctx.lineCap = 'round'
                ctx.beginPath()
                ctx.moveTo(offset.x + (g.start[0] + 0.5) * zoom, offset.y + (g.start[1] + 0.5) * zoom)
                ctx.lineTo(offset.x + (g.end[0] + 0.5) * zoom, offset.y + (g.end[1] + 0.5) * zoom)
                ctx.stroke()
            }
            ctx.restore()
        }
    }
    const drawRef = useRef(draw)
    drawRef.current = draw
    const requestDraw = useCallback(() => {
        if (!frameRef.current) frameRef.current = requestAnimationFrame(() => drawRef.current())
    }, [])

    useEffect(requestDraw, [loaded, showBoundaries, showChanges, base, boundaries, tool])

    // canvas follows its container; fit the map above the drawer once loaded
    useEffect(() => {
        const canvas = canvasRef.current
        const parent = canvas?.parentElement
        if (!canvas || !parent) return
        let fitted = false
        const resize = () => {
            const { width, height } = parent.getBoundingClientRect()
            canvas.width = width
            canvas.height = height
            const m = mapRef.current
            if (m && !fitted) {
                fitted = true
                // the drawer's height is a share of the window, not of the canvas
                const usable = Math.max(100, height - window.innerHeight * DRAWER_OPEN_PERCENT / 100 - TOOLBAR_SPACE)
                const fit = calcFitZoomAndOffset(m.classes as unknown as number[], m, width, usable, MIN_ZOOM, MAX_ZOOM)
                    ?? { zoom: Math.min(width / m.width, usable / m.height), offset: { x: 0, y: 0 } }
                zoomRef.current = fit.zoom
                offsetRef.current = { x: fit.offset.x, y: fit.offset.y + TOOLBAR_SPACE }
            }
            requestDraw()
        }
        resize()
        const ro = new ResizeObserver(resize)
        ro.observe(parent)
        return () => ro.disconnect()
    }, [loaded])

    // ─────────────────────────────
    // Coordinates
    // ─────────────────────────────

    const mmToCell = (x: number, y: number): [number, number] => {
        const fp = live.current.floorplan!, m = mapRef.current!
        return [(x - fp.origin[0]) / fp.resolution, m.height - (y - fp.origin[1]) / fp.resolution]
    }
    const cellToMm = (c: number, r: number): [number, number] => {
        const fp = live.current.floorplan!, m = mapRef.current!
        return [Math.round(fp.origin[0] + c * fp.resolution), Math.round(fp.origin[1] + (m.height - r) * fp.resolution)]
    }
    const screenToCell = (clientX: number, clientY: number): [number, number] => {
        const rect = canvasRef.current!.getBoundingClientRect()
        return [(clientX - rect.left - offsetRef.current.x) / zoomRef.current, (clientY - rect.top - offsetRef.current.y) / zoomRef.current]
    }
    const cellOf = (clientX: number, clientY: number): [number, number] => {
        const [c, r] = screenToCell(clientX, clientY)
        return [Math.floor(c), Math.floor(r)]
    }

    // ─────────────────────────────
    // Editing cells
    // ─────────────────────────────

    const setCell = (i: number) => {
        const m = mapRef.current!
        // the eraser makes cells unknown in both maps, like the area outside the rooms
        const p = live.current.tool === 'erase' ? PAINT.unknown : PAINT[live.current.paint]
        const stroke = strokeRef.current
        if (!stroke.has(i)) stroke.set(i, [m.rank[i], m.real ? m.real[i] : 0])
        m.rank[i] = p.rank
        // every paint goes into the track map too, so the map the robot plans
        // its paths on always agrees with the one it finds itself on
        if (m.real) m.real[i] = p.real
        refreshCell(i)
    }

    const refreshCell = (i: number) => {
        const m = mapRef.current!
        m.classes[i] = classify(m.rank[i])
        layerRef.current?.markDirty(i)
        if (isObstacle(m.rank[i])) m.obstacles.add(i)
        else m.obstacles.delete(i)
        const differs = m.rank[i] !== m.rankPgm.cells[i] || (!!m.real && m.real[i] !== m.realPgm!.cells[i])
        if (differs) m.changed.add(i)
        else m.changed.delete(i)
    }

    const stamp = (c: number, r: number) => {
        const m = mapRef.current!
        const n = live.current.brush
        const rad = (n - 1) / 2
        const lo = -Math.floor(rad), hi = Math.ceil(rad)
        for (let dy = lo; dy <= hi; dy++) {
            for (let dx = lo; dx <= hi; dx++) {
                if (n > 3 && dx * dx + dy * dy > (n / 2) * (n / 2)) continue
                const x = c + dx, y = r + dy
                if (x < 0 || y < 0 || x >= m.width || y >= m.height) continue
                setCell(y * m.width + x)
            }
        }
    }

    const stampLine = (a: [number, number], b: [number, number]) => {
        let [x0, y0] = a
        const [x1, y1] = b
        const dx = Math.abs(x1 - x0), dy = -Math.abs(y1 - y0)
        const sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1
        let err = dx + dy
        for (;;) {
            stamp(x0, y0)
            if (x0 === x1 && y0 === y1) break
            const e2 = 2 * err
            if (e2 >= dy) { err += dy; x0 += sx }
            if (e2 <= dx) { err += dx; y0 += sy }
        }
    }

    const fillRect = (a: [number, number], b: [number, number]) => {
        const m = mapRef.current!
        const x0 = Math.max(0, Math.min(a[0], b[0])), x1 = Math.min(m.width - 1, Math.max(a[0], b[0]))
        const y0 = Math.max(0, Math.min(a[1], b[1])), y1 = Math.min(m.height - 1, Math.max(a[1], b[1]))
        for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) setCell(y * m.width + x)
    }

    const pushStep = (step: Step) => {
        undoRef.current.push(step)
        redoRef.current = []
        syncCounters()
    }

    const syncCounters = () => {
        setChangedCount(mapRef.current?.changed.size ?? 0)
        setHistory({ undo: undoRef.current.length, redo: redoRef.current.length })
    }

    const commitStroke = () => {
        const m = mapRef.current!
        const stroke = strokeRef.current
        if (!stroke.size) return
        const n = stroke.size
        const step: Step = {
            kind: 'cells', idx: new Int32Array(n),
            rankBefore: new Uint8Array(n), realBefore: new Uint8Array(n),
            rankAfter: new Uint8Array(n), realAfter: new Uint8Array(n),
        }
        let k = 0
        for (const [i, [rk, rl]] of stroke) {
            step.idx[k] = i
            step.rankBefore[k] = rk
            step.realBefore[k] = rl
            step.rankAfter[k] = m.rank[i]
            step.realAfter[k] = m.real ? m.real[i] : 0
            k++
        }
        stroke.clear()
        pushStep(step)
    }

    const cancelStroke = () => {
        const m = mapRef.current!
        for (const [i, [rk, rl]] of strokeRef.current) {
            m.rank[i] = rk
            if (m.real) m.real[i] = rl
            refreshCell(i)
        }
        strokeRef.current.clear()
    }

    const applyStep = (step: Step, forward: boolean) => {
        const m = mapRef.current!
        if (step.kind === 'base') {
            setBase(forward ? step.after : step.before)
            return
        }
        const rank = forward ? step.rankAfter : step.rankBefore
        const real = forward ? step.realAfter : step.realBefore
        for (let k = 0; k < step.idx.length; k++) {
            const i = step.idx[k]
            m.rank[i] = rank[k]
            if (m.real) m.real[i] = real[k]
            refreshCell(i)
        }
    }

    const undo = () => {
        const step = undoRef.current.pop()
        if (!step) return
        applyStep(step, false)
        redoRef.current.push(step)
        syncCounters()
        requestDraw()
    }
    const redo = () => {
        const step = redoRef.current.pop()
        if (!step) return
        applyStep(step, true)
        undoRef.current.push(step)
        syncCounters()
        requestDraw()
    }

    const setBaseDir = (dir: number) => {
        const before = live.current.base
        if (!before) return
        const after: Base = [before[0], before[1], dir]
        // one undo step for one go with the slider
        const last = undoRef.current[undoRef.current.length - 1]
        if (last?.kind === 'base' && last.fromSlider) last.after = after
        else pushStep({ kind: 'base', before, after, fromSlider: true })
        setBase(after)
    }

    // ─────────────────────────────
    // Pointer input: one finger or the mouse uses the tool, two fingers pan
    // and zoom; the middle and right buttons always pan.
    // ─────────────────────────────

    const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
        if (!mapRef.current || saving) return
        e.currentTarget.setPointerCapture(e.pointerId)
        const pointers = pointersRef.current
        pointers.set(e.pointerId, [e.clientX, e.clientY])

        if (pointers.size === 2) {
            // a second finger: drop what the first one started and pinch instead
            if (gestureRef.current.kind === 'paint') cancelStroke()
            if (gestureRef.current.kind === 'base') setBase(gestureRef.current.before)
            const [[ax, ay], [bx, by]] = [...pointers.values()]
            gestureRef.current = {
                kind: 'pinch', distance: Math.hypot(ax - bx, ay - by) || 1, zoom: zoomRef.current,
                mid: [(ax + bx) / 2, (ay + by) / 2], offset: { ...offsetRef.current },
            }
            requestDraw()
            return
        }
        if (pointers.size > 2) return

        const t = live.current.tool
        if (t === 'pan' || e.button === 1 || e.button === 2) {
            gestureRef.current = { kind: 'pan', x: e.clientX, y: e.clientY }
            return
        }
        const cell = cellOf(e.clientX, e.clientY)
        if (t === 'brush' || t === 'erase') {
            strokeRef.current.clear()
            stamp(cell[0], cell[1])
            gestureRef.current = { kind: 'paint', last: cell }
        } else if (t === 'line' || t === 'rect') {
            gestureRef.current = { kind: 'shape', start: cell, end: cell }
        } else if (t === 'base') {
            const before = live.current.base
            moveBase(e.clientX, e.clientY, before)
        }
        requestDraw()
    }

    const moveBase = (clientX: number, clientY: number, before: Base | null) => {
        const m = mapRef.current!
        const [c, r] = screenToCell(clientX, clientY)
        const cc = Math.min(m.width - 0.5, Math.max(0.5, c)), rr = Math.min(m.height - 0.5, Math.max(0.5, r))
        const [x, y] = cellToMm(cc, rr)
        const current: Base = [x, y, before?.[2] ?? 0]
        gestureRef.current = { kind: 'base', before, current }
        setBase(current)
    }

    const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
        const pointers = pointersRef.current
        if (!pointers.has(e.pointerId)) return
        pointers.set(e.pointerId, [e.clientX, e.clientY])
        const g = gestureRef.current

        if (g.kind === 'pinch' && pointers.size >= 2) {
            const [[ax, ay], [bx, by]] = [...pointers.values()]
            const rect = e.currentTarget.getBoundingClientRect()
            const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, g.zoom * Math.hypot(ax - bx, ay - by) / g.distance))
            const mid = [(ax + bx) / 2, (ay + by) / 2]
            // the map point under the starting midpoint follows the fingers
            const wx = (g.mid[0] - rect.left - g.offset.x) / g.zoom
            const wy = (g.mid[1] - rect.top - g.offset.y) / g.zoom
            zoomRef.current = zoom
            offsetRef.current = { x: mid[0] - rect.left - wx * zoom, y: mid[1] - rect.top - wy * zoom }
        } else if (g.kind === 'pan') {
            offsetRef.current = { x: offsetRef.current.x + e.clientX - g.x, y: offsetRef.current.y + e.clientY - g.y }
            gestureRef.current = { kind: 'pan', x: e.clientX, y: e.clientY }
        } else if (g.kind === 'paint') {
            const cell = cellOf(e.clientX, e.clientY)
            if (cell[0] === g.last[0] && cell[1] === g.last[1]) return
            stampLine(g.last, cell)
            gestureRef.current = { kind: 'paint', last: cell }
        } else if (g.kind === 'shape') {
            gestureRef.current = { ...g, end: cellOf(e.clientX, e.clientY) }
        } else if (g.kind === 'base') {
            moveBase(e.clientX, e.clientY, g.before)
        } else {
            return
        }
        requestDraw()
    }

    const onPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
        const pointers = pointersRef.current
        if (!pointers.delete(e.pointerId)) return
        const g = gestureRef.current
        if (g.kind === 'pinch') {
            // the gesture ends when the last finger lifts, never in a stroke
            if (pointers.size === 0) gestureRef.current = { kind: 'none' }
            return
        }
        if (pointers.size > 0) return
        if (e.type === 'pointercancel') {
            if (g.kind === 'paint') cancelStroke()
            if (g.kind === 'base') setBase(g.before)
        } else if (g.kind === 'paint') {
            commitStroke()
        } else if (g.kind === 'shape') {
            strokeRef.current.clear()
            if (live.current.tool === 'rect') fillRect(g.start, g.end)
            else stampLine(g.start, g.end)
            commitStroke()
        } else if (g.kind === 'base') {
            const after = g.current
            if (!g.before || after[0] !== g.before[0] || after[1] !== g.before[1]) pushStep({ kind: 'base', before: g.before, after })
        }
        gestureRef.current = { kind: 'none' }
        requestDraw()
    }

    // wheel zoom (a native listener: React's is passive and cannot stop the page scrolling)
    useEffect(() => {
        const canvas = canvasRef.current
        if (!canvas) return
        const onWheel = (e: WheelEvent) => {
            e.preventDefault()
            const rect = canvas.getBoundingClientRect()
            const mx = e.clientX - rect.left, my = e.clientY - rect.top
            const old = zoomRef.current
            const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, old * (e.deltaY < 0 ? 1.15 : 1 / 1.15)))
            const o = offsetRef.current
            offsetRef.current = { x: mx - (mx - o.x) / old * zoom, y: my - (my - o.y) / old * zoom }
            zoomRef.current = zoom
            requestDraw()
        }
        canvas.addEventListener('wheel', onWheel, { passive: false })
        return () => canvas.removeEventListener('wheel', onWheel)
    }, [])

    // Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if (!(e.ctrlKey || e.metaKey) || (e.target as HTMLElement)?.tagName === 'INPUT') return
            const k = e.key.toLowerCase()
            if (k === 'z' && !e.shiftKey) { e.preventDefault(); undo() }
            else if (k === 'y' || (k === 'z' && e.shiftKey)) { e.preventDefault(); redo() }
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
    })

    // ─────────────────────────────
    // Saving
    // ─────────────────────────────

    const fb = floorplan?.base
    const baseMoved = !!base && (!fb || base[0] !== fb[0] || base[1] !== fb[1] || base[2] !== fb[2])
    const dirty = changedCount > 0 || baseMoved

    const save = async () => {
        const m = mapRef.current
        if (!m || !floorplan || !dirty) return
        setSaving(true)
        setStatus(t('mapEditor.saving'))
        let newId: string | undefined
        try {
            const differs = (a: Uint8Array, b: Uint8Array) => a.some((v, i) => v !== b[i])
            const body: Parameters<typeof Http.postMapEdit>[2] = { name: name.trim() || undefined }
            if (differs(m.rank, m.rankPgm.cells)) body.rank_binary = toBase64(await deflate(buildPgm(m.rankPgm, m.rank)))
            if (m.real && m.realPgm && differs(m.real, m.realPgm.cells)) body.real_binary = toBase64(await deflate(buildPgm(m.realPgm, m.real)))
            if (baseMoved) body.base = base!
            newId = (await Http.postMapEdit(robot.serial, floorplan.id, body)).data.id
            setSavedId(newId)
            if (sendToRobot) {
                setStatus(t('mapEditor.sending'))
                await Http.promoteFloorplan(robot.serial, newId)
            }
            // the map tab opens the map the robot uses, so load the new list first
            await refreshMaps().catch(() => undefined)
            navigate('/map')
        } catch (e) {
            setStatus(newId ? t('mapEditor.sendFailed', { error: errorText(e) }) : t('mapEditor.saveFailed', { error: errorText(e) }))
            if (newId) refreshMaps()
        } finally {
            setSaving(false)
        }
    }

    // ─────────────────────────────

    const tools: { id: Tool, icon: React.ReactNode, label: string }[] = [
        { id: 'pan', icon: <PiHandGrabbing size={22} />, label: t('mapEditor.pan') },
        { id: 'brush', icon: <PiPaintBrush size={22} />, label: t('mapEditor.brush') },
        { id: 'erase', icon: <PiEraser size={22} />, label: t('mapEditor.erase') },
        { id: 'line', icon: <PiLineSegment size={22} />, label: t('mapEditor.line') },
        { id: 'rect', icon: <PiRectangle size={22} />, label: t('mapEditor.rect') },
        { id: 'base', icon: <PiChargingStation size={22} />, label: t('mapEditor.base') },
    ]
    const res = floorplan?.resolution ?? 40
    const painting = tool === 'brush' || tool === 'line' || tool === 'rect'

    return (
        <div className={styles.container}>
            <canvas
                ref={canvasRef}
                className={`${styles.canvas} ${tool === 'pan' ? styles.panCursor : ''}`}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerCancel={onPointerUp}
                onContextMenu={e => e.preventDefault()}
            />

            {!loaded && (
                <div className={styles.message}>
                    <span>{loadError ? t('mapEditor.loadFailed', { error: loadError }) : t('mapEditor.loading')}</span>
                    {loadError && <Button text={t('mapEditor.backToMaps')} style='secondary' onClick={() => navigate('/map')} />}
                </div>
            )}

            {loaded && (
                <div className={styles.toolbar}>
                    {tools.map(x => (
                        <button key={x.id} title={x.label} aria-label={x.label} data-tool={x.id}
                            className={`${styles.toolButton} ${tool === x.id ? styles.active : ''}`}
                            onClick={() => setTool(x.id)}>
                            {x.icon}
                        </button>
                    ))}
                    <span className={styles.separator} />
                    <button title={t('mapEditor.undo')} aria-label={t('mapEditor.undo')} data-tool="undo"
                        className={styles.toolButton} disabled={!history.undo || saving} onClick={undo}>
                        <FaUndo size={16} />
                    </button>
                    <button title={t('mapEditor.redo')} aria-label={t('mapEditor.redo')} data-tool="redo"
                        className={styles.toolButton} disabled={!history.redo || saving} onClick={redo}>
                        <FaRedo size={16} />
                    </button>
                </div>
            )}

            <Drawer
                open={drawerOpen}
                handle={true}
                onOpenChange={setDrawerOpen}
                openHeightPercent={DRAWER_OPEN_PERCENT}
                showBackButton={true}
                onBackButtonClick={() => navigate('/map')}
                title={t('mapEditor.title', { name: floorplan?.name ?? '' })}
            >
                {loaded && floorplan && (
                    <div className={styles.form}>
                        <div className={styles.summary}>
                            <span className={styles.toolName}>{tools.find(x => x.id === tool)?.label}</span>
                            <span className={styles.changes}>
                                {dirty
                                    ? [changedCount ? t('mapEditor.changed', { count: changedCount }) : '', baseMoved ? t('mapEditor.baseMoved') : ''].filter(Boolean).join(', ')
                                    : t('mapEditor.noChanges')}
                            </span>
                        </div>

                        {painting && (
                                <Input<PaintKind> type="select" label={t('mapEditor.paint')} value={paint} onChange={setPaint}
                                    extraInfo={t(`mapEditor.${paint}Hint`)}
                                    options={[
                                        { value: 'wall', label: t('mapEditor.wall') },
                                        { value: 'obstacle', label: t('mapEditor.obstacle') },
                                        { value: 'free', label: t('mapEditor.free') },
                                        { value: 'unknown', label: t('mapEditor.unknown') },
                                    ]} />
                        )}

                        {tool === 'erase' && <span className={styles.hint}>{t('mapEditor.eraseHint')}</span>}

                        {(tool === 'brush' || tool === 'erase' || tool === 'line') && (
                            <Input type="custom" label={t('mapEditor.brushSize')}>
                                <div className={styles.range}>
                                    <input type="range" min={1} max={MAX_BRUSH} step={1} value={brush} data-control="brush-size"
                                        onChange={e => setBrush(Number(e.target.value))} />
                                    <span>{Math.round(brush * res / 10)} cm</span>
                                </div>
                            </Input>
                        )}

                        {tool === 'base' && (
                            <Input type="custom" label={t('mapEditor.baseDirection')} extraInfo={t('mapEditor.baseHint')}>
                                <div className={styles.range}>
                                    <input type="range" min={0} max={359} step={1} disabled={!base}
                                        value={Math.round(base?.[2] ?? 0)} onChange={e => setBaseDir(Number(e.target.value))} />
                                    <span>{Math.round(base?.[2] ?? 0)}°</span>
                                </div>
                            </Input>
                        )}

                        {tool === 'pan' && <span className={styles.hint}>{t('mapEditor.panHint')}</span>}

                        {loaded && !mapRef.current?.real && <span className={styles.hint}>{t('mapEditor.noTrackMap')}</span>}

                        <Input type="switch" label={t('mapEditor.showBoundaries')} value={showBoundaries} onChange={setShowBoundaries} />

                        <Input type="switch" label={t('mapEditor.showChanges')} value={showChanges} onChange={setShowChanges}
                            extraInfo={t('mapEditor.showChangesHint')} />

                        <hr className={styles.rule} />

                        <Input type="text" label={t('mapEditor.newName')} value={name} onChange={setName} />
                        <Input type="switch" label={t('mapEditor.sendToRobot')} value={sendToRobot} onChange={setSendToRobot}
                            extraInfo={t('mapEditor.saveHint')} />

                        {status && <span className={styles.status}>{status}</span>}

                        <div className={styles.actions}>
                            <Button text={t('common.cancel')} style='fail' disabled={saving} onClick={() => navigate('/map')} />
                            {savedId
                                ? <Button text={t('mapEditor.backToMaps')} style='success' disabled={saving} onClick={() => navigate('/map')} />
                                : <Button text={t('common.save')} style='success' disabled={!dirty || saving} onClick={save} />}
                        </div>
                    </div>
                )}
            </Drawer>
        </div>
    )
}

function errorText(e: unknown): string {
    const err = e as { response?: { data?: { error?: string } }, message?: string }
    return err?.response?.data?.error ?? err?.message ?? String(e)
}
