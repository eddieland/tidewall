// GPU-driven instancing: frustum culling and LOD selection for every instanced batch in the world.
//
// ctx.api.instancing.createBatch(spec) returns a Group that always draws. Three paths, picked per batch:
//
//   flags    WebGPU, the default. One compute kernel per batch tests each instance's bounding sphere against the
//            camera frustum and picks a LOD from its projected size, then writes one word per instance (0 = culled,
//            k + 1 = LOD k). Every LOD is an InstancedMesh over one shared matrix buffer; its vertex shader
//            collapses the instances whose word is not its own to zero-area triangles. instanceIndex stays the
//            stable instance id, so materials that hash it keep working, and three's own instancing keeps normals,
//            shadows and motion vectors right.
//   compact  WebGPU, opt in with `compact: true` (heavy geometry or very many instances). The kernel appends the
//            ids of visible instances to a per-LOD list through an atomic counter and writes the instance count of
//            one indirect draw per LOD, so culled instances cost no vertex work at all. instanceIndex is then a
//            slot in that list (and its order changes frame to frame): such materials must not hash it.
//   cpu      WebGL 2, no compute, or anything above failing: the same test in JS, visible matrices packed into
//            plain InstancedMesh counts.
//
// The cull runs in update(), one frame before the player feature moves the camera, so the cull frustum is widened
// by how far the camera turned and moved last frame: nothing pops in at the screen edge during a fast turn.

import {
    Break,
    Fn,
    If,
    Loop,
    atomicAdd,
    atomicStore,
    float,
    instanceIndex,
    instancedArray,
    mix,
    normalLocal,
    normalWorld,
    output,
    positionLocal,
    positionPrevious,
    select,
    storage,
    transformNormal,
    uint,
    uniform,
    uniformArray,
    varying,
    vec3,
    vec4,
} from 'three/tsl'
import * as THREE from 'three/webgpu'

const MAX_LODS = 4
// LOD k + 1 takes over when (distance * tan(fov / 2)) / (radius * lodBias) passes these: the inverse of the
// instance's projected radius as a fraction of half the screen height (0.22, 0.08, 0.03).
const SIZE_SWITCH = [4.5, 12.5, 33]
const REFERENCE_TAN = Math.tan((35 * Math.PI) / 180) // lodDistances are meters at a 70 degree vertical fov
const GHOST_WORD = 16 // a culled instance drawn as a ghost by the last LOD (debug only)
const GHOST_BIT = 0x80000000
const STATS_EVERY = 12 // frames between CPU mirror passes for stats on the GPU paths
const GATE_MAX = 8192 // flag batches up to this size get their empty LOD meshes hidden from the CPU each frame
// Linear, pre-exposure: readable under the hall's exposure without clipping.
const LOD_TINTS = [
    [1.0, 0.16, 0.1],
    [1.0, 0.62, 0.06],
    [0.1, 0.85, 0.42],
    [0.12, 0.4, 1.0],
]
const GHOST_TINT = [0.1, 0.13, 0.18]

const scratchMatrix = new THREE.Matrix4()
const scratchProjection = new THREE.Matrix4()
const scratchFrustum = new THREE.Frustum()
const scratchCenter = new THREE.Vector3()
const scratchForward = new THREE.Vector3()

/** Everything the feature shares between batches; null until init. */
let state = null

function createState(ctx) {
    const u = {
        planes: uniformArray(
            Array.from({ length: 6 }, () => new THREE.Vector4(0, 0, 0, 1e9)),
            'vec4',
        ),
        camPos: uniform(new THREE.Vector3()).setName('uCullCamPos'),
        invProj: uniform(1).setName('uCullInvProj'), // tan(fov / 2) / lodBias
        pad: uniform(0).setName('uCullPad'), // meters added to every radius (camera translation since last frame)
        bypass: uniform(0).setName('uCullBypass'),
        ghosts: uniform(0).setName('uCullGhosts'),
        tint: uniform(0).setName('uLodTint'),
    }
    return {
        ctx,
        u,
        gpu: ctx.backend === 'webgpu' && ctx.caps?.compute === true && ctx.tier?.cull !== 'cpu',
        gpuFailed: false,
        batches: [],
        kernels: [], // every GPU batch's kernels in order: one renderer.compute() call a frame
        // The CPU's copy of what the kernels read.
        planes: new Float32Array(24).fill(0),
        camPos: new THREE.Vector3(),
        invProj: 1,
        pad: 0,
        bypass: false,
        userBypass: false,
        enabled: true,
        frozen: false,
        ghosts: false,
        dirty: true,
        lastForward: new THREE.Vector3(0, 0, -1),
        lastPos: new THREE.Vector3(),
        hasLast: false,
        stats: {
            instances: 0,
            visible: 0,
            trianglesSubmitted: 0, // triangles of visible instances at their LOD: what reaches the rasterizer
            trianglesUnculled: 0, // the same scene with every instance at LOD 0: what the technique saves
            perLod: [0, 0, 0, 0],
            batches: 0,
            mode: 'cpu',
            frozen: false,
            bypass: false,
        },
    }
}

