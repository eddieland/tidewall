// Self-test harness for photo mode and the X-ray panel (not part of the game). Load with ?dev=xray-selftest.
// On its first frame it runs the pure-logic checks (enter/exit gives the camera and the clock back, presets
// switch features and put them back, views resolve), then asks photo mode for a PNG of the next frame without
// downloading it. The results are written into a badge at the bottom of the view and into window.__xraySelftest,
// so a capture shows them.

const results = []
let badge = null
let ran = false

function check(name, pass, detail = '') {
    results.push({ name, pass: pass === true, detail })
}

function show() {
    if (!badge) return
    const failed = results.filter((result) => !result.pass)
    badge.style.borderColor = failed.length > 0 ? '#ff5a4d' : '#5fe1ff'
    const line = (result) => {
        const detail = result.detail ? ` · ${result.detail}` : ''
        return `${result.pass ? 'OK  ' : 'FAIL'} ${result.name}${detail}`
    }
    badge.textContent = results.map(line).join('\n')
    window.__xraySelftest = { ok: failed.length === 0, results }
}

function run(ctx) {
    const { camera, time } = ctx
    const photo = ctx.api.photomode
    const xray = ctx.api.xray

    if (photo?.enter) {
        const wasActive = photo.active
        if (wasActive) photo.exit()
        const pos = camera.position.clone()
        const quat = camera.quaternion.clone()
        const fov = camera.fov
        const scale = time.scale ?? 1
        photo.enter()
        check('photo enter', photo.active === true && time.scale === 0, `scale ${time.scale}`)
        camera.position.x += 5
        camera.fov = 33
        photo.exit()
        const restored =
            photo.active === false &&
            camera.position.distanceTo(pos) < 1e-6 &&
            camera.quaternion.angleTo(quat) < 1e-6 &&
            camera.fov === fov &&
            (time.scale ?? 1) === scale
        check('photo exit restores camera and clock', restored)
        if (wasActive) photo.enter()
        void photo.save({ download: false }).then((saved) => {
            const good = saved != null && saved.bytes > 500 && saved.width === ctx.renderer.domElement.width
            check(
                'save PNG',
                good,
                saved ? `${saved.width}x${saved.height} ${saved.bytes} B ${saved.blob.type}` : 'null',
            )
            show()
        })
    } else {
        check('photomode api', false, 'absent')
    }

    if (xray?.applyPreset) {
        // What the URL asked for is put back at the end: the 'everything' preset resets the view and the wipe.
        const before = ctx.u.debugView.value
        const split = ctx.u.xraySplit.value
        const view = xray.view
        const shading = ctx.features.get('shading')
        if (shading?.state === 'ok') {
            xray.applyPreset('no-gi')
            const off = shading.enabled === false
            xray.applyPreset('everything')
            check('preset no-gi / everything', off && shading.enabled === true)
        }
        xray.setView('roughness')
        const three = ctx.u.debugView.value === 3
        xray.setView(view)
        xray.setSplit(split)
        check('view by name', three && ctx.u.debugView.value === before, `back to ${ctx.u.debugView.value}`)
        const rows = document.querySelectorAll('#tw-xray .tw-feat').length
        check(
            'panel rows',
            !xray.open || rows === ctx.features.list().length,
            `${rows} of ${ctx.features.list().length}`,
        )
    } else {
        check('xray api', false, 'absent')
    }
    show()
}

export const feature = {
    id: 'dev:xray-selftest',
    label: 'X-ray self-test',
    describe: 'Checks photo mode enter/exit/save and the X-ray presets, and shows the results in a badge',
    async init(ctx) {
        badge = document.createElement('pre')
        badge.id = 'xray-selftest'
        badge.style.cssText =
            'position:absolute;left:50%;bottom:10px;transform:translateX(-50%);margin:0;padding:5px 9px;' +
            'font:10px/1.4 ui-monospace,Menlo,Consolas,monospace;color:#e6f8fd;background:rgba(4,12,16,0.85);' +
            'border:1px solid #5fe1ff;white-space:pre'
        ;(ctx.ui ?? document.body).appendChild(badge)
    },
    update(ctx) {
        if (ran) return
        ran = true
        run(ctx)
    },
}
