import * as THREE from "three"
import PageCache from "./PageCache.js"
import FeedbackPass from "./FeedbackPass.js"

export interface AtlasPoolOptions {
  // Largest each square atlas may be, in texels; one atlas per tile size, border and colour
  // space the textures use, so usually one for colour and one for data maps
  atlasSize?: number
  // Milliseconds a slot used by a texture's feedback stays safe from being taken
  protectMs?: number
  // When an atlas is full and tiles are still wanted, pick coarser pages on every texture in it
  budget?: boolean
  // Milliseconds a texture keeps a tile another has claimed, fading it out first. Default 300
  yieldMs?: number
  // The one feedback pass every texture in the pool draws into (in place of each texture's
  // feedbackScale, feedbackOccluders and feedbackJitter)
  feedbackScale?: number
  feedbackOccluders?: boolean
  feedbackJitter?: boolean
}

export interface AtlasPoolStats {
  caches: Array<{
    tileSize: number
    border: number
    colorSpace: THREE.ColorSpace
    channels: number
    capacity: number
    freeSlots: number
    lodBias: number
    memoryBytes: number
  }>
  memoryBytes: number
}

// The atlases a scene's virtual textures share, so they stream into one budget per format
// instead of each holding atlases of its own: a texture far away needs a tile or two, one up
// close takes what it needs from the same atlas. Atlases are made as the first channel needing
// each tile size, border and colour space joins, and live until the pool is disposed.
export default class AtlasPool {
  public readonly atlasSize: number
  private readonly protectMs: number | undefined
  private readonly budget: boolean | undefined
  private readonly yieldMs: number | undefined
  private readonly caches: PageCache[] = []
  private disposed: boolean = false
  // Shared by every texture in the pool, so they cost one render, readback and turn between them
  public readonly feedback: FeedbackPass

  constructor({ atlasSize = 4096, protectMs, budget, yieldMs, feedbackScale, feedbackOccluders, feedbackJitter }: AtlasPoolOptions = {}) {
    this.atlasSize = atlasSize
    this.protectMs = protectMs
    this.budget = budget
    this.yieldMs = yieldMs
    this.feedback = new FeedbackPass({ scale: feedbackScale, occluders: feedbackOccluders, jitter: feedbackJitter })
  }

  // The cache for tiles of this shape, made on first use
  public cacheFor(tileSize: number, border: number, colorSpace: THREE.ColorSpace): PageCache {
    if (this.disposed) throw new Error("Atlas: the atlas pool has been disposed")
    let cache = this.caches.find((c) => c.fits(tileSize, border, colorSpace))
    if (!cache) {
      cache = new PageCache({ tileSize, border, colorSpace, atlasSize: this.atlasSize, protectMs: this.protectMs, budget: this.budget, yieldMs: this.yieldMs })
      this.caches.push(cache)
    }
    return cache
  }

  public get stats(): AtlasPoolStats {
    const caches = this.caches.map((cache) => ({
      tileSize: cache.tileSize,
      border: cache.border,
      colorSpace: cache.colorSpace,
      channels: cache.residency.stats.owners,
      capacity: cache.capacity,
      freeSlots: cache.residency.vacantSlots,
      lodBias: cache.lodBias,
      memoryBytes: cache.memoryBytes,
    }))
    return { caches, memoryBytes: caches.reduce((n, c) => n + c.memoryBytes, 0) }
  }

  // Frees every atlas and the feedback pass (its pixel buffers given the renderer); dispose the
  // textures using them first
  public dispose(renderer?: THREE.WebGLRenderer): void {
    this.disposed = true
    for (const cache of this.caches) cache.dispose()
    this.caches.length = 0
    this.feedback.dispose(renderer)
  }
}
