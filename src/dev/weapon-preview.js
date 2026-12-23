// Preview harness for src/game/weapon.js: fires scripted shots at known frames of a capture.
//
//   node tools/capture.mjs --shot hall-wade --only shading,world,particles,weapon --size 480x270 \
//        --query "weapon=1&dev=weapon-preview" --frames 12 --out captures/dev/weapon
//
//   &wfire=2,6,last   frames (1-based, counted by this harness) on which a shot is fired; 'last' is the frame the
//                     capture is taken on, so the muzzle flash is at full strength in the PNG (default: 2,last)
//   &wreload=5        start a reload on this frame
//   &wlog=1           print each shot and impact to the console (the capture tool then fails: for debugging only)

const fireFrames = new Set()
let frame = 0
let last = 4
let reloadFrame = -1

export const feature = {
    id: 'dev:weapon-preview',
    label: 'Weapon preview',
    describe: 'Dev harness: scripted shots from the rivet driver',

    async init(ctx) {
        frame = 0
        last = Math.max(1, Number.parseInt(ctx.params.get('frames') ?? '4', 10) || 4)
        fireFrames.clear()
        for (const token of (ctx.params.get('wfire') ?? '2,last').split(',')) {
            const n = token.trim() === 'last' ? last : Number.parseInt(token, 10)
            if (Number.isFinite(n)) fireFrames.add(n)
        }
        reloadFrame = Number.parseInt(ctx.params.get('wreload') ?? '', 10) || -1
        if (ctx.params.get('wlog') === '1') {
            ctx.events.on('impact', (e) => {
                const p = e.pos
                console.warn(
                    `[weapon-preview] impact ${e.kind} at ${p.x.toFixed(2)}, ${p.y.toFixed(2)}, ${p.z.toFixed(2)}`,
                )
            })
        }
    },

    update(ctx) {
        frame++
        const weapon = ctx.api.weapon
        if (!weapon) return
        if (fireFrames.has(frame)) weapon.fire()
        if (frame === reloadFrame) weapon.reload?.()
    },
}
