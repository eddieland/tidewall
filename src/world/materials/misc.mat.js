// Everything that is neither concrete, plain steel, glass nor a lamp: grating, hazard, rubber (+ rubber-local),
// wood (crate planks with a stencil) and wood-plain, and sign (+ sign-lit, the same material).
//
// SIGNS, for the world builder
//   import { signCell } from './materials/misc.mat.js'      (also reachable as ctx.api.materials.signCell)
//   const cell = signCell(ctx, text, style)                 -> { uv: [u0, v0, u1, v1], aspect, style, index }
//   Build a quad `0.6 * scale` m tall and `aspect` times as wide, map its uv 0..1 into cell.uv (v up), and draw
//   it with materials.get('sign'). Every sign in the level can share one merged mesh: the material tells the
//   styles apart by where the cell sits in the atlas.
//
//   style 'stencil'  paint sprayed straight on the wall: letters only, alpha tested, pulled back onto the wall
//         'plate'    enamel plate. The text picks the artwork: DEPTH / HEAD / LEVEL get the water-level panel,
//                    NO ENTRY the prohibition disc, KEEP CLEAR / DANGER / MAX / CAUTION the yellow warning plate
//         'arrow'    way-finding plate in station teal; a leading '<' or trailing '>' becomes a drawn arrow
//         'lit'      back-lit box (emissive), for exits and the lift
//         'staff'    a staff gauge (the depth marks hydrologists bolt to a wall). text is the meter it starts
//                    at: signCell(ctx, '0', 'staff') is the 0 to 1 m board. aspect is 0.25: make the quad 1 m
//                    tall (scale 1.667) and stack boards up a pillar.
//   Any text works. The atlas is drawn from ctx.layout's sign props at load and keeps spare cells, so a text
//   first asked for later is drawn on demand; when the spares run out the nearest blank plate comes back.
//
// GRATING is alpha tested, not solid: decks and stair treads are bar grating you see the water through. The
// holes are cut analytically with the bar depth taken into account, so they close up as the view flattens (true
// of real 30 mm bar grating, and it means the deck reads solid from along the catwalk and open from above or
// below). Past the distance where a bar is thinner than a pixel the pattern hands over to a screen-door dither
// with the same open fraction, which TRAA resolves and which cannot moire.
//
// Cost: grating 1 tap + ~60 ALU; hazard 6 taps (it is the painted-steel graph with a striped coat); rubber 3;
// wood 3; sign 1. All negligible beside the concrete that fills the frame.

import {
    cameraPosition,
    float,
    floor,
    fract,
    hash,
    instanceIndex,
    interleavedGradientNoise,
    mix,
    normalGeometry,
    normalLocal,
    normalWorldGeometry,
    positionGeometry,
    positionLocal,
    positionWorld,
    screenCoordinate,
    select,
    sin,
    smoothstep,
    step,
    texture,
    uv,
    vec2,
    vec3,
} from 'three/tsl'
import * as THREE from 'three/webgpu'

import {
    dataTile,
    fbm,
    hash2,
    makeSurface,
    mappingSpace,
    paintedSteel,
    tiles,
    triplanar,
    valueNoise,
} from './metal.mat.js'

// ---------------------------------------------------------------------------------------------------------------
// Grating

const BAR_PITCH_M = 0.034 // bearing bars run along X, one every 34 mm along Z
const BAR_WIDTH_M = 0.005
const BAR_DEPTH_M = 0.028
const ROD_PITCH_M = 0.1 // cross rods run along Z, one every 100 mm along X
const ROD_WIDTH_M = 0.007
const ROD_DEPTH_M = 0.008

function grating(ctx) {
    const p = positionWorld
    const view = cameraPosition.sub(p)
    const slope = view.xz.div(view.y.abs().max(0.02)) // tan of the view angle along x and z
    const flat = normalWorldGeometry.y.abs().greaterThan(0.5)

    // A bar hides its own top face plus the strip its side wall covers, which grows with the view slope.
    const shiftZ = slope.y.mul(BAR_DEPTH_M)
    const hiddenZ = shiftZ.abs().add(BAR_WIDTH_M)
    const cellZ = fract(p.z.sub(shiftZ.min(0)).div(BAR_PITCH_M)).mul(BAR_PITCH_M)
    const shiftX = slope.x.mul(ROD_DEPTH_M)
    const hiddenX = shiftX.abs().add(ROD_WIDTH_M)
    const cellX = fract(p.x.sub(shiftX.min(0)).div(ROD_PITCH_M)).mul(ROD_PITCH_M)
    const solid = cellZ.lessThan(hiddenZ).or(cellX.lessThan(hiddenX))

    const onTop = fract(p.z.div(BAR_PITCH_M))
        .mul(BAR_PITCH_M)
        .lessThan(BAR_WIDTH_M)
        .or(fract(p.x.div(ROD_PITCH_M)).mul(ROD_PITCH_M).lessThan(ROD_WIDTH_M))

    const openFraction = hiddenZ
        .div(BAR_PITCH_M)
        .oneMinus()
        .saturate()
        .mul(hiddenX.div(ROD_PITCH_M).oneMinus().saturate())
    // Bars per pixel: above about half, the true pattern would alias.
    const density = p.z.div(BAR_PITCH_M).fwidth().max(p.x.div(BAR_PITCH_M).fwidth())
    const far = smoothstep(0.28, 0.55, density)
    const dither = interleavedGradientNoise(screenCoordinate.xy)
    const cover = mix(select(solid, float(1), float(0)), step(openFraction, dither), far)

    const stain = texture(tiles(ctx).rust, p.xz.div(2.3)).toVar()
    const worn = mix(vec3(0.075, 0.08, 0.086), vec3(0.075, 0.043, 0.024), smoothstep(0.45, 0.9, stain.b).mul(0.6))
    const wall = vec3(0.016, 0.016, 0.018)
    const top = select(onTop, float(1), float(0))
    const color = mix(wall, worn, mix(top, float(0.4), far))

    return makeSurface(
        ctx,
        {
            name: 'grating',
            color: select(flat, color, worn.mul(0.6)),
            roughness: stain.r.mul(0.3).add(0.42),
            metalness: mix(float(0.85), float(0.3), stain.b),
            opacity: select(flat, cover, float(1)),
            wet: 0.7,
        },
        (material) => {
            material.alphaTest = 0.5
        },
    )
}