// ---------------------------------------------------------------------------------------------------------------
// The test, in JS: the CPU path, the stats mirror for the GPU paths, and the reference the GPU is checked against.

/** 0 if instance i of the batch is culled, else its LOD + 1. Mirrors the kernel line for line. */
function classify(s, batch, i) {
    if (s.bypass) return 1
    const bound = batch.bound
    const x = bound[i * 4]
    const y = bound[i * 4 + 1]
    const z = bound[i * 4 + 2]
    const r = bound[i * 4 + 3]
    const planes = s.planes
    const limit = -(r + s.pad)
    for (let p = 0; p < 24; p += 4) {
        if (planes[p] * x + planes[p + 1] * y + planes[p + 2] * z + planes[p + 3] < limit) return 0
    }
    const dx = x - s.camPos.x
    const dy = y - s.camPos.y
    const dz = z - s.camPos.z
    const dist = Math.sqrt(dx * dx + dy * dy + dz * dz)
    if (dist - r > batch.farDistance) return 0
    const q = (dist * s.invProj) / (batch.byDistance ? REFERENCE_TAN : r)
    let word = 1
    const switches = batch.switches
    for (let k = 0; k < switches.length; k++) if (q >= switches[k]) word++
    return word
}

/**
 * Flag batches still run the vertex shader for every instance of every LOD. For a batch small enough to test
 * here every frame, hide the LOD meshes no instance can be using. The test is the kernel's with a tolerance
 * (float32 on the GPU, float64 here), so a mesh is only hidden when the GPU cannot disagree.
 */
function gateFlags(s, batch) {
    const present = batch.present
    const last = batch.meshes.length - 1
    for (let k = 0; k <= last; k++) present[k] = 0
    let culled = 0
    if (s.bypass || s.gpuFailed) {
        present[0] = 1
    } else {
        const { bound, switches, count } = batch
        const planes = s.planes
        for (let i = 0; i < count; i++) {
            const x = bound[i * 4]
            const y = bound[i * 4 + 1]
            const z = bound[i * 4 + 2]
            const r = bound[i * 4 + 3]
            const slack = 0.01 + r * 1e-3
            const limit = -(r + s.pad + slack)
            let inside = true
            for (let p = 0; p < 24; p += 4) {
                if (planes[p] * x + planes[p + 1] * y + planes[p + 2] * z + planes[p + 3] < limit) {
                    inside = false
                    break
                }
            }
            const dx = x - s.camPos.x
            const dy = y - s.camPos.y
            const dz = z - s.camPos.z
            const dist = Math.sqrt(dx * dx + dy * dy + dz * dz)
            if (!inside || dist - r > batch.farDistance + slack) {
                culled++
                continue
            }
            const q = (dist * s.invProj) / (batch.byDistance ? REFERENCE_TAN : r)
            let low = 0
            let high = 0
            for (let k = 0; k < switches.length; k++) {
                if (q * 0.998 >= switches[k]) low++
                if (q * 1.002 >= switches[k]) high++
            }
            present[low] = 1
            present[high] = 1
        }
    }
    if (s.ghosts && culled > 0) present[last] = 1
    for (let k = 0; k <= last; k++) batch.meshes[k].visible = present[k] === 1
}

// ---------------------------------------------------------------------------------------------------------------
// Materials

/**
 * One material per LOD, cloned so the caller's (often shared) material is never touched.
 * @param wordNode float node in the vertex stage: this instance's word (flags), or null
 * @param ghostNode float node, 1 for a culled instance drawn as a ghost, or null
 * @param position Fn returning the wrapped positionNode given the caller's own (or null), or null to keep it
 */
