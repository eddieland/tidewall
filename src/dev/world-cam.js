// Preview harness for the world build: ?dev=world-cam&cam=x,y,z,lx,ly,lz[,fov] points the capture camera anywhere
// by rewriting the active shot in memory (capture mode pins the camera to ctx.shot every frame), and puts the
// world builder's summary line (draws, triangles, kit fallbacks) in the page title for the capture log.
//   node tools/capture.mjs --shot hall-entry --query "dev=world-cam&cam=7,20,30,7,0,29.9,100" ...

export const feature = {
    id: 'dev:world-cam',
    label: 'World camera (dev)',
    describe: 'Moves the capture camera to ?cam=x,y,z,lx,ly,lz,fov',
    async init(ctx) {
        const values = (ctx.params.get('cam') ?? '').split(',').map(Number)
        if (values.length >= 6 && values.every((v) => Number.isFinite(v)) && ctx.shot) {
            ctx.shot.pos = values.slice(0, 3)
            ctx.shot.look = values.slice(3, 6)
            if (values.length > 6) ctx.shot.fov = values[6]
        }
        const world = ctx.api.world
        // A warning on purpose: the capture tool only prints warnings and errors. Ask for it with &stats=1.
        if (world?.summary && ctx.params.get('stats') === '1') console.warn(world.summary)
    },
}