// ---------------------------------------------------------------------------------------------------------------
// Hazard paint: 45 degree chevrons, 0.3 m period, on the painted-steel wear graph.

function hazard(ctx) {
    const map = mappingSpace('world')
    const p = positionWorld
    const n = normalWorldGeometry.abs()
    const horizontal = select(n.x.greaterThan(n.z), p.z, p.x)
    const d = select(n.y.greaterThan(0.5), p.x.add(p.z), horizontal.add(p.y)).div(0.3)
    const tri = fract(d).sub(0.5).abs()
    // Analytic antialiasing: the edge is as wide as a pixel, and far stripes settle to their mean.
    const aa = d.fwidth().mul(0.75).clamp(0.002, 0.25)
    const stripe = smoothstep(float(0.25).sub(aa), float(0.25).add(aa), tri)
    const coat = mix(vec3(0.02, 0.02, 0.022), vec3(0.56, 0.34, 0.022), stripe)

    const worn = paintedSteel(ctx, map, coat)
    return makeSurface(ctx, {
        name: 'hazard',
        // Sun-and-boot faded: grime pulls the yellow toward ochre.
        color: mix(worn.color, worn.color.mul(vec3(0.72, 0.66, 0.6)), worn.grime),
        roughness: worn.roughness.add(0.12).min(1),
        metalness: worn.metalness,
        height: worn.height,
        bumpScale: 0.002,
        wet: 0.8,
    })
}

// ---------------------------------------------------------------------------------------------------------------
// Rubber: cable sheath, hose, tarp. Almost black, dusty in the low spots.

function rubber(ctx, name, space) {
    const t = triplanar(tiles(ctx).paint, mappingSpace(space), 1 / 0.8, 0.53).toVar()
    const dust = smoothstep(0.35, 0.85, t.b)
    return makeSurface(ctx, {
        name,
        color: mix(vec3(0.014, 0.014, 0.015), vec3(0.075, 0.07, 0.062), dust.mul(0.6)),
        roughness: mix(float(0.62), float(0.92), dust),
        metalness: 0,
        height: t.a,
        bumpScale: 0.0006,
        wet: 0.9,
        space,
    })
}

// ---------------------------------------------------------------------------------------------------------------
// Wood

function valueNoise2(x, y, periodX, periodY, seed) {
    const ix = Math.floor(x)
    const iy = Math.floor(y)
    const fx = x - ix
    const fy = y - iy
    const sx = fx * fx * (3 - 2 * fx)
    const sy = fy * fy * (3 - 2 * fy)
    const x0 = ((ix % periodX) + periodX) % periodX
    const x1 = (x0 + 1) % periodX
    const y0 = ((iy % periodY) + periodY) % periodY
    const y1 = (y0 + 1) % periodY
    const a = hash2(x0, y0, seed)
    const b = hash2(x1, y0, seed)
    const c = hash2(x0, y1, seed)
    const d = hash2(x1, y1, seed)
    return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy
}