function lodMaterial(s, material, k, { ghostNode = null, position = null }) {
    const mat = material.clone()
    mat.name = `${material.name || 'batch'}-lod${k}`
    if (position) mat.positionNode = position(material.positionNode ?? null)

    // The X-ray tint: LOD colors, culled ghosts in slate, a little form shading so shapes still read.
    const before = material.outputNode ?? output
    const shade = normalWorld.y.mul(0.35).add(0.65)
    const lodColor = vec3(...LOD_TINTS[k])
    const flat = ghostNode ? mix(lodColor, vec3(...GHOST_TINT), varying(ghostNode)) : lodColor
    mat.outputNode = mix(before, vec4(flat.mul(shade), before.a), s.u.tint)
    return mat
}

function triangleCount(geometry) {
    if (geometry.index) return Math.floor(geometry.index.count / 3)
    return Math.floor((geometry.attributes.position?.count ?? 0) / 3)
}

// ---------------------------------------------------------------------------------------------------------------
// Kernel pieces shared by the two GPU paths

/** Builds, inside a kernel, the word for this invocation's instance: 0 culled, LOD + 1 visible. */
function wordInKernel(s, batch, boundNode) {
    const u = s.u
    const b = boundNode.element(instanceIndex)
    const word = uint(0).toVar()
    If(u.bypass.greaterThan(0.5), () => {
        word.assign(uint(1))
    }).Else(() => {
        const inside = float(1).toVar()
        const limit = b.w.add(u.pad).negate()
        Loop(6, ({ i }) => {
            const plane = u.planes.element(i)
            If(plane.xyz.dot(b.xyz).add(plane.w).lessThan(limit), () => {
                inside.assign(0)
                Break()
            })
        })
        const dist = b.xyz.distance(u.camPos)
        If(inside.greaterThan(0.5).and(dist.sub(b.w).lessThanEqual(batch.farDistance)), () => {
            const q = dist.mul(u.invProj).div(batch.byDistance ? float(REFERENCE_TAN) : b.w)
            const lod = uint(1).toVar()
            for (const at of batch.switches) lod.addAssign(select(q.greaterThanEqual(at), uint(1), uint(0)))
            word.assign(lod)
        })
    })
    return word
}

// ---------------------------------------------------------------------------------------------------------------
// Path: flags (WebGPU)

function buildFlags(s, batch) {
    const { count, lods, material, group } = batch
    // Everything is visible at LOD 0 until the first kernel run, so a batch drawn early (a shadow refresh during
    // boot) is whole.
    const words = instancedArray(new Uint32Array(count).fill(1), 'uint')
    const boundNode = instancedArray(batch.bound, 'vec4')
    batch.wordAttribute = words.value

    const kernel = Fn(() => {
        const word = wordInKernel(s, batch, boundNode).toVar()
        If(word.equal(uint(0)).and(s.u.ghosts.greaterThan(0.5)), () => {
            word.assign(uint(GHOST_WORD))
        })
        words.element(instanceIndex).assign(word)
    })()
        .compute(count)
        .setName(`${batch.name}-cull`)
    batch.kernels = [kernel]

    const shared = new THREE.InstancedBufferAttribute(batch.matrices, 16)
    const wordFloat = words.toAttribute().toFloat()
    const ghostNode = wordFloat.greaterThan(GHOST_WORD - 0.5).select(float(1), float(0))
    const last = lods.length - 1
    for (let k = 0; k < lods.length; k++) {
        const mine = wordFloat
            .sub(k + 1)
            .abs()
            .lessThan(0.5)
        const keep = k === last ? mine.or(wordFloat.greaterThan(GHOST_WORD - 0.5)) : mine
        const mat = lodMaterial(s, material, k, {
            ghostNode: k === last ? ghostNode : null,
            // Runs after three's instance transform: an instance that is not this LOD's becomes a point.
            position: (own) => Fn(() => select(keep, own ?? positionLocal, vec3(0)))(),
        })
        const mesh = new THREE.InstancedMesh(lods[k], mat, 0)
        mesh.instanceMatrix = shared
        mesh.count = count
        addLodMesh(batch, group, mesh, k)
    }
    batch.mode = 'flags'
    batch.gated = count <= GATE_MAX
}

