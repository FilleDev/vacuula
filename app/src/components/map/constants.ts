// Canvas colours, resolved from the --map-* tokens in src/theme/theme.css so the
// map follows the active theme. Values are cached per theme/accent because the
// floor loop reads them once per cell.
const MAP_TOKENS = {
    BACKGROUND: '--map-bg',
    EMPTY: '--map-empty',
    UNKNOWN: '--map-unknown',
    WALL: '--map-wall',
    GRID: '--map-grid',
    POLYGON_FILL: '--map-polygon-fill',
    LINE_COLOR: '--map-line',
    CROSSHAIR: '--map-crosshair',
    IN_PROGRESS: '--map-in-progress',
    // Run overlay (cleaned-area) tone, per theme: hsl saturation %, lightness %
    // and globalAlpha. Read as plain numbers by colorForPathValue / drawMap.
    RUN_SAT: '--map-run-sat',
    RUN_LIGHT: '--map-run-light',
    RUN_OPACITY: '--map-run-opacity',
} as const

type MapColorKey = keyof typeof MAP_TOKENS

let cachedKey = ''
let cachedColors: Record<MapColorKey, string> | null = null

function resolveColors(): Record<MapColorKey, string> {
    const html = document.documentElement
    const key = `${html.getAttribute('data-theme')}|${html.getAttribute('data-accent')}`
    if (cachedColors && key === cachedKey) return cachedColors
    const style = getComputedStyle(html)
    const resolved = {} as Record<MapColorKey, string>
    for (const name of Object.keys(MAP_TOKENS) as MapColorKey[]) {
        resolved[name] = style.getPropertyValue(MAP_TOKENS[name]).trim()
    }
    cachedKey = key
    cachedColors = resolved
    return resolved
}

/** Resolve any --map-* token to a colour usable by the canvas (call once per frame, not per cell). */
export function readMapToken(token: string): string {
    return getComputedStyle(document.documentElement).getPropertyValue(token).trim()
}

export const COLORS: Readonly<Record<MapColorKey, string>> = new Proxy({} as Record<MapColorKey, string>, {
    get: (_target, prop) =>
        typeof prop === 'string' ? resolveColors()[prop as MapColorKey] : undefined,
})

// Drawing constants
export const DRAWING = {
    GRID_LINE_WIDTH: 1,
    POLYGON_LINE_WIDTH_SCALE: 0.15,
    POLYLINE_LINE_WIDTH_SCALE: 0.15,
    IN_PROGRESS_LINE_WIDTH_SCALE: 0.15,
    POINT_RADIUS: 5,
    CROSSHAIR_SIZE: 20,
    CROSSHAIR_CENTER_RADIUS: 4,
    CELL_OVERLAP_OFF: 0.8,
    MIN_LINE_WIDTH: 2,
    CLOSE_THRESHOLD: 0.02, // Normalized distance threshold for polygon closing
    MIN_ZOOM: 1,
    MAX_ZOOM: 60,
    ZOOM_FACTOR: 1.1,
    PINCH_ZOOM_POWER: 0.5,
    MIN_MOVEMENT: 5, // Pixels before considering it a drag vs click
    RUN_OVERLAY_OPACITY: 0.55, // fallback only; the live value is --map-run-opacity (theme.css)
    ZONE_FILL_ALPHA: 0.22, // zone interior: outline colour at this alpha so the floor stays visible
    MIN_PINCH_DISTANCE: 10,
} as const

// How a Gen4 robot sees a No-Go line, so the map can show it at its true size.
// Map cells are the robot's own cells (the server does not downsample).
export const NOGO = {
    // The server paints every line this many cells wide into the No-Go map it
    // sends the robot: LINE_WIDTH_PX in server/src/vacuula_server/gen4/app.py.
    // Keep the two the same.
    LINE_WIDTH_CELLS: 9,
    // The robot's path planner then keeps away from No-Go cells: it adds a
    // steep extra cost out to 8 cells (32 cm) around each one (class 26 of
    // its cost table, the strongest it has; the robot's code, not a setting).
    KEEP_AWAY_CELLS: 8,
    BAND_ALPHA: 0.45,      // the painted band, in the line's colour
    KEEP_AWAY_ALPHA: 0.13, // the keep-away margin around it, same colour, fainter
} as const