const woodCache = new WeakMap()
/** Sawn softwood, 256 px: u runs 1.2 m along the board, v 0.3 m across. R tone, G grain line, B stain, A h. */
function woodTile(ctx) {
    let tile = woodCache.get(ctx)
    if (tile) return tile
    const size = 256
    const bytes = new Uint8Array(size * size * 4)
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            const u = (x + 0.5) / size
            const v = (y + 0.5) / size
            // Growth rings cut lengthwise: bands across v, wandering slowly along u, with the odd knot swirl.
            const wander = valueNoise2(u * 3, v * 4, 3, 4, 301) * 0.9 + valueNoise2(u * 9, v * 8, 9, 8, 303) * 0.25
            const knot = Math.hypot((u - 0.31) * 4, (v - 0.62) * 1.0)
            const swirl = Math.exp(-knot * knot * 70)
            const rings = 0.5 + 0.5 * Math.sin((v * 2 + wander * 0.22 + swirl * 0.1) * Math.PI * 2 * 7)
            const fiber = valueNoise2(u * 6, v * 128, 6, 128, 307)
            const tone = valueNoise2(u * 2, v * 3, 2, 3, 311)
            const stain = fbm(u, v, 4, 3, 313)
            const check = fiber > 0.86 ? (fiber - 0.86) / 0.14 : 0 // drying cracks along the grain
            const o = (y * size + x) * 4
            bytes[o] = Math.min(255, (tone * 0.5 + rings * 0.3 + fiber * 0.2) * 255)
            bytes[o + 1] = Math.min(255, (rings * 0.7 + fiber * 0.3) * 255)
            bytes[o + 2] = Math.min(255, (stain * 0.8 + swirl * 0.5) * 255)
            bytes[o + 3] = Math.max(
                0,
                Math.min(255, (0.55 + (rings - 0.5) * 0.3 + (fiber - 0.5) * 0.2 - check * 0.5) * 255),
            )
        }
    }
    tile = dataTile(ctx, 'tile-wood', size, bytes)
    woodCache.set(ctx, tile)
    return tile
}

const PLANK_M = 0.15
const CRATE_M = 0.9 // PROP_SIZE.crate; the stencil and the corner battens assume it

function wood(ctx, name, crate) {
    const tile = woodTile(ctx)
    const p = positionGeometry
    const nrm = normalGeometry
    const n = nrm.abs()
    const isX = n.x.greaterThan(n.y.max(n.z))
    const isY = n.y.greaterThanEqual(n.x.max(n.z))
    const along = select(isX, p.z, p.x)
    const across = select(isY, p.z, p.y)

    const row = across.div(PLANK_M)
    const plank = floor(row)
    const random = fract(
        sin(plank.mul(12.9898).add(select(isX, float(1.7), select(isY, float(4.1), float(7.3))))).mul(43758.5453),
    )
    const board = texture(tile, vec2(along.div(1.2).add(random.mul(7.31)), row.mul(0.5))).toVar()
    const edge = fract(row).sub(0.5).abs().oneMinus().sub(0.5).mul(PLANK_M) // meters to the nearest board edge
    const gap = smoothstep(0.004, 0.0012, edge)

    let grain = board
    let raised = float(0)
    let tone = random
    if (crate) {
        // Corner battens: 90 mm boards up each edge, grain turned to run with them, standing 18 mm proud.
        const batten = smoothstep(CRATE_M / 2 - 0.092, CRATE_M / 2 - 0.088, along.abs())
        const upright = texture(tile, vec2(across.div(1.2).add(0.37), along.div(0.3))).toVar()
        grain = mix(board, upright, batten)
        raised = batten
        tone = mix(random, float(0.35), batten)
    }

    const pale = vec3(0.25, 0.185, 0.115)
    const dark = vec3(0.07, 0.05, 0.033)
    let color = mix(dark, pale, grain.r.mul(0.75).add(tone.mul(0.35)).saturate())
    color = color.mul(grain.g.mul(0.3).add(0.78))
    // Damp has greyed and darkened it in patches.
    color = mix(color, vec3(0.05, 0.047, 0.04), smoothstep(0.45, 0.9, grain.b).mul(0.7))
    color = color.mul(gap.mul(raised.oneMinus()).mul(0.85).oneMinus())

    if (crate) {
        // Stencilled mark on the four sides, upright and unmirrored, one of two marks per crate.
        const seed = hash(instanceIndex.add(5)).toVarying('vCrateSeed')
        const a = signCell(ctx, 'TW-9', 'stencil').uv
        const b = signCell(ctx, 'SUMP 4', 'stencil').uv
        const pick = step(0.5, seed)
        const lo = mix(vec2(a[0], a[1]), vec2(b[0], b[1]), pick)
        const hi = mix(vec2(a[2], a[3]), vec2(b[2], b[3]), pick)
        const flip = select(isX, nrm.x.sign().negate(), nrm.z.sign())
        const face = vec2(along.mul(flip).div(CRATE_M).add(0.5), p.y.div(CRATE_M))
        const local = face.sub(vec2(0.2, 0.36)).div(vec2(0.6, 0.3))
        const inside = step(0, local.x).mul(step(local.x, 1)).mul(step(0, local.y)).mul(step(local.y, 1))
        const mark = texture(signAtlas(ctx).texture, mix(lo, hi, local.saturate())).a
        // Ink soaks into the soft grain and wears off the hard rings.
        const ink = mark
            .mul(inside)
            .mul(select(isY, float(0), float(1)))
            .mul(grain.g.mul(0.35).add(0.65))
        color = mix(color, vec3(0.01, 0.013, 0.016), ink.mul(0.94))
    }

    return makeSurface(ctx, {
        name,
        color,
        roughness: mix(float(0.72), float(0.9), grain.b),
        metalness: 0,
        height: grain.a.mul(0.06).add(raised).sub(gap.mul(0.25)),
        bumpScale: 0.018,
        wet: 0.85,
        space: 'local',
    })
}