// ---------------------------------------------------------------------------------------------------------------
// Path: compact (WebGPU, opt in)

function buildCompact(s, batch) {
    const { count, lods, material, group } = batch
    const lodCount = lods.length
    const boundNode = instancedArray(batch.bound, 'vec4')
    const xform = instancedArray(batch.matrices, 'mat4')
    // LOD k's list of visible instance ids lives at [k * count, (k + 1) * count). LOD 0 starts as "everything".
    const idsInit = new Uint32Array(count * lodCount)
    for (let i = 0; i < count; i++) idsInit[i] = i
    const ids = instancedArray(idsInit, 'uint')
    const counters = instancedArray(new Uint32Array(MAX_LODS), 'uint')
    const countersAtomic = storage(counters.value, 'uint', MAX_LODS).toAtomic()
    const countersRead = storage(counters.value, 'uint', MAX_LODS).toReadOnly()

    // One 5-word record per LOD: indexCount, instanceCount, firstIndex, baseVertex, firstInstance (a non-indexed
    // draw reads the first four as vertexCount, instanceCount, firstVertex, firstInstance).
    const argsData = new Uint32Array(lodCount * 5)
    for (let k = 0; k < lodCount; k++) {
        argsData[k * 5] = lods[k].index ? lods[k].index.count : (lods[k].attributes.position?.count ?? 0)
        argsData[k * 5 + 1] = k === 0 ? count : 0
    }
    const args = new THREE.IndirectStorageBufferAttribute(argsData, 5)
    const argsNode = storage(args, 'uint', lodCount * 5)
    batch.counterAttribute = counters.value

    const reset = Fn(() => {
        atomicStore(countersAtomic.element(instanceIndex), uint(0))
    })()
        .compute(MAX_LODS)
        .setName(`${batch.name}-cull-reset`)

    const cull = Fn(() => {
        const word = wordInKernel(s, batch, boundNode).toVar()
        If(word.greaterThan(uint(0)), () => {
            const lod = word.sub(uint(1)).toVar()
            const slot = atomicAdd(countersAtomic.element(lod), uint(1))
            ids.element(lod.mul(uint(count)).add(slot)).assign(instanceIndex)
        }).ElseIf(s.u.ghosts.greaterThan(0.5), () => {
            const slot = atomicAdd(countersAtomic.element(uint(lodCount - 1)), uint(1))
            ids.element(uint((lodCount - 1) * count).add(slot)).assign(instanceIndex.bitOr(uint(GHOST_BIT)))
        })
    })()
        .compute(count)
        .setName(`${batch.name}-cull`)

    const writeArgs = Fn(() => {
        argsNode.element(instanceIndex.mul(uint(5)).add(uint(1))).assign(countersRead.element(instanceIndex))
    })()
        .compute(lodCount)
        .setName(`${batch.name}-cull-args`)
    batch.kernels = [reset, cull, writeArgs]

    const idsRead = storage(ids.value, 'uint', count * lodCount).toReadOnly()
    const xformRead = storage(xform.value, 'mat4', count).toReadOnly()
    for (let k = 0; k < lodCount; k++) {
        const raw = idsRead.element(instanceIndex.add(uint(k * count)))
        const ghostNode = k === lodCount - 1 ? raw.shiftRight(uint(31)).toFloat() : null
        const mat = lodMaterial(s, material, k, {
            ghostNode,
            position: (own) =>
                Fn((builder) => {
                    const m = xformRead.element(raw.bitAnd(uint(GHOST_BIT - 1))).toVar()
                    if (builder.hasGeometryAttribute('normal')) {
                        normalLocal.assign(transformNormal(normalLocal, m))
                    }
                    // Static instances: last frame's position is this frame's (keeps motion vectors at zero).
                    if (builder.needsPreviousData()) {
                        positionPrevious.assign(m.mul(vec4(positionPrevious, 1)).xyz)
                    }
                    positionLocal.assign(m.mul(vec4(positionLocal, 1)).xyz)
                    return own ?? positionLocal
                })(),
        })
        // A view of the caller's geometry: setIndirect must not leak onto a geometry used elsewhere.
        const source = lods[k]
        const view = new THREE.BufferGeometry()
        view.name = `${batch.name}-lod${k}-indirect`
        if (source.index) view.setIndex(source.index)
        for (const key of Object.keys(source.attributes)) view.setAttribute(key, source.attributes[key])
        view.setIndirect(args, k * 20)
        const mesh = new THREE.Mesh(view, mat)
        mesh.count = count
        addLodMesh(batch, group, mesh, k)
    }
    batch.mode = 'compact'
}

