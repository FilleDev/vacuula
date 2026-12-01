// The robot's map files: a binary PGM (P5) compressed with zlib, with a
// "# Neato metadata" comment. The cells start right after the single
// whitespace byte behind the maximum value, rows from the highest y down.
// The editor only changes cells; the header is written back byte for byte
// (the server refuses an edit whose header differs from the original's).

export interface Pgm {
    header: Uint8Array
    cells: Uint8Array
    width: number
    height: number
}

// Same split as the server (gen4/map_edit.py) and the robot's reader.
const HEADER = /^P5[^\n]*\n(?:#[^\n]*\n|\n)*\s*(\d+)\s+(\d+)[^\n]*\n(?:#[^\n]*\n|\n)*\s*(\d+)[ \r\n\t]/

export function parsePgm(raw: Uint8Array): Pgm {
    // latin1 keeps one character per byte, so match offsets are byte offsets
    const head = new TextDecoder('latin1').decode(raw.subarray(0, Math.min(raw.length, 1024)))
    const m = HEADER.exec(head)
    if (!m) throw new Error('not a binary PGM')
    const width = Number(m[1]), height = Number(m[2]), maxval = Number(m[3])
    if (maxval !== 255) throw new Error(`unsupported maximum value ${maxval}`)
    const start = m[0].length
    if (raw.length - start !== width * height) throw new Error('the map has the wrong number of cells')
    return { header: raw.slice(0, start), cells: raw.slice(start), width, height }
}

export function buildPgm(pgm: Pgm, cells: Uint8Array): Uint8Array {
    const out = new Uint8Array(pgm.header.length + cells.length)
    out.set(pgm.header, 0)
    out.set(cells, pgm.header.length)
    return out
}

// 'deflate' is zlib (RFC 1950), the format of the robot's .pgm.nz files.
async function pipe(data: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
    const body = new Blob([data as BlobPart]).stream().pipeThrough(stream)
    return new Uint8Array(await new Response(body).arrayBuffer())
}
export const inflate = (data: Uint8Array) => pipe(data, new DecompressionStream('deflate'))
export const deflate = (data: Uint8Array) => pipe(data, new CompressionStream('deflate'))

export function toBase64(data: Uint8Array): string {
    let s = ''
    for (let i = 0; i < data.length; i += 0x8000) {
        s += String.fromCharCode(...data.subarray(i, i + 0x8000))
    }
    return btoa(s)
}

// Rank values, as the server's map view classifies them (gen4/map_utils.py):
// below 60 free, above 220 wall, the rest unknown.
export const CELL = { UNKNOWN: 0, FREE: 1, WALL: 2 } as const
export const classify = (v: number) => v < 60 ? CELL.FREE : v > 220 ? CELL.WALL : CELL.UNKNOWN
// Drawn as walls by the map view; the editor colours them apart from 0xff.
export const isObstacle = (v: number) => v > 220 && v < 0xff

// What the editor paints, as the same pair of values in both maps.
// rank, the map the robot localizes on (robot/src/rank_map.h): 0x00..0x3f
// free, 0x40..0x80 unknown, above that more and more sure of an obstacle,
// 0xdc and above an obstacle, 0xff a wall seen from close. Obstacle is 0xe0:
// an obstacle for the robot, and above the 220 the map view needs to show it.
// real, the robot's track map for planning: in a floor plan read out of a
// robot (2000 x 2000 cells) free floor is 3, walls and obstacles are 4 (the
// robot keeps no separate wall value there) and unknown is 0.
export type PaintKind = 'wall' | 'obstacle' | 'free' | 'unknown'
export const PAINT: Record<PaintKind, { rank: number, real: number }> = {
    wall: { rank: 0xff, real: 4 },
    obstacle: { rank: 0xe0, real: 4 },
    free: { rank: 0x00, real: 3 },
    unknown: { rank: 0x80, real: 0 },
}
