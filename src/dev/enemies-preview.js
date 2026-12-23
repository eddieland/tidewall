// Preview harness for src/game/enemies.js (?dev=enemies-preview): moves the capture shot to a portrait of one
// Lamplighter. Not part of the game.
//
//   llcam=close | side | low    where to stand (default close)
//   lln=0..4                    which drone (default 0)
//   lldist=6                    camera distance in meters

const number = (params, key, fallback) => {
    const value = Number.parseFloat(params.get(key) ?? '')
    return Number.isFinite(value) ? value : fallback
}

export const feature = {
    id: 'dev:enemies-preview',
    label: 'Lamplighter preview',
    describe: 'Dev harness: a portrait camera on one drone',

    async init(ctx) {
        this.index = Math.round(number(ctx.params, 'lln', 0))
        this.dist = number(ctx.params, 'lldist', 6)
        this.mode = ctx.params.get('llcam') ?? 'close'
        this.place(ctx)
    },

    place(ctx) {
        const drone = ctx.api.enemies?.list?.[this.index]
        const shot = ctx.shot
        if (!drone || !shot) return
        const d = this.dist
        const offsets = {
            close: [-0.42, -0.22, 0.88],
            side: [0.95, -0.05, 0.3],
            low: [-0.25, -0.55, 0.8],
            high: [-0.5, 0.4, 0.77],
        }
        const o = offsets[this.mode] ?? offsets.close
        shot.pos = [drone.pos.x + o[0] * d, drone.pos.y + o[1] * d, drone.pos.z + o[2] * d]
        shot.look = [drone.pos.x, drone.pos.y - 0.75, drone.pos.z]
        shot.fov = number(ctx.params, 'llfov', 34)
    },

    update(ctx) {
        this.place(ctx)
    },
}