// ---------------------------------------------------------------------------------------------------------------
// Path: cpu

function buildCpu(s, batch) {
    const { count, lods, material, group } = batch
    batch.cpuMeshes = []
    for (let k = 0; k < lods.length; k++) {
        // The tint is a nicety here; a material that cannot be cloned is used as it is.
        let mat = material
        try {
            mat = lodMaterial(s, material, k, {})
        } catch (error) {
            console.info(`[instancing] ${batch.name}: LOD tint unavailable (${error?.message ?? error})`)
        }
        const mesh = new THREE.InstancedMesh(lods[k], mat, count)
        mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
        // LOD 0 starts whole, the others empty: correct before the first cull.
        if (k === 0) mesh.instanceMatrix.array.set(batch.matrices)
        else mesh.count = 0
        mesh.instanceMatrix.addUpdateRange(0, mesh.count * 16)
        addLodMesh(batch, group, mesh, k)
        mesh.visible = mesh.count > 0
        batch.cpuMeshes.push(mesh)
    }
    batch.mode = 'cpu'
}

function cullCpu(s, batch) {
    const { count, matrices, cpuMeshes, visibleByLod } = batch
    const lodCount = cpuMeshes.length
    for (let k = 0; k < MAX_LODS; k++) visibleByLod[k] = 0
    for (let i = 0; i < count; i++) {
        const word = classify(s, batch, i)
        if (word === 0) continue
        const k = word - 1
        const out = cpuMeshes[k].instanceMatrix.array
        const to = visibleByLod[k] * 16
        const from = i * 16
        for (let e = 0; e < 16; e++) out[to + e] = matrices[from + e]
        visibleByLod[k]++
    }
    for (let k = 0; k < lodCount; k++) {
        const mesh = cpuMeshes[k]
        const attribute = mesh.instanceMatrix
        mesh.count = visibleByLod[k]
        mesh.visible = visibleByLod[k] > 0
        if (visibleByLod[k] === 0) continue
        // Only the packed head of the buffer is uploaded. three empties the list after every upload, and no list
        // means everything; the range object is ours, so nothing is allocated.
        const range = (mesh.userData.range ??= { start: 0, count: 0 })
        range.count = visibleByLod[k] * 16
        attribute.updateRanges.length = 0
        attribute.updateRanges.push(range)
        attribute.needsUpdate = true
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Batches

function addLodMesh(batch, group, mesh, k) {
    mesh.name = `${batch.name}-lod${k}`
    // We cull per instance; three must not cull the whole batch by its (unknown) bounds.
    mesh.frustumCulled = false
    mesh.castShadow = batch.castShadow
    mesh.receiveShadow = true
    group.add(mesh)
    batch.meshes.push(mesh)
}

/** Group flags three reads on meshes only: forward them, so `batch.castShadow = false` does what it says. */
function forwardToMeshes(group, key, initial) {
    let value = initial
    Object.defineProperty(group, key, {
        configurable: true,
        enumerable: true,
        get: () => value,
        set(next) {
            value = next
            for (const child of group.children) child[key] = next
        },
    })
}

function computeBounds(lods, matrices, count, radiusHint) {
    const geometry = lods[0]
    if (!geometry.boundingSphere) geometry.computeBoundingSphere()
    const sphere = geometry.boundingSphere
    const usable = sphere && Number.isFinite(sphere.radius) && sphere.radius > 0
    const localRadius = usable ? sphere.radius : (radiusHint ?? 1)
    const bound = new Float32Array(count * 4)
    for (let i = 0; i < count; i++) {
        scratchMatrix.fromArray(matrices, i * 16)
        if (usable) scratchCenter.copy(sphere.center).applyMatrix4(scratchMatrix)
        else scratchCenter.setFromMatrixPosition(scratchMatrix)
        bound[i * 4] = scratchCenter.x
        bound[i * 4 + 1] = scratchCenter.y
        bound[i * 4 + 2] = scratchCenter.z
        bound[i * 4 + 3] = localRadius * scratchMatrix.getMaxScaleOnAxis()
    }
    return bound
}

/** The batch of last resort: one InstancedMesh of the finest LOD, no culling. */
function plainBatch({ name, lods, material, matrices, castShadow = true }) {
    const count = Math.floor(matrices.length / 16)
    const mesh = new THREE.InstancedMesh(lods[0], material, count)
    mesh.name = name ?? 'batch'
    mesh.instanceMatrix.array.set(matrices.subarray(0, count * 16))
    mesh.castShadow = castShadow
    mesh.receiveShadow = true
    mesh.frustumCulled = false
    return mesh
}

function createBatch(spec) {
    const s = state
    const name = spec.name ?? `batch-${s.batches.length}`
    const lods = (spec.lods ?? []).filter(Boolean).slice(0, MAX_LODS)
    const count = Math.floor((spec.matrices?.length ?? 0) / 16)
    const group = new THREE.Group()
    group.name = name
    if (lods.length === 0 || count === 0 || !spec.material) return group

    const matrices = spec.matrices.slice(0, count * 16) // ours: the caller may reuse its array
    const byDistance = Array.isArray(spec.lodDistances) && spec.lodDistances.length > 0
    const switches = []
    for (let k = 0; k < lods.length - 1; k++) {
        const fallback = SIZE_SWITCH[Math.min(k, SIZE_SWITCH.length - 1)]
        const asked = byDistance ? spec.lodDistances[k] : fallback
        // Finite on purpose: the value is written into the kernel as a literal.
        switches.push(Number.isFinite(asked) ? asked : 1e30)
    }
    const batch = {
        name,
        group,
        lods,
        material: spec.material,
        matrices,
        count,
        bound: computeBounds(lods, matrices, count, spec.radius),
        byDistance,
        switches,
        farDistance: Number.isFinite(spec.farDistance) ? spec.farDistance : 1e9,
        castShadow: spec.castShadow ?? true,
        triangles: lods.map(triangleCount),
        meshes: [],
        kernels: [],
        cpuMeshes: null,
        wordAttribute: null,
        counterAttribute: null,
        visibleByLod: [0, 0, 0, 0],
        present: [0, 0, 0, 0],
        gated: false,
        mode: 'cpu',
    }

    const paths = []
    if (s.gpu && !s.gpuFailed) paths.push(spec.compact === true ? buildCompact : buildFlags)
    paths.push(buildCpu)
    let built = false
    for (const build of paths) {
        try {
            build(s, batch)
            built = true
            break
        } catch (error) {
            console.info(`[instancing] ${name}: ${build.name} failed, trying the next path`, error)
            for (const mesh of batch.meshes) group.remove(mesh)
            batch.meshes.length = 0
            batch.kernels = []
        }
    }
    if (!built) {
        const mesh = plainBatch({ ...spec, name: `${name}-plain`, lods, matrices })
        group.add(mesh)
        batch.meshes.push(mesh)
        batch.mode = 'plain'
    }

    forwardToMeshes(group, 'castShadow', batch.castShadow)
    forwardToMeshes(group, 'receiveShadow', true)
    group.userData.instancing = { mode: batch.mode, instances: count, lods: lods.length }

    s.batches.push(batch)
    for (const kernel of batch.kernels) s.kernels.push(kernel)
    s.dirty = true
    s.stats.instances += count
    s.stats.batches = s.batches.length
    return group
}

// ---------------------------------------------------------------------------------------------------------------
// Per frame

/** Read the camera into the cull uniforms (and their CPU copy). Returns true if anything changed. */
function readCamera(s, camera) {
    camera.updateMatrixWorld()
    const tanHalf = Math.tan((camera.fov * Math.PI) / 360)
    camera.getWorldDirection(scratchForward)
    scratchCenter.setFromMatrixPosition(camera.matrixWorld)

    // How far the view turned and moved since the last cull: the next frame may do the same again before it is
    // drawn, so the frustum opens by that much (plus a fixed 4 percent).
    let turn = 0
    let pad = 0
    if (s.hasLast) {
        turn = Math.acos(Math.min(1, Math.max(-1, scratchForward.dot(s.lastForward))))
        pad = Math.min(10, scratchCenter.distanceTo(s.lastPos) * 1.5)
    }
    s.lastForward.copy(scratchForward)
    s.lastPos.copy(scratchCenter)
    s.hasLast = true
    const widen = 1 / (1.04 + Math.min(1.5, turn * 2.2))

    scratchProjection.copy(camera.projectionMatrix)
    scratchProjection.elements[0] *= widen
    scratchProjection.elements[5] *= widen
    scratchMatrix.multiplyMatrices(scratchProjection, camera.matrixWorldInverse)
    scratchFrustum.setFromProjectionMatrix(scratchMatrix, camera.coordinateSystem, camera.reversedDepth)

    const invProj = tanHalf / Math.max(0.05, s.ctx.tier?.lodBias ?? 1)
    let changed = s.invProj !== invProj || s.pad !== pad || !s.camPos.equals(scratchCenter)
    for (let i = 0; i < 6; i++) {
        const plane = scratchFrustum.planes[i]
        const at = i * 4
        if (
            s.planes[at] !== plane.normal.x ||
            s.planes[at + 1] !== plane.normal.y ||
            s.planes[at + 2] !== plane.normal.z ||
            s.planes[at + 3] !== plane.constant
        ) {
            changed = true
        }
        s.planes[at] = plane.normal.x
        s.planes[at + 1] = plane.normal.y
        s.planes[at + 2] = plane.normal.z
        s.planes[at + 3] = plane.constant
        s.u.planes.array[i].set(plane.normal.x, plane.normal.y, plane.normal.z, plane.constant)
    }
    s.camPos.copy(scratchCenter)
    s.invProj = invProj
    s.pad = pad
    s.u.camPos.value.copy(scratchCenter)
    s.u.invProj.value = invProj
    s.u.pad.value = pad
    return changed
}

/**
 * Run every kernel (GPU batches) with the current cull state; when `changed`, also repack the CPU batches and
 * re-gate the small flag batches.
 */
function cullNow(s, changed) {
    if (s.kernels.length > 0 && !s.gpuFailed) {
        try {
            s.ctx.renderer.compute(s.kernels)
        } catch (error) {
            gpuFailed(s, error)
        }
    }
    if (!changed) return
    for (let b = 0; b < s.batches.length; b++) {
        const batch = s.batches[b]
        if (batch.mode === 'cpu') cullCpu(s, batch)
        else if (batch.gated) gateFlags(s, batch)
    }
}

/** The kernels threw: stop running them and draw every flag instance at LOD 0 from then on. */
function gpuFailed(s, error) {
    s.gpuFailed = true
    console.error('[instancing] GPU culling failed; drawing every instance', error)
    s.ctx.toast?.('GPU culling failed: drawing every instance.', 'warn')
    for (const batch of s.batches) {
        if (!batch.wordAttribute) continue
        batch.wordAttribute.array.fill(1)
        batch.wordAttribute.needsUpdate = true
        if (batch.gated) gateFlags(s, batch)
    }
}

function refreshStats(s) {
    const stats = s.stats
    let visible = 0
    let triangles = 0
    let unculled = 0
    for (let k = 0; k < MAX_LODS; k++) stats.perLod[k] = 0
    for (let b = 0; b < s.batches.length; b++) {
        const batch = s.batches[b]
        const byLod = batch.visibleByLod
        if (batch.mode !== 'cpu') {
            // The CPU path counted while it packed; the GPU paths get the same test run here, counts only.
            for (let k = 0; k < MAX_LODS; k++) byLod[k] = 0
            const lastLod = batch.lods.length - 1
            for (let i = 0; i < batch.count; i++) {
                const word = batch.mode === 'plain' || s.gpuFailed ? 1 : classify(s, batch, i)
                if (word > 0) byLod[Math.min(word - 1, lastLod)]++
            }
        }
        for (let k = 0; k < batch.lods.length; k++) {
            visible += byLod[k]
            triangles += byLod[k] * batch.triangles[k]
            stats.perLod[k] += byLod[k]
        }
        unculled += batch.count * batch.triangles[0]
    }
    stats.visible = visible
    stats.trianglesSubmitted = triangles
    stats.trianglesUnculled = unculled
    stats.frozen = s.frozen
    stats.bypass = s.bypass
    stats.mode = s.gpu && !s.gpuFailed ? 'gpu' : 'cpu'
}

function applyBypass(s) {
    s.bypass = s.userBypass || !s.enabled
    s.u.bypass.value = s.bypass ? 1 : 0
    s.dirty = true
}

/**
 * Read the GPU's answer back and compare it with the CPU reference (tests and the preview harness; never per
 * frame). Resolves to { gpuVisible, cpuVisible, mismatched, checked } over every GPU batch.
 */
async function verify(s) {
    const result = { gpuVisible: 0, cpuVisible: 0, mismatched: 0, checked: 0 }
    for (const batch of s.batches) {
        if (batch.mode === 'flags') {
            const words = new Uint32Array(await s.ctx.renderer.getArrayBufferAsync(batch.wordAttribute))
            for (let i = 0; i < batch.count; i++) {
                const gpu = words[i] === GHOST_WORD ? 0 : words[i]
                const cpu = classify(s, batch, i)
                if (gpu > 0) result.gpuVisible++
                if (cpu > 0) result.cpuVisible++
                if (gpu !== cpu) result.mismatched++
            }
            result.checked += batch.count
        } else if (batch.mode === 'compact') {
            const counters = new Uint32Array(await s.ctx.renderer.getArrayBufferAsync(batch.counterAttribute))
            const lastLod = batch.lods.length - 1
            const cpuByLod = [0, 0, 0, 0]
            let cpuCulled = 0
            for (let i = 0; i < batch.count; i++) {
                const word = classify(s, batch, i)
                if (word > 0) cpuByLod[word - 1]++
                else cpuCulled++
            }
            if (s.ghosts) cpuByLod[lastLod] += cpuCulled
            for (let k = 0; k <= lastLod; k++) {
                result.gpuVisible += counters[k]
                result.cpuVisible += cpuByLod[k]
                result.mismatched += Math.abs(counters[k] - cpuByLod[k])
            }
            result.checked += batch.count
        }
    }
    return result
}

export const feature = {
    id: 'instancing',
    label: 'GPU-driven instancing',
    describe:
        'A compute pass frustum-culls every instance and picks its LOD by projected size; ' +
        'off draws every instance at full detail',

    async init(ctx) {
        state = createState(ctx)
        const s = state
        ctx.api.instancing = {
            createBatch(spec) {
                try {
                    return createBatch(spec)
                } catch (error) {
                    console.error(`[instancing] createBatch(${spec?.name}) failed; drawing it plainly`, error)
                    return plainBatch(spec)
                }
            },
            /** Draw every instance at LOD 0 (the static shadow map refresh). Takes effect at once. */
            setBypass(on) {
                s.userBypass = on === true
                applyBypass(s)
                cullNow(s, true)
            },
            /** Freeze the cull frustum and LOD origin at the current camera, so a free camera can inspect them. */
            freeze(on) {
                if (on === true && !s.frozen) {
                    readCamera(s, ctx.camera)
                    s.dirty = true
                }
                s.frozen = on === true
                s.hasLast = false
            },
            /** X-ray: tint 0..1 colors instances by LOD; ghosts draws culled instances in slate (GPU paths). */
            setDebug(tint, ghosts = false) {
                s.u.tint.value = Math.min(1, Math.max(0, Number(tint) || 0))
                s.ghosts = ghosts === true
                s.u.ghosts.value = s.ghosts ? 1 : 0
                s.dirty = true
            },
            /** Cull against this camera right now (for a caller that moves the camera after our update). */
            cullNow(camera = ctx.camera) {
                const changed = !s.frozen && readCamera(s, camera)
                cullNow(s, changed || s.dirty)
            },
            verify: () => verify(s),
            lodTints: LOD_TINTS,
            stats: s.stats,
        }
    },

    update(ctx) {
        const s = state
        if (!s || s.batches.length === 0) return
        const moved = s.frozen ? false : readCamera(s, ctx.camera)
        // The kernels are cheap enough to run every frame; the CPU work happens only when something changed.
        cullNow(s, moved || s.dirty)
        if (s.dirty || ctx.time.frame % STATS_EVERY === 0) refreshStats(s)
        s.dirty = false
    },

    /** X-ray toggle: off is the world without the technique, every instance drawn at LOD 0. */
    setEnabled(on) {
        if (!state) return
        state.enabled = on === true
        applyBypass(state)
    },
}
