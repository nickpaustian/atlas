import * as THREE from "three"
import { CLAIMED, type ResidencyOwner } from "@nickpaustian/tethys"
import type AtlasPool from "./AtlasPool.js"
import PageCache from "./PageCache.js"
import PageTable from "./PageTable.js"
import type TileScheduler from "./TileScheduler.js"
import type { LoadedPage } from "./TileScheduler.js"
import {
  pageKey,
  pageLevel,
  pageX,
  pageY,
  rootKey,
  type PageKey,
  type TileManifest,
  type TileSource,
} from "./TileSource.js"

// Material slots a channel can feed; the name doubles as the material property
export type ChannelName =
  | "map"
  | "normalMap"
  | "roughnessMap"
  | "metalnessMap"
  | "aoMap"
  | "emissiveMap"
  | "specularMap"
  // Occlusion, roughness and metalness packed in r, g and b (glTF's layout), feeding aoMap,
  // roughnessMap and metalnessMap from one lookup
  | "ormMap"

export interface ChannelOptions {
  source: TileSource
  // Cap on the finest texels this channel will ever stream (e.g. 1024 keeps a 4k map at 1k)
  maxSize?: number
  // This channel's atlas, overriding the virtual texture's atlasSize; ignored with an atlas pool
  atlasSize?: number
  colorSpace?: THREE.ColorSpace
}

export interface ChannelStats {
  name: ChannelName
  resident: number
  capacity: number
  uploads: number
  dropped: number
  minLevel: number
  offset: number
  atlasSize: number
  // Levels the budget adds to the lod bias for this channel's atlas
  lodBias: number
  // The channel's own: its page table, and its atlas when the atlas is not shared
  memoryBytes: number
}

export interface ChannelSharing {
  atlasPool?: AtlasPool
  budget?: boolean
}

const srgbChannels: ChannelName[] = ["map", "emissiveMap"]
// Milliseconds a downloaded tile may wait for a slot another texture is still yielding, before
// it is dropped and asked for again later
const LAND_WAIT_MS = 1000

const fallbacks: Record<ChannelName, THREE.Vector4> = {
  map: new THREE.Vector4(0.5, 0.5, 0.5, 1),
  emissiveMap: new THREE.Vector4(0, 0, 0, 1),
  normalMap: new THREE.Vector4(0.5, 0.5, 1, 1),
  roughnessMap: new THREE.Vector4(1, 1, 1, 1),
  metalnessMap: new THREE.Vector4(1, 1, 1, 1),
  aoMap: new THREE.Vector4(1, 1, 1, 1),
  specularMap: new THREE.Vector4(1, 1, 1, 1),
  ormMap: new THREE.Vector4(1, 1, 0, 1),
}

// One streamed map. All channels share the reference channel's UV space and feedback; this
// one may be smaller (offset levels coarser) and may be capped (minLevel) on top of that. Its
// tiles live in a PageCache, its own or one shared through an AtlasPool, where it is one owner
// among the channels of other textures.
export default class AtlasChannel {
  public readonly name: ChannelName
  public readonly source: TileSource
  public readonly manifest: TileManifest
  public readonly cache: PageCache
  public readonly pageTable: PageTable
  // Downloaded tiles waiting for a slot, filled by the scheduler
  public readonly loaded: LoadedPage[] = []
  // The priority each page not resident was last wanted at, which it claims a slot with when it
  // lands; restated every feedback pass
  public readonly wantedAt: Map<PageKey, number> = new Map()
  public readonly uniforms: Record<string, THREE.IUniform>
  // How many levels coarser than the reference this channel's level 0 is
  public readonly offset: number
  // Milliseconds a landed page dissolves in over the page it replaced; may be changed live
  public fadeMs: number = 250
  // Cap from maxSize: the finest level this channel ever streams
  private readonly capLevel: number
  private detailCapLevels: number = 0
  public readonly maxLevel: number
  public readonly root: PageKey

  private totalUploads: number = 0
  private totalDropped: number = 0
  private readonly ownsCache: boolean
  private readonly owner: ResidencyOwner
  // The atlas slot each of this channel's resident pages is in, and the reverse
  private slotOf: Map<PageKey, number> = new Map()
  private keyOf: Map<number, PageKey> = new Map()
  private readonly refreshTable = (): void => {
    this.pageTable.update(performance.now(), this.fadeMs)
  }