// ---------------------------------------------------------------------------------------------------------------
// Sign atlas

const COLS = 6
const SPARE = 5 // empty cells kept in each band for texts asked for after load
const INK = '#15181a'
const ENAMEL_WHITE = '#d8d5c6'
const TEAL = '#12484b'
const WARN_YELLOW = '#d3a012'
const STOP_RED = '#a8231a'
const WATER_BLUE = '#1b4a66'
const FONT =
    '"DIN Condensed", "Roboto Condensed", "Arial Narrow", "Liberation Sans Narrow", "Helvetica Neue", Arial, sans-serif'
const BANDS = ['stencil', 'plate', 'lit'] // top to bottom in the atlas; arrow and staff live in the plate band
const bandOf = (style) => (style === 'stencil' ? 'stencil' : style === 'lit' ? 'lit' : 'plate')

const atlasCache = new WeakMap()

/** A 256 x 256 table of two noises (large grime, fine speckle) so per-pixel wear is a lookup, not an fbm. */
function wearTable() {
    const size = 256
    const table = new Float32Array(size * size * 2)
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            const u = (x + 0.5) / size
            const v = (y + 0.5) / size
            table[(y * size + x) * 2] = fbm(u, v, 4, 4, 401)
            table[(y * size + x) * 2 + 1] =
                valueNoise(u * 64, v * 64, 64, 409) * 0.6 + valueNoise(u * 128, v * 128, 128, 419) * 0.4
        }
    }
    return table
}

function fitText(g, text, maxWidth, maxHeight) {
    let px = Math.floor(maxHeight)
    g.font = `700 ${px}px ${FONT}`
    const width = g.measureText(text).width
    if (width > maxWidth) px = Math.max(8, Math.floor((px * maxWidth) / width))
    g.font = `700 ${px}px ${FONT}`
    return px
}

/** Text centered on (cx, cy). With `bridges`, cut the stencil ties through the closed letters. */
function drawText(g, text, cx, cy, maxWidth, maxHeight, color, bridges) {
    const px = fitText(g, text, maxWidth, maxHeight)
    g.textAlign = 'left'
    g.textBaseline = 'alphabetic'
    const m = g.measureText(text)
    const x = cx - m.width / 2
    const ascent = m.actualBoundingBoxAscent || px * 0.72
    const y = cy + ascent / 2
    g.fillStyle = color
    g.fillText(text, x, y)
    if (!bridges) return
    g.save()
    g.globalCompositeOperation = 'destination-out'
    const tie = Math.max(2, px * 0.05)
    for (let i = 0; i < text.length; i++) {
        if (!'ABDOPQR04689'.includes(text[i])) continue
        const left = g.measureText(text.slice(0, i)).width
        const w = g.measureText(text[i]).width
        g.fillRect(x + left + w / 2 - tie / 2, y - ascent - 2, tie, ascent + 4)
    }
    g.restore()
}

/** A plate label: one line when it is short, two balanced lines when one line would come out too small. */
function drawLabel(g, text, cx, cy, maxWidth, maxHeight, color) {
    const words = text.split(' ')
    if (text.length <= 13 || words.length < 2) {
        drawText(g, text, cx, cy, maxWidth, maxHeight, color, false)
        return
    }
    let best = 1
    for (let i = 1; i < words.length; i++) {
        const head = words.slice(0, i).join(' ').length
        if (Math.abs(head - text.length / 2) < Math.abs(words.slice(0, best).join(' ').length - text.length / 2))
            best = i
    }
    const line = maxHeight * 0.66
    drawText(g, words.slice(0, best).join(' '), cx, cy - line * 0.56, maxWidth, line, color, false)
    drawText(g, words.slice(best).join(' '), cx, cy + line * 0.56, maxWidth, line, color, false)
}

function roundRect(g, x, y, w, h, r) {
    g.beginPath()
    g.moveTo(x + r, y)
    g.arcTo(x + w, y, x + w, y + h, r)
    g.arcTo(x + w, y + h, x, y + h, r)
    g.arcTo(x, y + h, x, y, r)
    g.arcTo(x, y, x + w, y, r)
    g.closePath()
}

function arrowShape(g, cx, cy, size, dir) {
    g.beginPath()
    g.moveTo(cx + dir * size * 0.5, cy)
    g.lineTo(cx, cy - size * 0.5)
    g.lineTo(cx, cy - size * 0.2)
    g.lineTo(cx - dir * size * 0.5, cy - size * 0.2)
    g.lineTo(cx - dir * size * 0.5, cy + size * 0.2)
    g.lineTo(cx, cy + size * 0.2)
    g.lineTo(cx, cy + size * 0.5)
    g.closePath()
    g.fill()
}

