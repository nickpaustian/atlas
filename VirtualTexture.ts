import * as THREE from "three"
import AtlasChannel, { type ChannelName, type ChannelOptions, type ChannelStats } from "./AtlasChannel.js"
import type AtlasPool from "./AtlasPool.js"
import FeedbackPass, { type FeedbackMember, type PageCoverage } from "./FeedbackPass.js"
import type { PoolClient } from "./pool.js"
import { forecastScale, type ViewForecast } from "@nickpaustian/tethys"
import TileScheduler, { type SchedulerOptions, type SchedulerStats } from "./TileScheduler.js"
import {
  applyVirtualTexture,
  packedSlots,
  prepareTriangleTint,
  removeVirtualTexture,
  type PatchableMaterial,
} from "./patchMaterial.js"

// 0 off, 1 per pixel, 2 per triangle (needs attach(mesh, { triangleTint: true }))
export type TintMode = 0 | 1 | 2

export interface AttachOptions {
  // Rebuild the geometry non-indexed with per-triangle centroid UVs so tint mode 2 works
  triangleTint?: boolean
}
import { pageLevel, parentKey, type PageKey, type TileManifest, type TileSource } from "./TileSource.js"

export type ChannelInput = TileSource | ChannelOptions

export interface VirtualTextureOptions {
  // Shorthand for channels: { map: source }
  source?: TileSource
  // One tile pyramid per material slot; all must share the UV space and tile size, each may be
  // smaller than the largest (the reference) by a power of two and may be capped with maxSize
  channels?: Partial<Record<ChannelName, ChannelInput>>
  // Largest each channel's square atlas may be, in texels (4096 holds 15x15 tiles of 256 + 4
  // border; 2048 holds 7x7). Lower it for low-end devices; channels can override it. Ignored
  // with an atlas pool
  atlasSize?: number
  // Atlases shared with other virtual textures, so they stream into one budget per format
  atlasPool?: AtlasPool
  // How much closeness to the screen centre counts in the slot budget. Screen coverage is the
  // main factor; position mostly breaks ties. 0 ignores position, 1 (default) makes a centre
  // page worth about 1.25 corner pages of the same size, 4 makes it worth about two
  centreBias?: number
  // Feedback renders at 1/scale of the viewport in each axis. With atlasPool, the pool's
  // feedback options apply instead of this and the next two
  feedbackScale?: number
  // Draw the scene's other opaque meshes into the feedback's depth first, so a texture hidden
  // behind them asks for nothing there. Default on
  feedbackOccluders?: boolean
  // Shift each feedback pass by a different fraction of a feedback pixel, reporting what the last
  // eight saw together, so surfaces smaller than a feedback pixel are not missed. Default on
  feedbackJitter?: boolean
  // Run the feedback pass every n frames
  feedbackInterval?: number
  // Views the host expects the camera to reach (@nickpaustian/tethys; the same forecast can drive
  // Theia): while there are any, every other feedback pass renders one of them in turn, and its
  // pages are asked for at forecastScale of their worth, below what the camera sees now
  forecast?: ViewForecast
  // Positive picks coarser pages
  lodBias?: number
  // Levels held back from the finest on every channel (1 halves the resolution). A runtime
  // knob for slow networks or weak devices; see the detailCap setter
  detailCap?: number
  // three textures put v = 0 at the image bottom; glTF geometry puts it at the top (false)
  flipV?: boolean
  // Tile uploads per frame per channel, to spread the cost
  uploadsPerFrame?: number
  // Milliseconds of main-thread time a frame may spend on uploads across the channels; at
  // least one tile lands a frame on each
  uploadBudgetMs?: number
  // Milliseconds a landed tile dissolves in over the page it replaced; 0 switches at once
  fadeMs?: number
  // When a channel's atlas is full and pages are still wanted, pick coarser pages (a lod bias
  // on top of `lodBias`, half a level at a time) until the cut fits, and ease back as room
  // returns; see the budgetLodBias stat. With an atlas pool this is the pool's
  budget?: boolean
  // Network: shared concurrency, abort grace and progress threshold, drop cooldown
  scheduler?: SchedulerOptions
  // A client of a shared fetch pool (@nickpaustian/tethys), when Atlas streams alongside other modules
  pool?: PoolClient
}