  constructor(
    name: ChannelName,
    { source, maxSize, colorSpace, atlasSize }: ChannelOptions,
    reference: TileManifest,
    defaultAtlasSize: number,
    { atlasPool, budget }: ChannelSharing = {}
  ) {
    this.name = name
    this.source = source
    this.manifest = source.manifest
    const m = this.manifest

    if (m.tileSize !== reference.tileSize || m.border !== reference.border) {
      throw new Error(`Atlas: channel ${name} must use the reference tile size and border`)
    }
    const ratio = reference.cols / m.cols
    this.offset = Math.log2(ratio)
    if (!Number.isInteger(this.offset) || this.offset < 0 || reference.rows / m.rows !== ratio) {
      throw new Error(
        `Atlas: channel ${name} page grid (${m.cols}x${m.rows}) must be the reference grid (${reference.cols}x${reference.rows}) halved a whole number of times`
      )
    }

    this.maxLevel = m.levels - 1
    const cap = maxSize ? Math.ceil(Math.log2(Math.max(1, m.width / maxSize))) : 0
    this.capLevel = THREE.MathUtils.clamp(cap, 0, this.maxLevel)
    this.root = rootKey(m)

    const space = colorSpace ?? (srgbChannels.includes(name) ? THREE.SRGBColorSpace : THREE.NoColorSpace)
    this.ownsCache = !atlasPool
    this.cache = atlasPool
      ? atlasPool.cacheFor(m.tileSize, m.border, space)
      : new PageCache({ tileSize: m.tileSize, border: m.border, atlasSize: atlasSize ?? defaultAtlasSize, colorSpace: space, budget })
    this.owner = {
      pinned: (slot) => this.keyOf.get(slot) === this.root,
      evict: (slot) => {
        const key = this.keyOf.get(slot)
        if (key === undefined) return
        this.keyOf.delete(slot)
        this.slotOf.delete(key)
        this.pageTable.setEvicted(key)
        this.cache.markStale(this.refreshTable)
      },
      // Another texture claimed the slot: the tile dissolves into the one beneath before it goes
      yield: (slot) => {
        const key = this.keyOf.get(slot)
        if (key !== undefined) this.pageTable.setLeaving(key, performance.now())
      },
    }
    this.cache.residency.join(this.owner)
    this.pageTable = new PageTable(m, this.cache.slotsPerRow)

    this.uniforms = {
      [`atlas_${name}_cache`]: { value: this.cache.texture },
      [`atlas_${name}_pageTable`]: { value: this.pageTable.texture },
      [`atlas_${name}_grid`]: { value: new THREE.Vector2(m.cols, m.rows) },
      [`atlas_${name}_params`]: {
        value: new THREE.Vector4(this.maxLevel, this.minLevel, this.offset, 0),
      },
      [`atlas_${name}_cacheParams`]: {
        value: new THREE.Vector4(this.cache.slotSize, m.border, m.tileSize, this.cache.size),
      },
      [`atlas_${name}_fallback`]: { value: fallbacks[name].clone() },
    }
  }

  // Finest level requested or sampled: the maxSize cap plus the runtime detail cap
  public get minLevel(): number {
    return THREE.MathUtils.clamp(this.capLevel + this.detailCapLevels, 0, this.maxLevel)
  }

  // Levels held back from the finest at runtime, on top of maxSize. Finer pages already
  // resident stay resident and show again the moment the cap lifts.
  public set detailCap(levels: number) {
    this.detailCapLevels = Math.max(0, Math.floor(levels))
    ;(this.uniforms[`atlas_${this.name}_params`].value as THREE.Vector4).y = this.minLevel
  }

  public get detailCap(): number {
    return this.detailCapLevels
  }

  // The page of this channel that covers a page requested in reference terms
  public keyFor(referenceKey: PageKey): PageKey {
    const wanted = pageLevel(referenceKey) - this.offset
    const level = THREE.MathUtils.clamp(wanted, this.minLevel, this.maxLevel)
    const shift = level - wanted
    return pageKey(level, pageX(referenceKey) >> shift, pageY(referenceKey) >> shift)
  }