function plateBase(g, x, y, w, h, fill, line) {
    const inset = Math.round(h * 0.03) + 2
    roundRect(g, x + inset, y + inset, w - inset * 2, h - inset * 2, h * 0.07)
    g.fillStyle = fill
    g.fill()
    g.lineWidth = Math.max(1.5, h * 0.016)
    g.strokeStyle = line
    roundRect(
        g,
        x + inset + h * 0.05,
        y + inset + h * 0.05,
        w - (inset + h * 0.05) * 2,
        h - (inset + h * 0.05) * 2,
        h * 0.04,
    )
    g.stroke()
    // Four fixings, each weeping a little rust down the enamel.
    for (const [bx, by] of [
        [0.035, 0.07],
        [0.965, 0.07],
        [0.035, 0.93],
        [0.965, 0.93],
    ]) {
        const px = x + inset + (w - inset * 2) * bx
        const py = y + inset + (h - inset * 2) * by
        const run = g.createLinearGradient(0, py, 0, py + h * 0.3)
        run.addColorStop(0, 'rgba(110, 52, 18, 0.55)')
        run.addColorStop(1, 'rgba(110, 52, 18, 0)')
        g.fillStyle = run
        g.fillRect(px - h * 0.012, py, h * 0.024, Math.min(h * 0.3, y + h - inset - py))
        g.fillStyle = '#3a2416'
        g.beginPath()
        g.arc(px, py, h * 0.022, 0, Math.PI * 2)
        g.fill()
        g.fillStyle = '#8c8c86'
        g.beginPath()
        g.arc(px - h * 0.004, py - h * 0.004, h * 0.011, 0, Math.PI * 2)
        g.fill()
    }
}

function drawPlate(g, text, x, y, w, h) {
    const upper = text.toUpperCase()
    const cy = y + h / 2
    if (/^(DEPTH|HEAD|LEVEL)\b/.test(upper)) {
        // Water-level plate: a blue panel with a staff and a wave, the reading beside it.
        plateBase(g, x, y, w, h, ENAMEL_WHITE, INK)
        const pw = h * 0.62
        const px = x + h * 0.14
        g.fillStyle = WATER_BLUE
        g.fillRect(px, y + h * 0.14, pw, h * 0.72)
        g.fillStyle = ENAMEL_WHITE
        for (let i = 0; i < 6; i++)
            g.fillRect(px + pw * 0.14, y + h * (0.2 + i * 0.105), pw * (i % 2 ? 0.16 : 0.3), h * 0.03)
        g.lineWidth = h * 0.035
        g.strokeStyle = ENAMEL_WHITE
        g.beginPath()
        for (let i = 0; i <= 12; i++) {
            const wx = px + pw * (0.52 + (i / 12) * 0.4)
            const wy = y + h * 0.56 + Math.sin(i * 1.05) * h * 0.035
            if (i === 0) g.moveTo(wx, wy)
            else g.lineTo(wx, wy)
        }
        g.stroke()
        drawLabel(g, text, x + (h * 0.84 + w) / 2 - h * 0.04, cy, w - h * 1.1, h * 0.5, INK)
        return
    }
    if (/NO ENTRY/.test(upper)) {
        plateBase(g, x, y, w, h, ENAMEL_WHITE, STOP_RED)
        const r = h * 0.26
        const cx = x + h * 0.46
        g.lineWidth = h * 0.075
        g.strokeStyle = STOP_RED
        g.beginPath()
        g.arc(cx, cy, r, 0, Math.PI * 2)
        g.moveTo(cx - r * 0.7, cy - r * 0.7)
        g.lineTo(cx + r * 0.7, cy + r * 0.7)
        g.stroke()
        // A wading figure behind the bar: head, body, the waterline.
        g.fillStyle = INK
        g.beginPath()
        g.arc(cx, cy - r * 0.42, r * 0.16, 0, Math.PI * 2)
        g.fill()
        g.fillRect(cx - r * 0.13, cy - r * 0.22, r * 0.26, r * 0.5)
        g.fillRect(cx - r * 0.55, cy + r * 0.3, r * 1.1, r * 0.1)
        drawLabel(g, text, x + (h * 0.86 + w) / 2 - h * 0.04, cy, w - h * 1.12, h * 0.5, INK)
        return
    }
    if (/KEEP CLEAR|DANGER|CAUTION|WARNING|\bMAX\b/.test(upper)) {
        plateBase(g, x, y, w, h, WARN_YELLOW, INK)
        const cx = x + h * 0.48
        const r = h * 0.3
        g.fillStyle = INK
        g.beginPath()
        g.moveTo(cx, cy - r)
        g.lineTo(cx + r * 1.1, cy + r * 0.85)
        g.lineTo(cx - r * 1.1, cy + r * 0.85)
        g.closePath()
        g.fill()
        g.fillStyle = WARN_YELLOW
        g.fillRect(cx - r * 0.09, cy - r * 0.45, r * 0.18, r * 0.75)
        g.beginPath()
        g.arc(cx, cy + r * 0.55, r * 0.11, 0, Math.PI * 2)
        g.fill()
        drawLabel(g, text, x + (h * 0.9 + w) / 2 - h * 0.04, cy, w - h * 1.16, h * 0.5, INK)
        return
    }
    // Room and equipment plates: a teal band carrying the station code over the name.
    plateBase(g, x, y, w, h, ENAMEL_WHITE, INK)
    g.fillStyle = TEAL
    g.fillRect(x + h * 0.13, y + h * 0.13, w - h * 0.26, h * 0.17)
    drawText(g, 'TIDEWALL 9', x + h * 0.13 + h * 0.5, y + h * 0.215, h * 0.9, h * 0.11, ENAMEL_WHITE, false)
    drawLabel(g, text, x + w / 2, y + h * 0.62, w - h * 0.5, h * 0.4, INK)
}