export interface VirtualTextureStats {
  frame: number
  resident: number
  capacity: number
  pending: number
  requested: number
  uploads: number
  failures: number
  channels: ChannelStats[]
  network: SchedulerStats
  memoryBytes: number
  detailCap: number
  // The budget's bias in levels, on top of the texture's own
  budgetLodBias: number
}

const isTileSource = (input: ChannelInput): input is TileSource => "manifest" in input

export default class VirtualTexture {
  public readonly channels: Map<ChannelName, AtlasChannel> = new Map()
  // The largest channel: its page grid is what feedback requests are expressed in
  public readonly reference: AtlasChannel
  public readonly manifest: TileManifest
  // The pass this texture's meshes draw into: the AtlasPool's when given one, shared with the
  // pool's other textures, otherwise its own
  public readonly feedback: FeedbackPass
  private readonly feedbackMember: FeedbackMember
  private readonly ownsFeedback: boolean
  public readonly scheduler: TileScheduler
  // Shared uniforms only; each channel carries its own
  public readonly uniforms: Record<string, THREE.IUniform>
  public readonly meshes: Set<THREE.Mesh> = new Set()
  private originalGeometry: WeakMap<THREE.Mesh, THREE.BufferGeometry> = new WeakMap()

  public feedbackInterval: number
  public uploadsPerFrame: number
  public uploadBudgetMs: number

  private frame: number = 0
  private feedbackFrame: number = -Infinity
  private pass: number = 0
  private lastRequested: number = 0
  public forecast: ViewForecast | null
  // The current view's pages from the last feedback, and each forecast view's with its worth
  private seenNow: Map<PageKey, PageCoverage> = new Map()
  private seenAhead: Array<{ pages: Map<PageKey, PageCoverage>; scale: number } | undefined> = []
  private feedbackRenders: number = 0
  private forecastTurn: number = 0
  private readonly forecastCamera = new THREE.PerspectiveCamera()
  private detailCapLevels: number = 0
  private centreBias: number
  private ownLodBias: number
  private budgetBias: number = 0

  constructor({
    source,
    channels = {},
    atlasSize = 4096,
    centreBias = 1,
    feedbackScale = 8,
    feedbackOccluders = true,
    feedbackJitter = true,
    feedbackInterval = 2,
    lodBias = 0,
    detailCap = 0,
    flipV = true,
    uploadsPerFrame = 8,
    uploadBudgetMs = 2,
    fadeMs = 250,
    budget = true,
    scheduler = {},
    pool,
    atlasPool,
    forecast,
  }: VirtualTextureOptions) {
    this.feedbackInterval = feedbackInterval
    this.forecast = forecast ?? null
    this.uploadsPerFrame = uploadsPerFrame
    this.uploadBudgetMs = uploadBudgetMs
    this.centreBias = centreBias
    this.ownLodBias = lodBias

    const inputs: Partial<Record<ChannelName, ChannelInput>> = { ...channels }
    if (source) inputs.map = source
    const entries = Object.entries(inputs) as [ChannelName, ChannelInput][]
    if (entries.length === 0) throw new Error("Atlas: a VirtualTexture needs at least one channel")
    const packed = packedSlots.filter((slot) => slot in inputs)
    if (inputs.ormMap && packed.length > 0) throw new Error(`Atlas: ormMap feeds ${packed.join(" and ")}, so it cannot stream alongside them`)

    const options = entries.map(([name, input]) => ({
      name,
      options: isTileSource(input) ? { source: input } : input,
    }))
    const reference = options.reduce((best, c) =>
      c.options.source.manifest.width > best.options.source.manifest.width ? c : best
    )
    this.manifest = reference.options.source.manifest

    for (const { name, options: channelOptions } of options) {
      const channel = new AtlasChannel(name, channelOptions, this.manifest, atlasSize, { atlasPool, budget })
      channel.fadeMs = fadeMs
      this.channels.set(name, channel)
    }
    this.reference = this.channels.get(reference.name)!

    this.uniforms = {
      atlasVirtualSize: { value: new THREE.Vector2(this.manifest.width, this.manifest.height) },
      atlasPageGrid: { value: new THREE.Vector2(this.manifest.cols, this.manifest.rows) },
      atlasMaxLevel: { value: this.manifest.levels - 1 },
      atlasLodBias: { value: lodBias },
      atlasFlipV: { value: flipV ? 1 : 0 },
      atlasDebugTint: { value: 0 },
    }

    this.ownsFeedback = !atlasPool
    this.feedback = atlasPool ? atlasPool.feedback : new FeedbackPass({ scale: feedbackScale, occluders: feedbackOccluders, jitter: feedbackJitter })
    this.feedbackMember = this.feedback.join(this.manifest, this.uniforms, this.meshes)
    this.scheduler = new TileScheduler(pool ? { ...scheduler, pool } : scheduler)
    this.detailCap = detailCap
  }

