import { defineConfig } from 'vite'

// Nothing is pre-bundled: parallel dev servers (one per capture run) would otherwise race on the shared
// dependency cache.
export default defineConfig({
    root: '.',
    base: './',
    optimizeDeps: { noDiscovery: true, include: [] },
    build: {
        target: 'esnext',
        chunkSizeWarningLimit: 8192,
        // One script file: features are loaded with import(), and a static folder with a single bundle is the
        // deliverable. This is Vite 8's (Rolldown's) spelling of rollupOptions.output.inlineDynamicImports, which
        // still works but warns as deprecated.
        rolldownOptions: { output: { codeSplitting: false } },
    },
})
