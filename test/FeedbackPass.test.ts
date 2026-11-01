import { describe, it, expect } from "vitest"
import * as THREE from "three"
import FeedbackPass from "../FeedbackPass.js"
import { pageKey, type TileManifest } from "../TileSource.js"

const manifest: TileManifest = { width: 1024, height: 1024, contentWidth: 1024, contentHeight: 1024, tileSize: 256, border: 4, cols: 4, rows: 4, levels: 3, format: "webp" }
const uniforms = { atlasVirtualSize: { value: null }, atlasPageGrid: { value: null }, atlasMaxLevel: { value: 2 }, atlasFlipV: { value: 1 }, atlasLodBias: { value: 0 } }

// A pass whose readback the test writes: each pixel names a page (x, y, level) or nothing
const pass = (jitter: boolean) => {
  const f = new FeedbackPass(manifest, uniforms, { jitter })
  const internals = f as unknown as { buffer: Uint8Array; width: number; height: number; decode(): Map<number, { pixels: number }> }
  internals.width = 4
  internals.height = 1
  const read = (...pages: Array<[number, number, number] | null>) => {
    internals.buffer = new Uint8Array(16)
    pages.forEach((p, i) => p && internals.buffer.set([p[0], p[1], p[2], 255], i * 4))
    return new Set(internals.decode().keys())
  }
  return { f, read }
}

describe("FeedbackPass", () => {
  it("reports what any of the last eight jittered passes saw, and forgets a page once a whole cycle misses it", () => {
    const { read } = pass(true)
    const a = pageKey(0, 1, 2), b = pageKey(1, 0, 0)
    expect(read([1, 2, 0], null, null, null)).toEqual(new Set([a]))
    expect(read(null, [0, 0, 1], null, null)).toEqual(new Set([a, b]))
    for (let i = 0; i < 6; i++) expect(read(null, null, null, null).has(a)).toBe(true)
    expect(read(null, null, null, null)).toEqual(new Set([b]))
    expect(read(null, null, null, null)).toEqual(new Set())
  })

  it("reports only the last pass with jitter off", () => {
    const { read } = pass(false)
    read([1, 2, 0], null, null, null)
    expect(read(null, [0, 0, 1], null, null)).toEqual(new Set([pageKey(1, 0, 0)]))
  })

  it("shifts the projection by a fraction of a feedback pixel and puts it back", () => {
    const { f } = pass(true)
    const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 10)
    const before = camera.projectionMatrix.clone()
    const restore = (f as unknown as { shift(c: THREE.Camera, o: readonly [number, number]): () => void }).shift(camera, [0.25, -0.5])
    // A point on the axis moves a quarter of a pixel right and half a pixel down, of 4 by 1
    const p = new THREE.Vector3(0, 0, -5).applyMatrix4(camera.projectionMatrix)
    expect(p.x).toBeCloseTo((2 * 0.25) / 4)
    expect(p.y).toBeCloseTo((2 * -0.5) / 1)
    restore()
    expect(camera.projectionMatrix.equals(before)).toBe(true)
  })
})