  // Levels held back from the finest on every channel, on top of each channel's maxSize.
  // Nothing finer is requested or sampled while it is set; finer pages already resident stay
  // and show again the moment it drops, so it can follow network speed or camera movement.
  public set detailCap(levels: number) {
    this.detailCapLevels = Math.max(0, Math.floor(levels))
    for (const channel of this.channels.values()) channel.detailCap = this.detailCapLevels
  }

  public get detailCap(): number {
    return this.detailCapLevels
  }

  //=========================
  // Convenience views of the reference channel
  //=========================

  public get cache() {
    return this.reference.cache
  }

  public get pageTable() {
    return this.reference.pageTable
  }

  public channel(name: ChannelName): AtlasChannel | undefined {
    return this.channels.get(name)
  }

  //=========================
  // Meshes
  //=========================

  public attach(mesh: THREE.Mesh, { triangleTint = false }: AttachOptions = {}): void {
    this.meshes.add(mesh)
    if (triangleTint) {
      const original = mesh.geometry
      const flat = prepareTriangleTint(original)
      if (flat !== original) {
        this.originalGeometry.set(mesh, original)
        mesh.geometry = flat
      }
    }
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
    materials.forEach((material) =>
      applyVirtualTexture(material as PatchableMaterial, this.channels.values(), this.uniforms, {
        triangleTint,
      })
    )
  }

  public detach(mesh: THREE.Mesh): void {
    this.meshes.delete(mesh)
    const original = this.originalGeometry.get(mesh)
    if (original) {
      mesh.geometry.dispose()
      mesh.geometry = original
      this.originalGeometry.delete(mesh)
    }
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
    materials.forEach((material) =>
      removeVirtualTexture(material as PatchableMaterial, this.channels.values())
    )
  }

  // The texture's own bias; what is drawn and requested with adds the budget's
  public set lodBias(bias: number) {
    this.ownLodBias = bias
    this.applyLodBias()
  }

  public get lodBias(): number {
    return this.ownLodBias
  }

  // The budget's bias in levels, on top of the texture's own: the largest of its atlases'
  public get budgetLodBias(): number {
    return this.budgetBias
  }

  // Whether the atlases' budget picks coarser pages when they are full; shared atlases' setting
  // is every texture's in them
  public get budget(): boolean {
    return this.reference.cache.residency.budget
  }

  public set budget(on: boolean) {
    for (const channel of this.channels.values()) channel.cache.residency.budget = on
  }

  private applyLodBias(): void {
    const bias = this.ownLodBias + this.budgetBias
    this.uniforms.atlasLodBias.value = bias
    this.feedback.setLodBias(this.feedbackMember, bias)
  }

  // Milliseconds a landed tile dissolves in over the page it replaced, on every channel
  public set fadeMs(ms: number) {
    for (const channel of this.channels.values()) channel.fadeMs = ms
  }

  public get fadeMs(): number {
    return this.reference.fadeMs
  }

  // Tints the map channel by the level drawn from (green finest, red coarsest):
  // 1 per pixel, 2 flat per triangle (meshes attached with triangleTint), 0 off
  public set debugTint(mode: TintMode | boolean) {
    this.uniforms.atlasDebugTint.value = typeof mode === "boolean" ? (mode ? 1 : 0) : mode
  }

  public get debugTint(): TintMode {
    return this.uniforms.atlasDebugTint.value as TintMode
  }

  public cycleDebugTint(): TintMode {
    this.debugTint = ((this.debugTint + 1) % 3) as TintMode
    return this.debugTint
  }

  // UV rect of the real image inside the padded virtual texture (three convention, v up)
  public get contentUvRect(): { u0: number; v0: number; u1: number; v1: number } {
    const { width, height, contentWidth, contentHeight } = this.manifest
    return { u0: 0, v0: 1 - contentHeight / height, u1: contentWidth / width, v1: 1 }
  }

  //=========================
  // Frame loop
  //=========================

