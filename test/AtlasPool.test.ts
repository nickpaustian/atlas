import { describe, it, expect } from "vitest"
import * as THREE from "three"
import { AtlasChannel, AtlasPool, TileScheduler, pageKey, rootKey, type TileManifest, type TileSource } from "../index.js"

const manifest: TileManifest = { width: 1024, height: 1024, contentWidth: 1024, contentHeight: 1024, tileSize: 256, border: 4, cols: 4, rows: 4, levels: 3, format: "webp" }
const source: TileSource = { manifest, url: () => "" }
const renderer = {} as THREE.WebGLRenderer
const scheduler = new TileScheduler()
const image = () => ({ close: () => {} }) as ImageBitmap

// A channel of its own texture in the pool, whose uploads only record the slot
const channel = (pool: AtlasPool, name: "map" | "normalMap" = "map") => {
  const c = new AtlasChannel(name, { source }, manifest, 4096, { atlasPool: pool })
  c.cache.upload = () => {}
  return c
}
// One frame: post the wants, settle the atlas, and read back the grants
const decide = (c: AtlasChannel, wants: { priority: number }[], now: number) => {
  c.post(wants, 0, now)
  c.cache.residency.settle(now)
  return c.post([], 0, now)
}
const land = (c: AtlasChannel, keys: number[], now: number) => {
  c.loaded.push(...keys.map((key) => ({ key, image: image() })))
  return c.uploadLoaded(renderer, scheduler, 0, 100, now)
}

describe("AtlasPool", () => {
  it("gives textures with the same tiles one atlas per colour space", () => {
    const pool = new AtlasPool({ atlasSize: 1024 })
    const a = channel(pool)
    const b = channel(pool)
    const data = channel(pool, "normalMap")
    expect(a.cache).toBe(b.cache)
    expect(data.cache).not.toBe(a.cache)
    expect(pool.stats.caches.map((c) => c.channels)).toEqual([2, 1])
    expect(a.stats.memoryBytes).toBe(a.pageTable.memoryBytes)
    pool.dispose()
  })

  it("takes the least recently used slot from another texture, or a protected one worth less than the want, never its root, and frees a texture's slots when it goes", () => {
    // 1024 / 264 holds 3 x 3 slots
    const pool = new AtlasPool({ atlasSize: 1024, protectMs: 100 })
    const a = channel(pool)
    const b = channel(pool)
    expect(a.cache.capacity).toBe(9)
    const fine = [0, 1, 2, 3].flatMap((x) => [pageKey(0, x, 0), pageKey(0, x, 1)])
    expect(land(a, [rootKey(manifest), ...fine], 0)).toBe(9)
    expect(decide(a, [{ priority: 1 }], 50)).toEqual([])

    expect(land(b, [rootKey(manifest), pageKey(1, 0, 0)], 500)).toBe(2)
    expect(a.pageTable.isResident(rootKey(manifest))).toBe(true)
    expect(a.pageTable.residentCount).toBe(7)
    expect(b.pageTable.residentCount).toBe(2)
    // Both textures' pages in a recent cut: only a want worth more than 1.5 x a page of a's moves
    for (const key of [...a.pageTable.residentKeys()]) a.touch(key, 520, 10)
    expect(decide(b, [{ priority: 2 }, { priority: 1 }], 550)).toEqual([])
    expect(decide(b, [{ priority: 20 }, { priority: 2 }], 560)).toEqual([{ priority: 20 }])
    // Granted, but nothing of a's is given up until b's tile arrives and claims it; then it fades
    // out for yieldMs while b's waits in its queue, and takes the slot
    const leavingOf = () => [...a.pageTable.residentKeys()].filter((key) => a.pageTable.isLeaving(key))
    expect(leavingOf()).toHaveLength(0)
    b.wantedAt.set(pageKey(1, 1, 0), 20)
    expect(land(b, [pageKey(1, 1, 0)], 570)).toBe(0)
    const leaving = leavingOf()
    expect(leaving).toHaveLength(1)
    expect(b.loaded).toHaveLength(1)
    expect(a.pageTable.residentCount).toBe(7)
    expect(land(b, [], 870)).toBe(1)
    expect(a.pageTable.residentCount).toBe(6)
    expect(a.pageTable.isResident(leaving[0])).toBe(false)
    expect(a.pageTable.isResident(rootKey(manifest))).toBe(true)

    a.dispose()
    expect(pool.stats.caches[0]).toMatchObject({ channels: 1, freeSlots: 6 })
    expect(decide(b, [{ priority: 2 }, { priority: 1 }], 600)).toHaveLength(2)
    b.dispose()
    pool.dispose()
  })

  it("rebuilds the page table of a texture whose slot another takes, without waiting for its own uploads", () => {
    const pool = new AtlasPool({ atlasSize: 1024, protectMs: 100 })
    const a = channel(pool)
    const b = channel(pool)
    const fine = [0, 1, 2, 3].flatMap((x) => [pageKey(0, x, 0), pageKey(0, x, 1)])
    expect(land(a, [rootKey(manifest), ...fine], 0)).toBe(9)
    // Past a's protection, b's tiles take a's least recently used slots
    expect(land(b, [rootKey(manifest), pageKey(1, 0, 0)], 500)).toBe(2)
    const taken = [...Array(a.cache.capacity).keys()].filter((slot) => b.slotKey(slot) !== -1)
    expect(taken).toHaveLength(2)
    // Every entry a's table names, at the level it holds, is a slot a still has
    const named: number[] = []
    a.pageTable.levels.forEach((level, index) => {
      for (let i = 0; i < level.data.length; i += 4) {
        if (level.data[i + 3] > 0 && level.data[i + 2] === index) named.push(level.data[i] + level.data[i + 1] * a.cache.slotsPerRow)
      }
    })
    expect(named.filter((slot) => taken.includes(slot))).toEqual([])
    a.dispose()
    b.dispose()
    pool.dispose()
  })
})
