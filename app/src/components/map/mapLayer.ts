// The floor map (and a run over it) as the map tab, the runs tab and the map
// editor draw it: one dot per cell of the robot's map.
//
// Drawing every dot again on every frame of a drag or a zoom took 30-40 ms
// for a home zoomed out (most of a frame budget), which is what made the map
// feel laggy. So the dots are drawn once into a picture of the area that has
// anything in it, at the current zoom, and each frame only copies that
// picture to where the map is now:
//   - dragging at one zoom copies the picture, nothing is redrawn;
//   - while zooming, the last picture is scaled (slightly soft for a moment)
//     and a sharp one is made at the new zoom once the zoom stops changing;
//   - when the picture would be too big (zoomed far in), the few dots on
//     screen are drawn directly, which is cheap there.
// The map editor marks the cells it changes (markDirty) and only that patch
// of the picture is redrawn.
//
// Unknown cells: the robot's map is "unknown" everywhere it has not been, so
// unknown cells are drawn only where they are inside the mapped area: between
// mapped cells both along their row and along their column, or next to a
// floor cell. That is where an erased wall or an erased patch of floor ends
// up, and where the robot was unsure; the empty space around the home stays
// empty. The editor also shows every cell it made unknown (shownUnknown).
import { COLORS, readMapToken } from './constants'
import { getShape, type CellShape } from './drawingFunctions'

export interface MapLayerOptions {
    shape?: CellShape
    runCells?: ArrayLike<number> | null
    getRunColor?: (value: number) => string
    ignoreRunValues?: Set<number>
    runOpacity?: number
    backgroundToken?: string
    /** Cells to show as unknown wherever they are, when they are unknown (the editor's changed cells). */
    shownUnknown?: Set<number>
}

const CELL_UNKNOWN = 0, CELL_FREE = 1
const MAX_PICTURE_SIDE = 4096          // px
const MAX_PICTURE_AREA = 8_000_000     // px (32 MB); phones refuse much larger canvases
const SHARPEN_AFTER_MS = 120           // idle time after a zoom before the sharp picture is made

interface Extent {
    // the box of all mapped cells (and run cells), inclusive; x0 > x1 when empty
    x0: number, y0: number, x1: number, y1: number
    rowMin: Int32Array, rowMax: Int32Array, colMin: Int32Array, colMax: Int32Array
}

interface Picture {
    canvas: HTMLCanvasElement
    zoom: number
    x0: number, y0: number, x1: number, y1: number   // cells it covers
}

export class MapLayer {
    private cells: ArrayLike<number> | null = null
    private width = 0
    private height = 0
    private runCells: ArrayLike<number> | null = null
    private ext: Extent | null = null
    private picture: Picture | null = null
    private styleKey = ''
    private dirty: number[] = []
    private sharpenTimer = 0
    private wantedZoom = 0
    private lastOpts: MapLayerOptions = {}

    /** Called when a sharp picture is ready after a zoom: the owner should draw again. */
    constructor(public onReady: () => void = () => {}) {}

    /** The map to draw. The same arrays again change nothing; new ones start over. */
    setCells(cells: ArrayLike<number> | null, width: number, height: number, runCells?: ArrayLike<number> | null) {
        const run = runCells ?? null
        if (cells === this.cells && width === this.width && height === this.height && run === this.runCells) return
        this.cells = cells
        this.width = width
        this.height = height
        this.runCells = run
        this.invalidate()
    }

    /** Everything changed: measure the map again and redraw the picture. */
    invalidate() {
        this.ext = null
        this.picture = null
        this.dirty = []
    }

    /** Cell i changed (the map editor): only its patch of the picture is redrawn. */
    markDirty(i: number) {
        const ext = this.ext
        if (!ext || !this.cells) return
        const x = i % this.width, y = (i / this.width) | 0
        if (this.cells[i] !== CELL_UNKNOWN) {
            // a mapped cell outside the measured area changes which unknown
            // cells count as inside, along its row and column: measure again
            if (x < ext.rowMin[y] || x > ext.rowMax[y] || y < ext.colMin[x] || y > ext.colMax[x]) {
                this.invalidate()
                return
            }
        }
        // (an erased cell keeps the area as it was, so it shows as unknown)
        this.dirty.push(i)
    }

    dispose() {
        clearTimeout(this.sharpenTimer)
    }

