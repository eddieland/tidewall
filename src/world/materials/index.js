// The materials registry (NOTES.md "Materials"). Loads every ./*.mat.js beside this file; each exports
// register(ctx, add) and calls add(name, material). A family that fails to load or register costs only its own
// names: ctx.api.materials.get(name) then answers with the nearest relative or a neutral grey, never undefined.

import * as THREE from 'three/webgpu'

const message = (error) => (error instanceof Error ? error.message : String(error))

export const feature = {
    id: 'materials',
    label: 'Procedural materials',
    describe: 'Concrete, steel, glass and rust written as TSL graphs and baked to tiling textures: no image files',

    async init(ctx) {
        /** @type {Map<string, THREE.Material>} */
        const registry = new Map()
        /** Unknown names asked for, each reported once (the X-ray panel and the profiler may list them). */
        const missing = new Set()
        /** Family files that failed: { file, error }. */
        const failed = []

        let grey = null
        const neutral = () => {
            if (grey) return grey
            try {
                grey = ctx.api.surface({ name: 'fallback-grey', color: 0x7d7f7e, roughness: 0.82, metalness: 0 })
            } catch {
                grey = new THREE.MeshStandardNodeMaterial({ color: 0x7d7f7e, roughness: 0.82 })
            }
            grey.name = 'fallback-grey'
            return grey
        }

        const add = (name, material) => {
            if (typeof name !== 'string' || !material?.isMaterial) {
                throw new Error(`add(${String(name)}) needs a name and a Material`)
            }
            if (!material.name) material.name = name
            registry.set(name, material)
            return material
        }

        // Lazy imports, so a syntax error in one family file cannot take the others down with it.
        const modules = import.meta.glob('./*.mat.js')
        const files = Object.keys(modules).sort()
        for (const file of files) {
            try {
                const module = await modules[file]()
                if (typeof module.register !== 'function') throw new Error('no register(ctx, add) export')
                await module.register(ctx, add)
            } catch (error) {
                failed.push({ file, error: message(error) })
                console.error(`[materials] ${file} failed`, error)
                ctx.toast(`Material family ${file.slice(2)} failed (${message(error)}): using stand-ins.`, 'warn')
            }
        }

        /** The material for `name`; else its family base ('concrete-foo' -> 'concrete'); else neutral grey. */
        const get = (name) => {
            const exact = registry.get(name)
            if (exact) return exact
            if (!missing.has(name)) {
                missing.add(name)
                console.info(`[materials] no material "${name}": using a stand-in`)
            }
            if (typeof name === 'string') {
                let cut = name.lastIndexOf('-')
                while (cut > 0) {
                    const relative = registry.get(name.slice(0, cut))
                    if (relative) return relative
                    cut = name.lastIndexOf('-', cut - 1)
                }
            }
            return neutral()
        }

        ctx.api.materials = {
            get,
            has: (name) => registry.has(name),
            names: () => [...registry.keys()],
            add,
            missing,
            failed,
        }
    },
}