  public update(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera): void {
    this.frame++
    for (const channel of this.channels.values()) {
      channel.cache.initialise(renderer)
      if (!channel.pageTable.isResident(channel.root) && !this.scheduler.has(channel, channel.root)) {
        this.scheduler.want(channel, channel.root, Infinity, true, this.pass)
      }
    }

    // The readback of an earlier feedback render is collected once the GPU has finished it; a
    // new one starts feedbackInterval frames after the last when none is in flight
    // (a pass shared through an AtlasPool decodes for every texture at its first collect)
    this.feedback.collect(renderer)
    this.takeFeedback()
    const views = this.forecast?.views(performance.now()) ?? []
    const count = Math.min(views.length, MAX_FORECAST_VIEWS)
    this.seenAhead.length = count
    if (this.meshes.size > 0 && this.frame - this.feedbackFrame >= this.feedbackInterval && !this.feedback.inFlight) {
      // Every other pass is for a forecast view while there are any. Not rendered when another
      // pass had the frame's turn: asked again next frame
      const ahead = count > 0 && this.feedbackRenders % 2 === 1
      const turn = ahead ? this.forecastTurn % count : -1
      const rendered = ahead
        ? this.feedback.render(renderer, scene, this.placeForecastCamera(views[turn]), { turn, scale: forecastScale(views[turn]) })
        : this.feedback.render(renderer, scene, camera)
      if (rendered) {
        this.feedbackFrame = this.frame
        this.feedbackRenders++
        if (ahead) this.forecastTurn++
      }
      this.takeFeedback()
    }

    // Each upload reads a tile's pixels and writes them, a fraction of a millisecond; a burst
    // after a zoom is spread over frames by the budget
    const now = performance.now()
    const deadline = now + this.uploadBudgetMs
    for (const channel of this.channels.values()) {
      channel.uploadLoaded(renderer, this.scheduler, this.frame, this.uploadsPerFrame, now, deadline)
    }

    let bias = 0
    for (const channel of this.channels.values()) bias = Math.max(bias, channel.cache.lodBias)
    if (bias !== this.budgetBias) {
      this.budgetBias = bias
      this.applyLodBias()
    }
  }

  // Wanted pages arrive in reference terms with their screen coverage and position. Each
  // page and its ancestors is mapped into every channel; what is resident gets touched, the
  // rest is ranked by coverage, the quality gap it would close and closeness to the screen
  // centre, and only as many as the channel's atlas can take are asked for, ranked with the
  // other textures sharing it when the atlas settles, a feedback pass later. Whatever does not
  // make the cut simply keeps drawing from its resident ancestor, so with a small atlas the
  // finest level appears at the centre and fades to coarser levels toward the edges.
  // Whatever the feedback has decoded since: the current view's pages, or a forecast view's
  private takeFeedback(): void {
    let changed = false
    const now = this.feedback.take(this.feedbackMember)
    if (now) {
      this.seenNow = now
      changed = true
    }
    const ahead = this.feedback.takeForecast(this.feedbackMember)
    if (ahead) {
      const { turn, scale } = ahead.view as { turn: number; scale: number }
      if (turn < this.seenAhead.length) this.seenAhead[turn] = { pages: ahead.pages, scale }
      changed = true
    }
    if (changed) this.collectRequests()
  }

  // A camera where a forecast view puts it
  private placeForecastCamera(view: ForecastViewLike): THREE.PerspectiveCamera {
    const camera = this.forecastCamera
    camera.matrixWorld.fromArray(view.matrixWorld.elements as number[])
    camera.matrixWorld.decompose(camera.position, camera.quaternion, camera.scale)
    camera.updateMatrixWorld(true)
    camera.projectionMatrix.fromArray(view.projectionMatrix.elements as number[])
    camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert()
    return camera
  }

