// Preview harness for the profiler overlay: ?dev=profiler-demo&profiler=1 fills the frame-time graph with a
// synthetic trace (a steady 60, a few missed refreshes, one long hitch, a slow stretch), because a software
// capture only ever has frames that take seconds. The numbers under the graph stay real.

const BUDGET_MS = 1000 / 60

export const feature = {
    id: 'dev:profiler-demo',
    label: 'Profiler graph preview',
    describe: 'Synthetic frame times in the profiler graph',

    async init(ctx) {
        this.random = ctx.rng(0x9e37)
    },

    update(ctx) {
        const history = ctx.api.profiler?.history
        if (!history || ctx.time.frame > 2) return
        const random = this.random
        for (let i = 0; i < history.length; i++) {
            let ms = BUDGET_MS + (random() - 0.5) * 1.2
            if (i > 150 && i < 185) ms = BUDGET_MS * (random() < 0.6 ? 2 : 1) // a stretch that misses refreshes
            if (i % 53 === 20) ms = BUDGET_MS * 2
            if (i === 96) ms = BUDGET_MS * 4.2
            history[i] = ms
        }
    },
}
