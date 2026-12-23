// Preview harness for the shading feature (not part of the game). Load with ?dev=shading-debug and:
//   dbg=N          ctx.u.debugView (1 albedo, 2 normal, 3 roughness, 4 light grid only, 5 real lights only, 6 wet)
//   fl=1           flashlight on
//   lightning=0..1 hold the lightning uniform at this level
//   flash=x,y,z    keep a pooled flash light burning at this position (flashk=intensity, default 2)
//   gridoff=1      switch the light grid off through the feature's X-ray toggle

export const feature = {
    id: 'dev:shading-debug',
    label: 'Shading debug harness',
    describe: 'Sets debug views, the flashlight, lightning and a test flash from URL parameters',
    async init(ctx) {
        const number = (name, fallback) => {
            const value = Number.parseFloat(ctx.params.get(name) ?? '')
            return Number.isFinite(value) ? value : fallback
        }
        ctx.u.debugView.value = Math.round(number('dbg', 0))
        ctx.u.flashlight.value = number('fl', 0)
        feature.lightning = number('lightning', -1)
        feature.flash = (ctx.params.get('flash') ?? '').split(',').map(Number)
        feature.flashGain = number('flashk', 2)
        if (ctx.params.get('gridoff') === '1') ctx.features?.setEnabled('shading', false)
    },
    update(ctx) {
        if (feature.lightning >= 0) ctx.u.lightning.value = feature.lightning
        if (feature.flash.length === 3 && feature.flash.every(Number.isFinite)) {
            ctx.api.lights.flash(feature.flash, 0xffd9a0, feature.flashGain, 10)
        }
    },
}