function drawArrow(g, text, x, y, w, h) {
    plateBase(g, x, y, w, h, TEAL, ENAMEL_WHITE)
    const left = /^\s*</.test(text)
    const right = />\s*$/.test(text)
    const label = text.replace(/^\s*<\s*|\s*>\s*$/g, '')
    const size = h * 0.44
    g.fillStyle = ENAMEL_WHITE
    if (left) arrowShape(g, x + h * 0.44, y + h / 2, size, -1)
    if (right) arrowShape(g, x + w - h * 0.44, y + h / 2, size, 1)
    const room = w - h * 0.3 - (left ? h * 0.6 : 0) - (right ? h * 0.6 : 0)
    const cx = x + w / 2 + ((left ? h * 0.6 : 0) - (right ? h * 0.6 : 0)) / 2
    drawText(g, label, cx, y + h / 2, room - h * 0.1, h * 0.4, ENAMEL_WHITE, false)
}

function drawLit(g, text, x, y, w, h) {
    // A steel box with an opal face: the frame stays dark, the face is what glows.
    g.fillStyle = '#060707'
    g.fillRect(x + 2, y + 2, w - 4, h - 4)
    const f = h * 0.09
    const face = g.createLinearGradient(0, y + f, 0, y + h - f)
    face.addColorStop(0, '#5fc7a6')
    face.addColorStop(0.5, '#8be6c6')
    face.addColorStop(1, '#55b998')
    g.fillStyle = face
    g.fillRect(x + f, y + f, w - f * 2, h - f * 2)
    const right = />\s*$/.test(text)
    const left = /^\s*</.test(text)
    const label = text.replace(/^\s*<\s*|\s*>\s*$/g, '')
    g.fillStyle = '#04140f'
    if (left) arrowShape(g, x + h * 0.5, y + h / 2, h * 0.4, -1)
    if (right) arrowShape(g, x + w - h * 0.5, y + h / 2, h * 0.4, 1)
    const room = w - h * 0.4 - (left ? h * 0.6 : 0) - (right ? h * 0.6 : 0)
    const cx = x + w / 2 + ((left ? h * 0.6 : 0) - (right ? h * 0.6 : 0)) / 2
    drawText(g, label, cx, y + h / 2, room, h * 0.44, '#04140f', false)
}

/** One meter of staff gauge in a strip a quarter as wide as it is tall: E-blocks every 10 cm, numerals. */
function drawStaff(g, text, x, y, w, h) {
    const base = Number.parseInt(text, 10) || 0
    g.fillStyle = ENAMEL_WHITE
    g.fillRect(x + 1, y + 1, w - 2, h - 2)
    const dm = (h - 2) / 10
    for (let i = 0; i < 10; i++) {
        const top = y + 1 + (9 - i) * dm
        const red = i % 2 === 1
        g.fillStyle = red ? STOP_RED : INK
        const side = red ? x + w * 0.52 : x + w * 0.08
        // The classic E: a spine and three teeth, alternating sides and colors each decimeter.
        g.fillRect(red ? side + w * 0.3 : side, top, w * 0.1, dm)
        for (let k = 0; k < 3; k++) g.fillRect(side, top + dm * (k * 0.4), w * 0.4, dm * 0.2)
    }
    g.save()
    g.translate(x + w * 0.74, y + h * 0.12)
    drawText(g, String(base + 1), 0, 0, w * 0.44, h * 0.13, INK, false)
    g.restore()
    drawText(g, String(base), x + w * 0.27, y + h * 0.93, w * 0.44, h * 0.1, INK, false)
}

function drawStencil(g, text, x, y, w, h) {
    const paint = '#dcd8c8'
    if (text.length <= 3) {
        // Pillar and bay numbers: big, with a bar under them so they read as a set from across the hall.
        drawText(g, text, x + w / 2, y + h * 0.44, w * 0.8, h * 0.62, paint, true)
        g.fillStyle = paint
        g.fillRect(x + w * 0.3, y + h * 0.84, w * 0.4, h * 0.06)
        return
    }
    drawText(g, text, x + w / 2, y + h / 2, w * 0.9, h * 0.6, paint, true)
}