  // Level this page currently draws from (finest resident ancestor), or one past the
  // coarsest when nothing covers it yet
  public shownLevel(key: PageKey): number {
    const covering = this.pageTable.coveringKey(key)
    return covering === -1 ? this.maxLevel + 1 : pageLevel(covering)
  }

  // The page in an atlas slot, when this channel holds it; -1 when the slot is free or another's
  public slotKey(slot: number): PageKey | -1 {
    return this.keyOf.get(slot) ?? -1
  }

  // Keeps a resident page's slot from being taken for protectMs, except by another texture's
  // want worth more than `value`; a leaving page is not kept
  public touch(key: PageKey, now: number, value?: number): void {
    if (this.pageTable.isLeaving(key)) return
    const slot = this.slotOf.get(key)
    if (slot !== undefined) this.cache.residency.touch(slot, now, value)
  }

  // Posts what this channel wants to its atlas, to be ranked with every other channel sharing
  // it when the atlas settles; returns what the last settle granted it
  public post<T extends { priority: number }>(wanted: T[], pending: number, now: number): T[] {
    return this.cache.residency.post(this.owner, wanted, pending, now)
  }

  // Moves downloaded tiles into slots, at most `budget` this frame and at least one, stopping
  // past `deadline`; a tile still wanted whose slot is being yielded by another texture waits
  // up to LAND_WAIT_MS; re-uploads the page table if residency changed or a page is still fading
  public uploadLoaded(
    renderer: THREE.WebGLRenderer,
    scheduler: TileScheduler,
    frame: number,
    budget: number,
    now: number = performance.now(),
    deadline: number = Infinity
  ): number {
    let uploads = 0
    // A tile waiting for a slot being yielded stays queued without holding up the ones behind
    // it, each of which may claim a slot of its own, so swaps run side by side
    const waiting: LoadedPage[] = []
    for (const page of this.loaded.splice(0)) {
      if (uploads >= budget || (uploads > 0 && performance.now() >= deadline)) {
        waiting.push(page)
        continue
      }
      const { key, image, at = now } = page
      if (this.slotOf.has(key)) {
        scheduler.taken(this, key)
        image.close()
        this.touch(key, now)
        continue
      }
      const wanted = this.wantedAt.has(key)
      const slot = this.cache.residency.allocate(this.owner, now, key === this.root ? Infinity : this.wantedAt.get(key) ?? 0, wanted && !page.claimed)
      if (slot === CLAIMED) {
        page.claimed = true
        waiting.push(page)
        continue
      }
      if (slot === -1 && wanted && now - at < LAND_WAIT_MS) {
        waiting.push(page)
        continue
      }
      scheduler.taken(this, key)
      if (slot === -1) {
        image.close()
        scheduler.dropped(this, key, frame)
        this.totalDropped++
        continue
      }
      this.slotOf.set(key, slot)
      this.keyOf.set(slot, key)
      this.cache.upload(renderer, slot, image)
      this.pageTable.setResident(key, slot, now)
      image.close()
      uploads++
      this.totalUploads++
    }
    this.loaded.push(...waiting)
    this.pageTable.update(now, this.fadeMs)
    this.cache.refreshStale()
    return uploads
  }

  public get stats(): ChannelStats {
    return {
      name: this.name,
      resident: this.pageTable.residentCount,
      capacity: this.cache.capacity,
      uploads: this.totalUploads,
      dropped: this.totalDropped,
      minLevel: this.minLevel,
      offset: this.offset,
      atlasSize: this.cache.size,
      lodBias: this.cache.lodBias,
      memoryBytes: (this.ownsCache ? this.cache.memoryBytes : 0) + this.pageTable.memoryBytes,
    }
  }

  public dispose(): void {
    this.loaded.forEach((page) => page.image.close())
    this.loaded.length = 0
    this.pageTable.dispose()
    this.cache.residency.release(this.owner)
    this.slotOf.clear()
    this.keyOf.clear()
    if (this.ownsCache) this.cache.dispose()
  }
}
