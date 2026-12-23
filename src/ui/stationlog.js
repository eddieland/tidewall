// The station log: what changed for a player, as the keeper's book beside a tide staff. It opens from the title card
// and from the foot of the pause panel, by a button or the L key, and never in play. DOM and CSS only.
//
// The words are in the bundle, put there by the build (tools/changelog.mjs). An amber lamp on the button says something
// is newer than the last look; a first visit has none.

const KEY = 'tidewall:station-log'

const STYLE = `
.tw-log-door { display: inline-flex; align-items: center; gap: 0.8em; min-height: 44px; padding: 0; font: inherit; letter-spacing: inherit; text-transform: inherit; text-shadow: inherit; color: var(--tw-c); background: none; border: 0; cursor: pointer; pointer-events: auto; }
.tw-log-door svg { width: 1.3em; height: 2em; }
.tw-log-door span { border-bottom: 1px solid transparent; }
.tw-log-door:hover span, .tw-log-door:focus-visible span { border-color: var(--tw-amber); }
.tw-log-door:focus-visible { outline: 1px solid var(--tw-amber); outline-offset: 0.4em; }
.tw-log-door kbd { margin: 0; padding: 0.22em 0.56em 0.12em 0.7em; font: inherit; color: var(--tw-ink); border: 1px solid var(--tw-dim); }
.tw-log-door i { width: 0.6em; height: 0.6em; border-radius: 50%; background: var(--tw-amber); box-shadow: 0 0 0.7em var(--tw-amber); }
.tw-log-door i[hidden] { display: none; }
.tw-title > .tw-log-door { position: absolute; left: 2.08em; top: 4.6em; font-size: 0.9em; }
.tw-foot > .tw-log-door { float: right; margin: -12px 0; }
@media (hover: none) and (pointer: coarse) { .tw-log-door kbd { display: none; } }

.tw-log { width: min(92vw, 46em); max-width: none; max-height: none; margin: auto; padding: 0; font: inherit; color: var(--tw-c); letter-spacing: inherit; background: none; border: 0; pointer-events: auto; }
.tw-log::backdrop { background: rgba(2, 6, 9, 0.72); }
.tw-log-page { display: flex; flex-direction: column; max-height: 84vh; padding: 1.6em 1.9em 1.5em; background: rgba(5, 11, 15, 0.97); }
.tw-log-name { margin: 0.6em 0 0.9em; font-size: 1.6em; font-weight: 700; letter-spacing: 0.24em; color: var(--tw-ink); }
.tw-log-list { flex: 1; min-height: 6em; overflow-y: auto; overscroll-behavior: contain; touch-action: pan-y; scrollbar-width: thin; scrollbar-color: var(--tw-dim) transparent; }
.tw-log-list:focus-visible { outline: 1px solid var(--tw-amber); outline-offset: 0.3em; }
/* The tide staff: a painted scale down the side, with the water's mark at each day. */
.tw-log-staff { min-height: 100%; padding: 0.2em 0 0.6em 3.2em; background:
    repeating-linear-gradient(180deg, var(--tw-dim) 0 1px, transparent 1px 0.8em) 0 0 / 0.8em 100% no-repeat,
    repeating-linear-gradient(180deg, var(--tw-c) 0 2px, transparent 2px 4em) 0 0 / 1.6em 100% no-repeat; }
.tw-log h3 { position: relative; margin: 0.9em 0 0.3em; font-size: 0.86em; font-weight: 500; letter-spacing: 0.3em; color: var(--tw-amber); }
.tw-log h3:first-child { margin-top: 0; }
.tw-log h3::before { content: ''; position: absolute; left: -3.7em; top: 0.5em; width: 2.9em; height: 2px; background: var(--tw-amber); }
.tw-log ul { margin: 0; padding: 0; list-style: none; }
.tw-log li { padding: 0.6em 0; font-size: max(1.05em, 14px); line-height: 1.45; letter-spacing: 0.03em; text-transform: none; color: var(--tw-ink); border-bottom: 1px solid var(--tw-faint); }
.tw-log li b { margin-right: 0.6em; font-size: 0.8em; font-weight: 500; letter-spacing: 0.24em; text-transform: uppercase; color: var(--tw-amber); }
.tw-log .tw-btn { min-height: 44px; margin-top: 1.4em; }
`