  // Requests from what the current view sees and, at their worth, what the forecast views would
  private collectRequests(): void {
    this.pass++
    this.lastRequested = this.seenNow.size
    const maxLevel = this.manifest.levels - 1

    // Ancestors accumulate the coverage, and the coverage-weighted position, of every wanted
    // page beneath them
    const reference = new Map<PageKey, Demand>()
    const add = (pages: Map<PageKey, PageCoverage>, scale: number) => {
      for (const [key, coverage] of pages) {
        let current: PageKey = key
        let direct = true
        while (true) {
          accumulate(reference, current, coverage.pixels * scale, coverage.x, coverage.y, direct)
          if (pageLevel(current) >= maxLevel) break
          current = parentKey(current)
          direct = false
        }
      }
    }
    add(this.seenNow, 1)
    for (const ahead of this.seenAhead) if (ahead) add(ahead.pages, ahead.scale)

    const now = performance.now()
    for (const channel of this.channels.values()) {
      const wants = new Map<PageKey, Demand>()
      for (const [key, entry] of reference) {
        accumulate(wants, channel.keyFor(key), entry.coverage, entry.x, entry.y, entry.direct)
      }

      const candidates: Array<{ key: PageKey; priority: number; direct: boolean }> = []
      let pendingHere = 0
      channel.wantedAt.clear()
      for (const [key, entry] of wants) {
        // A resident page is worth what it would be asked for again with, a level's gap once gone
        if (channel.pageTable.isResident(key)) {
          channel.touch(key, now, entry.coverage * 4 * this.centreWeight(entry))
          continue
        }
        const gap = channel.shownLevel(key) - pageLevel(key)
        const priority = entry.coverage * (1 + gap) * (1 + gap) * this.centreWeight(entry)
        channel.wantedAt.set(key, priority)
        if (this.scheduler.has(channel, key)) {
          this.scheduler.want(channel, key, priority, entry.direct, this.pass)
          pendingHere++
        } else if (this.scheduler.canRequest(channel, key, this.frame)) {
          candidates.push({ key, priority, direct: entry.direct })
        }
      }

      // Granted at the atlas's last settle, as far as still wanted and not on its way
      const askable = new Map(candidates.map((candidate) => [candidate.key, candidate]))
      for (const { key } of channel.post(candidates, pendingHere, now)) {
        const candidate = askable.get(key)
        if (candidate) this.scheduler.want(channel, key, candidate.priority, candidate.direct, this.pass)
      }
    }

    this.scheduler.endPass(this.pass)
  }

  // 1 at the centre falling to 1 / (1 + 0.25 · centreBias) at the corners
  private centreWeight(entry: Demand): number {
    if (this.centreBias <= 0) return 1
    const distance = Math.min(1, Math.hypot(entry.x, entry.y) / Math.SQRT2)
    return 1 / (1 + this.centreBias * 0.25 * distance * distance)
  }

  public get stats(): VirtualTextureStats {
    const channels = [...this.channels.values()].map((c) => c.stats)
    const sum = (pick: (c: ChannelStats) => number) => channels.reduce((n, c) => n + pick(c), 0)
    const network = this.scheduler.stats
    return {
      frame: this.frame,
      resident: sum((c) => c.resident),
      capacity: sum((c) => c.capacity),
      pending: network.queued + network.inFlight,
      requested: this.lastRequested,
      uploads: sum((c) => c.uploads),
      failures: network.failures,
      channels,
      network,
      memoryBytes: sum((c) => c.memoryBytes),
      detailCap: this.detailCapLevels,
      budgetLodBias: this.budgetBias,
    }
  }

  // Given the renderer, the feedback's pixel buffers are freed too
  public dispose(renderer?: THREE.WebGLRenderer): void {
    for (const mesh of [...this.meshes]) this.detach(mesh)
    this.scheduler.dispose()
    this.feedback.leave(this.feedbackMember)
    if (this.ownsFeedback) this.feedback.dispose(renderer)
    for (const channel of this.channels.values()) channel.dispose()
    this.channels.clear()
  }
}

interface Demand {
  coverage: number
  // Coverage-weighted mean screen position, -1..1
  x: number
  y: number
  direct: boolean
}

// Most forecast views rendered in turn (see the forecast option)
const MAX_FORECAST_VIEWS = 8

type ForecastViewLike = ReturnType<ViewForecast["views"]>[number]

const accumulate = (
  into: Map<PageKey, Demand>,
  key: PageKey,
  coverage: number,
  x: number,
  y: number,
  direct: boolean
): void => {
  const entry = into.get(key)
  if (!entry) {
    into.set(key, { coverage, x, y, direct })
    return
  }
  const total = entry.coverage + coverage
  entry.x = (entry.x * entry.coverage + x * coverage) / total
  entry.y = (entry.y * entry.coverage + y * coverage) / total
  entry.coverage = total
  entry.direct = entry.direct || direct
}
