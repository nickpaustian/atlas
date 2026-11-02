import { describe, it, expect } from "vitest"
import * as THREE from "three"
import FeedbackPass from "../FeedbackPass.js"
import { pageKey, type TileManifest } from "../TileSource.js"

const manifest: TileManifest = { width: 1024, height: 1024, contentWidth: 1024, contentHeight: 1024, tileSize: 256, border: 4, cols: 4, rows: 4, levels: 3, format: "webp" }
const uniforms = { atlasVirtualSize: { value: null }, atlasPageGrid: { value: null }, atlasMaxLevel: { value: 2 }, atlasFlipV: { value: 1 }, atlasLodBias: { value: 0 } }

// A pass whose readback the test writes: each pixel names a page (x, y, level) and a member, or nothing
const pass = (jitter: boolean, members = 1) => {
  const f = new FeedbackPass({ jitter })
  const joined = Array.from({ length: members }, () => f.join(manifest, uniforms, new Set()))
  const internals = f as unknown as { buffer: Uint8Array; width: number; height: number; decode(): void }
  internals.width = 4
  internals.height = 1
  const readAll = (...pixels: Array<[number, number, number, number?] | null>) => {
    internals.buffer = new Uint8Array(16)
    pixels.forEach((p, i) => p && internals.buffer.set([p[0], p[1], p[2], p[3] ?? joined[0].id], i * 4))
    internals.decode()
    return joined.map((m) => new Set(f.take(m)!.keys()))
  }
  const read = (...pixels: Array<[number, number, number, number?] | null>) => readAll(...pixels)[0]
  return { f, read, readAll, joined }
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

  it("reports a pass rendered for a forecast view apart, with its tag, leaving the current view's pages as they were", () => {
    const { f, read, joined } = pass(true)
    const now = pageKey(0, 1, 2), ahead = pageKey(1, 0, 0)
    expect(read([1, 2, 0], null, null, null)).toEqual(new Set([now]))
    const internals = f as unknown as { buffer: Uint8Array; decode(view?: unknown): void }
    internals.buffer = new Uint8Array(16)
    internals.buffer.set([0, 0, 1, joined[0].id], 4)
    internals.decode({ turn: 0 })
    expect(f.take(joined[0])).toBeNull()
    const taken = f.takeForecast(joined[0])!
    expect(taken.view).toEqual({ turn: 0 })
    expect(new Set(taken.pages.keys())).toEqual(new Set([ahead]))
    expect(f.takeForecast(joined[0])).toBeNull()
    // The next current pass still reports what the jitter cycle saw, and nothing of the forecast's
    expect(read(null, null, null, null)).toEqual(new Set([now]))
  })

  it("reports only the last pass with jitter off", () => {
    const { read } = pass(false)
    read([1, 2, 0], null, null, null)
    expect(read(null, [0, 0, 1], null, null)).toEqual(new Set([pageKey(1, 0, 0)]))
  })

  it("splits one readback between its members by the id each drew, and hands each its pages once", () => {
    const { f, readAll, joined } = pass(false, 2)
    const [a, b] = joined
    expect(a.id).not.toBe(b.id)
    const [forA, forB] = readAll([1, 2, 0, a.id], [0, 0, 1, b.id], [3, 3, 0, b.id], null)
    expect(forA).toEqual(new Set([pageKey(0, 1, 2)]))
    expect(forB).toEqual(new Set([pageKey(1, 0, 0), pageKey(0, 3, 3)]))
    expect(f.take(a)).toBeNull()
    // A member that leaves frees its id for the next to join
    f.leave(a)
    expect(f.join(manifest, uniforms, new Set()).id).toBe(a.id)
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
