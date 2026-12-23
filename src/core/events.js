// A tiny synchronous event bus. Handlers run in subscription order; one throwing handler never stops the others.

export function createEvents() {
    /** @type {Map<string, Function[]>} */
    const handlers = new Map()

    function on(name, fn) {
        const list = handlers.get(name)
        if (list) list.push(fn)
        else handlers.set(name, [fn])
        return fn
    }

    function off(name, fn) {
        const list = handlers.get(name)
        if (!list) return
        const i = list.indexOf(fn)
        // Copy on removal so a handler may unsubscribe while its event is being emitted.
        if (i >= 0) handlers.set(name, list.slice(0, i).concat(list.slice(i + 1)))
    }

    function emit(name, payload) {
        const list = handlers.get(name)
        if (!list) return
        for (let i = 0; i < list.length; i++) {
            try {
                list[i](payload)
            } catch (error) {
                console.error(`[events] handler for "${name}" threw`, error)
            }
        }
    }

    return { on, off, emit }
}
