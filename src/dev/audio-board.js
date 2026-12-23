// Dev harness for the audio feature (?dev=audio-board): a soundboard. One button per synthesized sound, played 6 m
// in front of the camera (or in the head with "flat"), plus thunder, the zone reverbs, music intensity and the
// surge roar. Nobody on the overnight team could listen, so this is how a human auditions the mix.
//
// Not part of the game. Press Esc first if the pointer is locked.

const ZONES = ['hall', 'gallery', 'descent', 'spillway', 'dawn']
const EXTRA = ['thunder near', 'thunder far']

function button(label, onClick) {
    const el = document.createElement('button')
    el.textContent = label
    el.style.cssText =
        'font:11px ui-monospace,monospace;margin:2px;padding:3px 6px;background:#10202a;color:#cfe;' +
        'border:1px solid #2c4a58;border-radius:3px;cursor:pointer'
    el.addEventListener('click', onClick)
    return el
}

export const feature = {
    id: 'dev:audio-board',
    label: 'Audio soundboard (dev)',
    describe: 'Audition every synthesized sound, the zone reverbs, music intensity and the surge',

    async init(ctx) {
        // A capture has no sound and wants a clean frame.
        if (ctx.capture || !ctx.ui) return
        const audio = () => ctx.api.audio
        const panel = document.createElement('div')
        panel.id = 'audio-board'
        panel.style.cssText =
            'position:absolute;left:8px;bottom:8px;max-width:520px;padding:6px;background:rgba(4,10,14,0.82);' +
            'border:1px solid #2c4a58;border-radius:4px;pointer-events:auto;color:#9bc;font:11px ui-monospace,monospace'
        const status = document.createElement('div')
        status.style.margin = '2px 2px 4px'
        panel.append(status)

        let flat = false
        const front = [0, 0, 0]
        const where = () => {
            if (flat) return undefined
            const e = ctx.camera.matrixWorld.elements
            front[0] = e[12] - e[8] * 6
            front[1] = e[13] - e[9] * 6
            front[2] = e[14] - e[10] * 6
            return front
        }
        const refresh = () => {
            const place = flat ? 'flat' : '6 m ahead'
            status.textContent = `audio: ${audio()?.status ?? 'absent'} · ${place} · click any button`
        }

        const sounds = document.createElement('div')
        panel.append(sounds)
        let listed = 0
        const list = () => {
            const names = audio()?.names?.() ?? []
            if (names.length === listed) return
            listed = names.length
            sounds.replaceChildren()
            for (const name of names) {
                sounds.append(button(name, () => audio().play(name, { pos: where() })))
            }
            for (const name of EXTRA) {
                const distanceM = name.endsWith('near') ? 60 : 900
                sounds.append(button(name, () => audio().play('thunder', { gain: 0.9, distanceM })))
            }
        }

        const controls = document.createElement('div')
        controls.style.marginTop = '4px'
        controls.append(
            button('flat / 3D', () => {
                flat = !flat
                refresh()
            }),
        )
        for (const zone of ZONES) controls.append(button(`zone ${zone}`, () => audio().setZone(zone)))
        for (const x of [0, 0.5, 1]) controls.append(button(`music ${x}`, () => audio().setIntensity(x)))
        controls.append(button('alert', () => ctx.events.emit('enemy:alert', {})))
        for (const x of [0, 1]) {
            controls.append(
                button(`surge ${x}`, () => {
                    ctx.u.surge.value = x
                }),
            )
        }
        controls.append(
            button('mute', () => {
                audio().muted = !audio().muted
            }),
        )
        panel.append(controls)
        ctx.ui.append(panel)

        // The names exist only after the first gesture builds the engine.
        panel.addEventListener('pointerdown', () =>
            setTimeout(() => {
                list()
                refresh()
            }, 50),
        )
        list()
        refresh()
    },
}