/** Weathering as a pass over the cell's pixels: grime and edge rust on plates, worn-through paint on stencils. */
function weather(g, table, style, x, y, w, h, salt) {
    const image = g.getImageData(x, y, w, h)
    const d = image.data
    const ox = Math.floor(hash2(salt, 1, 5) * 256)
    const oy = Math.floor(hash2(salt, 2, 5) * 256)
    for (let j = 0; j < h; j++) {
        for (let i = 0; i < w; i++) {
            const o = (j * w + i) * 4
            if (d[o + 3] === 0) continue
            const k = (((j + oy) & 255) * 256 + ((i + ox) & 255)) * 2
            const k2 = ((((j * 3 + oy) >> 2) & 255) * 256 + (((i * 3 + ox) >> 2) & 255)) * 2
            const big = table[k2]
            const fine = table[k + 1]
            if (style === 'stencil') {
                // Sprayed thin, then twenty years of damp: speckle everywhere, whole patches gone.
                const keep = (fine - 0.2) * 2.2 + (big - 0.42) * 5
                d[o + 3] = keep > 0.55 ? d[o + 3] : keep > 0.3 ? d[o + 3] * 0.45 : 0
                const fade = 0.8 + big * 0.25
                d[o] *= fade
                d[o + 1] *= fade
                d[o + 2] *= fade * 0.97
                continue
            }
            if (style === 'lit') {
                // Dead flies and dust inside the diffuser.
                const dirt = 1 - Math.max(0, big - 0.55) * 0.9 - Math.max(0, j / h - 0.75) * 0.5
                d[o] *= dirt
                d[o + 1] *= dirt
                d[o + 2] *= dirt
                continue
            }
            const edge = Math.min(i, w - 1 - i, j, h - 1 - j) / h
            const rust = Math.max(0, fine * 0.5 + big * 0.9 - 0.62 - edge * 2.2) * 6
            const grime = 0.72 + big * 0.33 - Math.max(0, fine - 0.8) * 0.8
            const r = Math.min(1, rust)
            d[o] = d[o] * grime * (1 - r) + 96 * r
            d[o + 1] = d[o + 1] * grime * (1 - r) + 44 * r
            d[o + 2] = d[o + 2] * grime * 0.96 * (1 - r) + 18 * r
        }
    }
    g.putImageData(image, x, y)
}

/**
 * The sign atlas for this ctx, built on first use: { texture, cell(text, style), bands }. Most callers want
 * signCell(); this is exported for tools that want to show the whole sheet.
 */
export function signAtlas(ctx) {
    const cached = atlasCache.get(ctx)
    if (cached) return cached

    const cellW = ctx.tier.level >= 1 ? 384 : ctx.tier.textureScale ? 192 : 256
    const cellH = cellW / 2
    const wanted = { stencil: [], plate: [], lit: [] }
    const keyOf = (text, style) => `${style}|${text}`
    const want = (text, style) => {
        const list = wanted[bandOf(style)]
        if (!list.some((entry) => entry.text === text && entry.style === style)) list.push({ text, style })
    }
    // Cell 0 of each band is its fallback, so it goes in first.
    want('TW-9', 'stencil')
    want('SUMP 4', 'stencil')
    want('TW-9', 'plate')
    want('0', 'staff')
    want('EXIT >', 'lit')
    want('LIFT 2', 'lit')
    for (const prop of ctx.layout?.props ?? []) {
        if (prop.kind === 'sign' && typeof prop.text === 'string') want(prop.text, prop.style ?? 'plate')
    }

    const rows = {}
    let totalRows = 0
    for (const band of BANDS) {
        rows[band] = { first: totalRows, count: Math.ceil((wanted[band].length + SPARE) / COLS), used: 0 }
        totalRows += rows[band].count
    }

    const canvas = document.createElement('canvas')
    canvas.width = cellW * COLS
    canvas.height = cellH * totalRows
    const g = canvas.getContext('2d', { willReadFrequently: true })
    const map = new THREE.CanvasTexture(canvas)
    map.name = 'sign-atlas'
    map.colorSpace = THREE.SRGBColorSpace
    map.generateMipmaps = true
    map.minFilter = THREE.LinearMipmapLinearFilter
    map.magFilter = THREE.LinearFilter
    map.anisotropy = ctx.tier.level >= 1 ? 8 : 2

    const table = wearTable()
    const cells = new Map()
    // A staff strip is an eighth of a cell wide (1:4), so eight share one cell.
    let staffHost = null

    function place(band) {
        const row = rows[band]
        if (row.used >= row.count * COLS) return null
        const index = row.used++
        return { x: (index % COLS) * cellW, y: (row.first + Math.floor(index / COLS)) * cellH, index }
    }

    function draw(text, style) {
        const band = bandOf(style)
        let rect = null
        if (style === 'staff') {
            if (!staffHost || staffHost.used >= 8) {
                const host = place(band)
                if (!host) return null
                staffHost = { ...host, used: 0 }
            }
            const w = cellW / 8
            rect = { x: staffHost.x + staffHost.used++ * w, y: staffHost.y, w, h: cellH }
        } else {
            const spot = place(band)
            if (!spot) return null
            rect = { x: spot.x, y: spot.y, w: cellW, h: cellH }
        }
        const { x, y, w, h } = rect
        g.save()
        g.beginPath()
        g.rect(x, y, w, h)
        g.clip()
        g.clearRect(x, y, w, h)
        if (style === 'stencil') drawStencil(g, text, x, y, w, h)
        else if (style === 'arrow') drawArrow(g, text, x, y, w, h)
        else if (style === 'lit') drawLit(g, text, x, y, w, h)
        else if (style === 'staff') drawStaff(g, text, x, y, w, h)
        else drawPlate(g, text, x, y, w, h)
        g.restore()
        weather(g, table, band === 'plate' ? 'plate' : band, x, y, w, h, cells.size + 1)
        map.needsUpdate = true
        // Half a texel in from the cell's edge so neighbours never bleed in; v is up, the canvas is y down.
        const W = canvas.width
        const H = canvas.height
        const cell = {
            uv: [(x + 0.5) / W, 1 - (y + h - 0.5) / H, (x + w - 0.5) / W, 1 - (y + 0.5) / H],
            aspect: style === 'staff' ? 0.25 : 2,
            style,
            index: cells.size,
        }
        cells.set(keyOf(text, style), cell)
        return cell
    }

    const fallback = {}
    for (const band of BANDS) {
        for (const entry of wanted[band]) {
            const cell = draw(entry.text, entry.style)
            fallback[band] ??= cell
        }
    }

    const atlas = {
        texture: map,
        /** v above which a cell is a stencil, and below which it is back-lit (uv space, v up). */
        bands: {
            stencilMinV: 1 - (rows.stencil.first + rows.stencil.count) / totalRows,
            litMaxV: 1 - rows.lit.first / totalRows,
        },
        columns: COLS,
        rows: totalRows,
        cell(text, style = 'plate') {
            const label = String(text ?? '')
            return cells.get(keyOf(label, style)) ?? draw(label, style) ?? fallback[bandOf(style)]
        },
    }
    atlasCache.set(ctx, atlas)
    return atlas
}

