import { defineConfig } from 'vite'

// three, vite and playwright resolve from the repo-root node_modules (NOTES.md D2), so the dev server must be
// allowed to serve files above this folder, and nothing is pre-bundled: parallel dev servers (one per capture
// run) would otherwise race on the shared dependency cache.
export default defineConfig({
    root: '.',
    base: './',
    server: { fs: { strict: false } },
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