    draw(ctx: CanvasRenderingContext2D, canvas: HTMLCanvasElement, zoom: number, offset: { x: number, y: number }, opts: MapLayerOptions = {}) {
        this.lastOpts = opts
        ctx.setTransform(1, 0, 0, 1, 0, 0)
        ctx.clearRect(0, 0, canvas.width, canvas.height)
        // the map is drawn like an image: always on its own background
        ctx.fillStyle = opts.backgroundToken ? readMapToken(opts.backgroundToken) : COLORS.BACKGROUND
        ctx.fillRect(0, 0, canvas.width, canvas.height)
        if (!this.cells) return

        const key = this.makeStyleKey(opts)
        if (key !== this.styleKey) {
            this.styleKey = key
            this.picture = null
        }
        const ext = this.extent()
        if (ext.x0 > ext.x1) return

        const pic = this.picture
        if (pic && this.dirty.length) this.repaintDirty(pic)
        this.dirty = []

        if (pic && pic.zoom === zoom) {
            // whole pixels: a copy at a fraction of a pixel would blur every dot
            ctx.drawImage(pic.canvas, Math.round(offset.x + pic.x0 * zoom), Math.round(offset.y + pic.y0 * zoom))
            return
        }
        if (!this.fits(zoom)) {
            // zoomed far in: few cells on screen, draw them directly
            const x0 = Math.max(ext.x0 - 1, Math.floor(-offset.x / zoom) - 1)
            const y0 = Math.max(ext.y0 - 1, Math.floor(-offset.y / zoom) - 1)
            const x1 = Math.min(ext.x1 + 1, Math.ceil((canvas.width - offset.x) / zoom))
            const y1 = Math.min(ext.y1 + 1, Math.ceil((canvas.height - offset.y) / zoom))
            this.paint(ctx, x0, y0, x1, y1, zoom, offset.x, offset.y, opts)
            ctx.setTransform(1, 0, 0, 1, 0, 0)
            return
        }
        if (pic) {
            // zooming: stretch the last picture now, make a sharp one when the zoom settles
            const s = zoom / pic.zoom
            ctx.imageSmoothingEnabled = true
            ctx.drawImage(pic.canvas, offset.x + pic.x0 * zoom, offset.y + pic.y0 * zoom, pic.canvas.width * s, pic.canvas.height * s)
            this.wantedZoom = zoom
            clearTimeout(this.sharpenTimer)
            this.sharpenTimer = window.setTimeout(() => {
                this.picture = this.makePicture(this.wantedZoom, this.lastOpts)
                this.onReady()
            }, SHARPEN_AFTER_MS)
            return
        }
        this.picture = this.makePicture(zoom, opts)
        const p = this.picture
        ctx.drawImage(p.canvas, Math.round(offset.x + p.x0 * zoom), Math.round(offset.y + p.y0 * zoom))
    }

    // ── internals ──────────────────────────────────────────────

    private makeStyleKey(opts: MapLayerOptions) {
        return [opts.shape ?? 'circle', COLORS.WALL, COLORS.EMPTY, COLORS.UNKNOWN, COLORS.RUN_SAT, COLORS.RUN_LIGHT,
            opts.runOpacity ?? COLORS.RUN_OPACITY, opts.ignoreRunValues ? [...opts.ignoreRunValues].join(',') : ''].join('|')
    }

    private fits(zoom: number) {
        const ext = this.extent()
        const w = (ext.x1 - ext.x0 + 3) * zoom, h = (ext.y1 - ext.y0 + 3) * zoom
        return w <= MAX_PICTURE_SIDE && h <= MAX_PICTURE_SIDE && w * h <= MAX_PICTURE_AREA
    }

    private extent(): Extent {
        if (this.ext) return this.ext
        const { width: w, height: h } = this
        const cells = this.cells!, run = this.runCells
        const rowMin = new Int32Array(h).fill(w), rowMax = new Int32Array(h).fill(-1)
        const colMin = new Int32Array(w).fill(h), colMax = new Int32Array(w).fill(-1)
        let x0 = w, y0 = h, x1 = -1, y1 = -1
        for (let y = 0; y < h; y++) {
            const row = y * w
            for (let x = 0; x < w; x++) {
                const mapped = cells[row + x] !== CELL_UNKNOWN
                if (!mapped && !(run && run[row + x] !== 0)) continue
                if (x < x0) x0 = x
                if (x > x1) x1 = x
                if (y < y0) y0 = y
                if (y > y1) y1 = y
                if (!mapped) continue
                if (x < rowMin[y]) rowMin[y] = x
                if (x > rowMax[y]) rowMax[y] = x
                if (y < colMin[x]) colMin[x] = y
                if (y > colMax[x]) colMax[x] = y
            }
        }
        this.ext = { x0, y0, x1, y1, rowMin, rowMax, colMin, colMax }
        return this.ext
    }

    /** An unknown cell inside the mapped area (see the header). */
    private showUnknown(x: number, y: number) {
        const e = this.ext!
        if (x > e.rowMin[y] && x < e.rowMax[y] && y > e.colMin[x] && y < e.colMax[x]) return true
        const cells = this.cells!, w = this.width, h = this.height
        for (let dy = -1; dy <= 1; dy++) {
            const yy = y + dy
            if (yy < 0 || yy >= h) continue
            for (let dx = -1; dx <= 1; dx++) {
                const xx = x + dx
                if (xx >= 0 && xx < w && cells[yy * w + xx] === CELL_FREE) return true
            }
        }
        return false
    }