/** The atlas cell for a sign: { uv: [u0, v0, u1, v1], aspect, style, index }. See the header for the styles. */
export function signCell(ctx, text, style = 'plate') {
    return signAtlas(ctx).cell(text, style)
}

const LIT_GAIN = 3.4 // scene-linear: a lit sign glows and blooms a little, but a lamp it is not

function sign(ctx) {
    const atlas = signAtlas(ctx)
    const texel = texture(atlas.texture, uv()).toVar()
    const isStencil = step(atlas.bands.stencilMinV, uv().y)
    const isLit = step(uv().y, atlas.bands.litMaxV)
    // Position across the cell, for the lit box's uneven tubes: brightest a third of the way in from each end.
    const across = fract(uv().x.mul(atlas.columns))
    const tubes = sin(across.mul(Math.PI * 2).sub(Math.PI / 2))
        .mul(0.5)
        .add(0.5)
        .mul(0.25)
        .add(0.8)
    const luma = texel.r.mul(0.3).add(texel.g.mul(0.6)).add(texel.b.mul(0.1))

    return makeSurface(
        ctx,
        {
            name: 'sign',
            color: mix(texel.rgb, texel.rgb.mul(0.15), isLit),
            // Vitreous enamel is glossy where it survives; rust and sprayed paint are not.
            roughness: mix(
                mix(float(0.78), float(0.3), smoothstep(0.1, 0.6, luma)),
                float(0.8),
                isStencil.max(isLit.mul(0.4)),
            ),
            metalness: 0,
            emissive: texel.rgb.mul(isLit).mul(tubes).mul(LIT_GAIN),
            opacity: texel.a,
            wet: 0.5,
        },
        (material) => {
            material.alphaTest = 0.3
            // The builder hangs every sign a few centimeters proud of its wall. Right for a plate on standoffs,
            // wrong for paint: pull stencil cells back until they sit on the concrete.
            if (!material.positionNode) {
                const back = step(atlas.bands.stencilMinV, uv().y).mul(0.02)
                material.positionNode = positionLocal.sub(normalLocal.mul(back))
            }
        },
    )
}

// ---------------------------------------------------------------------------------------------------------------

export function register(ctx, add) {
    add('grating', grating(ctx))
    add('hazard', hazard(ctx))
    add('rubber', rubber(ctx, 'rubber', 'world'))
    add('rubber-local', rubber(ctx, 'rubber-local', 'local'))

    const signs = sign(ctx)
    add('sign', signs)
    add('sign-lit', signs)

    add('wood', wood(ctx, 'wood', true))
    add('wood-plain', wood(ctx, 'wood-plain', false))

    // Bridge: the world builder looks for ctx.api.materials.signCell(text, style), but the registry object is
    // created by index.js after every register() has run. Hand the helper over the moment it appears. Remove
    // this once index.js forwards signCell itself.
    const forward = (text, style) => signCell(ctx, text, style)
    let registry = ctx.api.materials
    if (registry && typeof registry === 'object') registry.signCell ??= forward
    Object.defineProperty(ctx.api, 'materials', {
        configurable: true,
        enumerable: true,
        get: () => registry,
        set(value) {
            registry = value
            if (value && typeof value === 'object' && !value.signCell) value.signCell = forward
        },
    })
}