const STAFF =
    '<svg viewBox="0 0 16 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">' +
    '<path d="M4 1v22M4 2h6M4 6h3M4 10h6M4 14h3"/><path d="M1 18.5c2.5-2 4.5-2 7 0s4.5 2 7 0" stroke="#ffb347"/></svg>'

function el(tag, className = '', text = '') {
    const node = document.createElement(tag)
    if (className) node.className = className
    if (text) node.textContent = text
    return node
}

function recall() {
    try {
        return localStorage.getItem(KEY)
    } catch {
        // Storage is blocked: nothing is remembered, so nothing is called new.
        return null
    }
}

function remember(at) {
    try {
        localStorage.setItem(KEY, at)
    } catch {
        // As above.
    }
}

/**
 * The log, or null when the build had none. `door()` makes a button that opens it (the title card and the pause panel
 * have one each) and `open()` opens it; the page is added to `host`, whose type and colors it takes.
 */
export function createStationLog(host) {
    const changes = typeof __STATION_LOG__ === 'undefined' ? [] : __STATION_LOG__
    if (changes.length === 0) return null
    const newest = changes[0].at
    let seen = recall() ?? newest
    remember(seen)
    host.append(el('style', '', STYLE))
    const lamps = []

    function door() {
        const button = el('button', 'tw-log-door')
        button.type = 'button'
        button.setAttribute('aria-haspopup', 'dialog')
        button.setAttribute('aria-keyshortcuts', 'L')
        button.innerHTML = STAFF
        const lamp = el('i')
        lamp.setAttribute('role', 'img')
        lamp.setAttribute('aria-label', 'something new')
        lamp.hidden = newest <= seen
        lamps.push(lamp)
        button.append(el('kbd', '', 'L'), el('span', '', 'Station log'), lamp)
        button.addEventListener('click', (event) => {
            // The title card around it enters the game on a click.
            event.stopPropagation()
            open()
        })
        // Enter and Space would do the same from the window.
        button.addEventListener('keydown', (event) => {
            if (event.code === 'Enter' || event.code === 'Space') event.stopPropagation()
        })
        return button
    }

    function entries() {
        const staff = el('div', 'tw-log-staff')
        const thisYear = new Date().getFullYear()
        let last = ''
        let list = null
        for (const change of changes) {
            const date = new Date(change.at)
            const year = date.getFullYear() === thisYear ? undefined : 'numeric'
            const day = date.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year })
            if (day !== last) {
                list = el('ul')
                staff.append(el('h3', '', day), list)
                last = day
            }
            const entry = el('li')
            if (change.at > seen) entry.append(el('b', '', 'New'))
            entry.append(change.text)
            list.append(entry)
        }
        return staff
    }

    function open() {
        if (host.querySelector('.tw-log')) return
        const log = el('dialog', 'tw-log')
        const page = el('div', 'tw-log-page tw-plate')
        const name = el('div', 'tw-log-name', 'Station log')
        name.id = 'tw-log-name'
        log.setAttribute('aria-labelledby', name.id)
        const list = el('div', 'tw-log-list')
        // It scrolls, so the keyboard has to be able to reach it.
        list.tabIndex = 0
        list.setAttribute('role', 'region')
        list.setAttribute('aria-label', 'What changed')
        list.append(entries())
        const close = el('button', 'tw-btn', 'Close the book')
        close.type = 'button'
        close.addEventListener('click', () => log.close())
        page.append(el('h2', '', 'TW-9 // Keeper’s notes'), name, list, close)
        log.append(page)
        // The station's own keys wait: Enter would start the game, Escape would end the pause.
        log.addEventListener('keydown', (event) => {
            event.stopPropagation()
            if (event.code === 'KeyL' && !event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey) log.close()
        })
        // Tab past the last button leaves the page's focus outside the book, where a key would reach the station.
        const hold = (event) => {
            if (log.contains(event.target)) return
            event.stopImmediatePropagation()
            event.preventDefault()
            if (event.code === 'Escape') log.close()
            else list.focus()
        }
        window.addEventListener('keydown', hold, true)
        // A press beside the page lands on the dialog itself, and so does the second of a double press on the button.
        log.addEventListener('click', (event) => {
            if (event.target === log && performance.now() - opened > 400) log.close()
        })
        log.addEventListener('close', () => {
            window.removeEventListener('keydown', hold, true)
            log.remove()
        })
        host.append(log)
        log.showModal()
        const opened = performance.now()
        seen = newest
        remember(seen)
        for (const lamp of lamps) lamp.hidden = true
    }

    return { door, open }
}