    private makePicture(zoom: number, opts: MapLayerOptions): Picture {
        const e = this.extent()
        // one cell of margin: unknown cells next to the outermost floor
        const x0 = Math.max(0, e.x0 - 1), y0 = Math.max(0, e.y0 - 1)
        const x1 = Math.min(this.width - 1, e.x1 + 1), y1 = Math.min(this.height - 1, e.y1 + 1)
        const canvas = document.createElement('canvas')
        canvas.width = Math.ceil((x1 - x0 + 1) * zoom)
        canvas.height = Math.ceil((y1 - y0 + 1) * zoom)
        const ctx = canvas.getContext('2d')!
        this.paint(ctx, x0, y0, x1, y1, zoom, -x0 * zoom, -y0 * zoom, opts)
        return { canvas, zoom, x0, y0, x1, y1 }
    }

    private repaintDirty(pic: Picture) {
        // one box around everything that changed since the last frame, plus the
        // cells around it whose dots can reach into it (the square and heart
        // shapes are wider than a cell)
        let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity
        for (const i of this.dirty) {
            const x = i % this.width, y = (i / this.width) | 0
            if (x < bx0) bx0 = x
            if (x > bx1) bx1 = x
            if (y < by0) by0 = y
            if (y > by1) by1 = y
        }
        // the unknown cells around a change can change too (next to floor)
        bx0 = Math.max(pic.x0, bx0 - 1); by0 = Math.max(pic.y0, by0 - 1)
        bx1 = Math.min(pic.x1, bx1 + 1); by1 = Math.min(pic.y1, by1 + 1)
        if (bx0 > bx1 || by0 > by1) return
        const z = pic.zoom
        const ctx = pic.canvas.getContext('2d')!
        ctx.save()
        ctx.beginPath()
        ctx.rect((bx0 - pic.x0) * z, (by0 - pic.y0) * z, (bx1 - bx0 + 1) * z, (by1 - by0 + 1) * z)
        ctx.clip()
        ctx.clearRect((bx0 - pic.x0) * z, (by0 - pic.y0) * z, (bx1 - bx0 + 1) * z, (by1 - by0 + 1) * z)
        this.paint(ctx, Math.max(pic.x0, bx0 - 2), Math.max(pic.y0, by0 - 2), Math.min(pic.x1, bx1 + 2), Math.min(pic.y1, by1 + 2),
            z, -pic.x0 * z, -pic.y0 * z, this.lastOpts)
        ctx.restore()
    }

    /** The dots of cells x0..x1, y0..y1 (inclusive), cell (x, y) at (ox + x * zoom, oy + y * zoom). */
    private paint(ctx: CanvasRenderingContext2D, x0: number, y0: number, x1: number, y1: number, zoom: number,
                  ox: number, oy: number, opts: MapLayerOptions) {
        const cells = this.cells!, run = this.runCells, w = this.width
        x0 = Math.max(0, x0); y0 = Math.max(0, y0)
        x1 = Math.min(w - 1, x1); y1 = Math.min(this.height - 1, y1)
        const shape = opts.shape ?? 'circle'
        const floor = getShape(shape, Math.max(1, zoom * 0.45))
        const wall = getShape(shape, Math.max(1.5, zoom * 0.75))
        const unknown = getShape(shape, Math.max(1.5, zoom * 0.35)) // 1.5 px: still visible zoomed far out
        const runShape = getShape(shape, Math.max(1, zoom * 0.5))
        const half = zoom / 2
        const at = (x: number, y: number) => ctx.setTransform(1, 0, 0, 1, ox + x * zoom + half, oy + y * zoom + half)

        // one colour at a time: floor, unknown, walls
        ctx.fillStyle = COLORS.EMPTY
        for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
            if (cells[y * w + x] === CELL_FREE) { at(x, y); ctx.fill(floor) }
        }
        ctx.fillStyle = COLORS.UNKNOWN || COLORS.EMPTY
        const shown = opts.shownUnknown
        for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
            const i = y * w + x
            if (cells[i] === CELL_UNKNOWN && (shown?.has(i) || this.showUnknown(x, y))) { at(x, y); ctx.fill(unknown) }
        }
        ctx.fillStyle = COLORS.WALL
        for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
            const v = cells[y * w + x]
            if (v !== CELL_UNKNOWN && v !== CELL_FREE) { at(x, y); ctx.fill(wall) }
        }
        // the run, blended on top at reduced opacity
        if (run && run.length === cells.length) {
            const color = opts.getRunColor
            const ignore = opts.ignoreRunValues
            ctx.globalAlpha = opts.runOpacity ?? (parseFloat(COLORS.RUN_OPACITY) || 0.55)
            let last = ''
            for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
                const v = run[y * w + x]
                if (v === 0 || ignore?.has(v) || !color) continue
                const c = color(v)
                if (c !== last) { ctx.fillStyle = c; last = c }
                at(x, y); ctx.fill(runShape)
            }
            ctx.globalAlpha = 1
        }
        ctx.setTransform(1, 0, 0, 1, 0, 0)
    }
}
