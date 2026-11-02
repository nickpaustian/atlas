import * as THREE from "three"
import { ReadbackGate } from "@nickpaustian/tethys"
import { pageKey, pagesAtLevel, type PageKey, type TileManifest } from "./TileSource.js"
import { feedbackFragmentShader, feedbackVertexShader } from "./shaders.js"

export interface FeedbackPassOptions {
  // Feedback is rendered at 1/scale of the viewport in each axis
  scale?: number
  // Read the pixels back synchronously, stalling until the GPU is done (for comparison only)
  sync?: boolean
  // Draw the scene's other opaque meshes into depth first, so pixels they hide stop asking for
  // pages. Default on
  occluders?: boolean
  // Shift each pass by a different fraction of a feedback pixel, reporting what the last eight
  // saw together, so surfaces smaller than a feedback pixel are not missed for good. Default on
  jitter?: boolean
}

export interface PageCoverage {
  // Feedback pixels the page covered
  pixels: number
  // Mean screen position of those pixels, -1..1 with 0 at the centre
  x: number
  y: number
}

// A texture drawing into a pass: its meshes, drawn with its own feedback material, which writes
// the member's id into each pixel so one readback serves every member
export interface FeedbackMember {
  readonly id: number
  readonly manifest: TileManifest
  readonly meshes: ReadonlySet<THREE.Mesh>
  readonly material: THREE.ShaderMaterial
}

interface Member extends FeedbackMember {
  bias: number
  // Wanted pages with how much of the screen each covered and where
  requested: Map<PageKey, PageCoverage>
  // The pages each of the last cycle's passes saw, oldest overwritten
  history: Map<PageKey, PageCoverage>[]
  // A decoded readback not yet taken
  fresh: boolean
  // The pages the last pass rendered for a forecast view saw, the view's tag, and whether it is new
  ahead: Map<PageKey, PageCoverage>
  aheadView: unknown
  aheadFresh: boolean
}

// Ids are written as alpha; 0 is a pixel nothing drew
const MAX_MEMBERS = 254

// Renders its members' meshes at low resolution with a shader that outputs the page each pixel
// wants and which member drew it, reads the result back and decodes it into each member's set
// of page keys. A texture with its own pass is its only member; the textures sharing an
// AtlasPool share one pass, so however many there are they cost one render and one readback,
// and one turn of the frame's (see ReadbackGate.turn). The scene's other opaque meshes go into
// depth first, so a texture hidden behind something asks for nothing there. The readback goes
// through a pixel pack buffer behind a fence and is collected a frame or two later, so a busy
// GPU never stalls the frame.
//
// Each pass is shifted by one of JITTER's offsets, fractions of a feedback pixel from the
// Halton (2, 3) sequence, so over a cycle every pixel is sampled at eight spread points, and the
// pages of the last cycle's passes are reported together (each at the largest coverage it had),
// so a page only some offsets catch stays wanted rather than flickering in and out.
const JITTER: ReadonlyArray<readonly [number, number]> = [
  [0, -0.1667], [-0.25, 0.1667], [0.25, -0.3889], [-0.375, -0.0556],
  [0.125, 0.2778], [-0.125, -0.2778], [0.375, 0.0556], [-0.4375, 0.3889],
]

export default class FeedbackPass {
  public readonly target: THREE.WebGLRenderTarget
  public scale: number
  public sync: boolean
  public occluders: boolean
  public jitter: boolean

  private members: Member[] = []
  private byId: (Member | undefined)[] = []
  private buffer: Uint8Array = new Uint8Array(0)
  private pending: { pbo: WebGLBuffer; fence: WebGLSync; view: unknown } | null = null
  private pbos: WebGLBuffer[] = []
  private pboSize: number = 0
  private renders: number = 0
  private decodes: number = 0
  // Depth-only stand-ins for other meshes' materials, one per side
  private depthMaterials: Map<THREE.Side, THREE.MeshBasicMaterial> = new Map()
  private width: number = 1
  private height: number = 1

  constructor({ scale = 8, sync = false, occluders = true, jitter = true }: FeedbackPassOptions = {}) {
    this.scale = scale
    this.sync = sync
    this.occluders = occluders
    this.jitter = jitter
    this.target = new THREE.WebGLRenderTarget(1, 1, {
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      format: THREE.RGBAFormat,
      type: THREE.UnsignedByteType,
      depthBuffer: true,
      stencilBuffer: false,
      generateMipmaps: false,
    })
  }

  // Adds a texture's meshes (a live set) to the pass, read in its manifest's page grid with its
  // uniforms (virtual size, page grid, levels, flip)
  public join(manifest: TileManifest, uniforms: Record<string, THREE.IUniform>, meshes: ReadonlySet<THREE.Mesh>): FeedbackMember {
    let id = 1
    while (id <= MAX_MEMBERS && this.byId[id]) id++
    if (id > MAX_MEMBERS) throw new Error(`Atlas: a feedback pass takes at most ${MAX_MEMBERS} textures`)
    const material = new THREE.ShaderMaterial({
      uniforms: {
        atlasVirtualSize: uniforms.atlasVirtualSize,
        atlasPageGrid: uniforms.atlasPageGrid,
        atlasMaxLevel: uniforms.atlasMaxLevel,
        atlasFlipV: uniforms.atlasFlipV,
        atlasLodBias: { value: 0 },
        atlasFeedbackId: { value: id / 255 },
      },
      vertexShader: feedbackVertexShader,
      fragmentShader: feedbackFragmentShader,
      side: THREE.DoubleSide,
    })
    const member: Member = { id, manifest, meshes, material, bias: (uniforms.atlasLodBias.value as number) ?? 0, requested: new Map(), history: JITTER.map(() => new Map()), fresh: false, ahead: new Map(), aheadView: undefined, aheadFresh: false }
    this.members.push(member)
    this.byId[id] = member
    return member
  }

  public leave(member: FeedbackMember): void {
    const at = this.members.indexOf(member as Member)
    if (at === -1) return
    this.members.splice(at, 1)
    this.byId[member.id] = undefined
    member.material.dispose()
  }

  public get memberCount(): number {
    return this.members.length
  }

  public setLodBias(member: FeedbackMember, bias: number): void {
    ;(member as Member).bias = bias
  }

  public setSize(width: number, height: number): void {
    const w = Math.max(1, Math.round(width / this.scale))
    const h = Math.max(1, Math.round(height / this.scale))
    if (w === this.width && h === this.height) return
    this.width = w
    this.height = h
    this.target.setSize(w, h)
    this.buffer = new Uint8Array(w * h * 4)
  }

  // A readback in flight: render starts nothing more until it is collected
  public get inFlight(): boolean {
    return this.pending !== null
  }

  // The member's wanted pages from the last decoded readback, once; null when none is new
  public take(member: FeedbackMember): Map<PageKey, PageCoverage> | null {
    const m = member as Member
    if (!m.fresh) return null
    m.fresh = false
    return m.requested
  }

  // The member's pages from the last pass rendered for a forecast view, with the tag it was
  // rendered with, once; null when none is new
  public takeForecast(member: FeedbackMember): { view: unknown; pages: Map<PageKey, PageCoverage> } | null {
    const m = member as Member
    if (!m.aheadFresh) return null
    m.aheadFresh = false
    return { view: m.aheadView, pages: m.ahead }
  }

  // Renders every member's meshes into the feedback and starts its readback (with `sync`, reads
  // and decodes it at once). False when nothing was rendered: a readback still in flight, or
  // another pass had the frame's turn. With `view`, the camera stands where the host expects the
  // camera to be: the pass is not jittered and its pages are reported apart (takeForecast)
  public render(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera, view?: unknown): boolean {
    if (this.pending || this.members.length === 0) return false
    // One optional pass a frame across everything on the context (see ReadbackGate.turn)
    if (!ReadbackGate.for(renderer.getContext() as WebGL2RenderingContext).turn(this)) return false
    const size = renderer.getSize(new THREE.Vector2())
    this.setSize(size.x, size.y)

    const own = new Map<THREE.Mesh, Member>()
    for (const member of this.members) {
      // Derivatives are `scale` times larger at the feedback resolution, so pull the lod back
      member.material.uniforms.atlasLodBias.value = member.bias - Math.log2(this.scale)
      for (const mesh of member.meshes) own.set(mesh, member)
    }
    const swapped: Array<{ mesh: THREE.Mesh; material: THREE.Material | THREE.Material[] }> = []
    const hidden: THREE.Object3D[] = []
    const occluding: THREE.Mesh[] = []
    // Anything else that draws (lines, points, sprites, see-through meshes) would be decoded as
    // pages or hide what it does not; opaque meshes become depth-only occluders
    scene.traverse((object) => {
      if (!isRenderable(object) || own.has(object as THREE.Mesh) || !object.visible) return
      if (this.occluders && isOpaqueMesh(object)) {
        occluding.push(object)
        swapped.push({ mesh: object, material: object.material })
        object.material = this.depthMaterial(sideOf(object.material))
      } else {
        object.visible = false
        hidden.push(object)
      }
    })
    const previousBackground = scene.background
    const previousEnvironment = scene.environment
    scene.background = null
    scene.environment = null

    const previousTarget = renderer.getRenderTarget()
    const previousClear = renderer.getClearColor(new THREE.Color())
    const previousAlpha = renderer.getClearAlpha()
    const previousAutoClear = renderer.autoClear

    renderer.setRenderTarget(this.target)
    renderer.setClearColor(0x000000, 0)
    renderer.clear()
    renderer.autoClear = false
    const restoreProjection = this.jitter && view === undefined ? this.shift(camera, JITTER[this.renders % JITTER.length]) : null
    // Occluders first, members hidden, so a member drawn behind one fails the depth test rather
    // than writing its page before the occluder's depth arrives
    const members = [...own.keys()]
    const memberVisibility = members.map((mesh) => mesh.visible)
    if (occluding.length > 0) {
      for (const mesh of members) mesh.visible = false
      renderer.render(scene, camera)
      members.forEach((mesh, i) => (mesh.visible = memberVisibility[i]))
    }
    for (const mesh of occluding) mesh.visible = false
    for (const [mesh, member] of own) {
      swapped.push({ mesh, material: mesh.material })
      mesh.material = member.material
    }
    renderer.render(scene, camera)
    restoreProjection?.()
    this.renders++

    if (this.sync) {
      renderer.readRenderTargetPixels(this.target, 0, 0, this.width, this.height, this.buffer)
      this.decode(view)
    } else {
      // The target's framebuffer is bound: read into a pixel pack buffer and fence it
      const gl = renderer.getContext() as WebGL2RenderingContext
      const pbo = this.acquirePbo(gl)
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo)
      gl.readPixels(0, 0, this.width, this.height, gl.RGBA, gl.UNSIGNED_BYTE, 0)
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null)
      const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)!
      gl.flush()
      this.pending = { pbo, fence, view }
      ReadbackGate.for(gl).submit(this, {
        ready: () => gl.getSyncParameter(fence, gl.SYNC_STATUS) === gl.SIGNALED,
        read: () => {
          gl.deleteSync(fence)
          gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo)
          gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, this.buffer)
          gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null)
        },
      })
    }

    renderer.setRenderTarget(previousTarget)
    renderer.setClearColor(previousClear, previousAlpha)
    renderer.autoClear = previousAutoClear

    for (const mesh of occluding) mesh.visible = true
    members.forEach((mesh, i) => (mesh.visible = memberVisibility[i]))
    for (const { mesh, material } of swapped) mesh.material = material
    for (const object of hidden) object.visible = true
    scene.background = previousBackground
    scene.environment = previousEnvironment
    return true
  }

  // Decodes a finished readback for every member, each then taking its pages with `take`.
  // True when one was decoded
  public collect(renderer: THREE.WebGLRenderer): boolean {
    if (!this.pending) return false
    const gl = renderer.getContext() as WebGL2RenderingContext
    if (!ReadbackGate.for(gl).collected(this)) return false
    const { view } = this.pending
    this.pending = null
    this.decode(view)
    return true
  }

  private acquirePbo(gl: WebGL2RenderingContext): WebGLBuffer {
    const bytes = this.buffer.byteLength
    if (this.pbos.length === 0 || this.pboSize !== bytes) {
      for (const pbo of this.pbos) gl.deleteBuffer(pbo)
      this.pbos = []
      for (let i = 0; i < 2; i++) {
        const pbo = gl.createBuffer()!
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo)
        gl.bufferData(gl.PIXEL_PACK_BUFFER, bytes, gl.STREAM_READ)
        this.pbos.push(pbo)
      }
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null)
      this.pboSize = bytes
    }
    return this.pbos[this.renders % 2]
  }

  private depthMaterial(side: THREE.Side): THREE.MeshBasicMaterial {
    let material = this.depthMaterials.get(side)
    if (!material) {
      material = new THREE.MeshBasicMaterial({ colorWrite: false, side })
      this.depthMaterials.set(side, material)
    }
    return material
  }

  // Moves the camera's projection by `offset` feedback pixels; returns what puts it back
  private shift(camera: THREE.Camera, [ox, oy]: readonly [number, number]): () => void {
    const e = camera.projectionMatrix.elements
    const dx = (2 * ox) / this.width
    const dy = (2 * oy) / this.height
    // Orthographic: the translation column; perspective: the column scaled by depth (w = -z)
    const [ix, iy] = (camera as THREE.OrthographicCamera).isOrthographicCamera ? [12, 13] : [8, 9]
    const sign = ix === 12 ? 1 : -1
    const x = e[ix], y = e[iy]
    e[ix] = x + sign * dx
    e[iy] = y + sign * dy
    return () => {
      e[ix] = x
      e[iy] = y
    }
  }

  private decode(view?: unknown): void {
    const ahead = view !== undefined
    const cycle = ahead ? 0 : this.decodes++ % JITTER.length
    for (const member of this.members) {
      if (ahead) {
        member.ahead = new Map()
        member.aheadView = view
        continue
      }
      member.requested.clear()
      ;(this.jitter ? member.history[cycle] : member.requested).clear()
    }
    const buffer = this.buffer
    const { width, height } = this
    for (let i = 0; i < buffer.length; i += 4) {
      const member = this.byId[buffer[i + 3]]
      if (!member) continue
      const level = buffer[i + 2]
      if (level > member.manifest.levels - 1) continue
      const { cols, rows } = pagesAtLevel(member.manifest, level)
      const x = buffer[i]
      const y = buffer[i + 1]
      if (x >= cols || y >= rows) continue
      const key = pageKey(level, x, y)
      const pixel = i / 4
      const sx = ((pixel % width) + 0.5) / width * 2 - 1
      const sy = (Math.floor(pixel / width) + 0.5) / height * 2 - 1
      const seen = ahead ? member.ahead : this.jitter ? member.history[cycle] : member.requested
      const entry = seen.get(key)
      if (entry) {
        entry.x += sx
        entry.y += sy
        entry.pixels++
      } else {
        seen.set(key, { pixels: 1, x: sx, y: sy })
      }
    }
    for (const member of this.members) {
      const seen = ahead ? member.ahead : this.jitter ? member.history[cycle] : member.requested
      for (const entry of seen.values()) {
        entry.x /= entry.pixels
        entry.y /= entry.pixels
      }
      if (ahead) {
        member.aheadFresh = true
        continue
      }
      if (this.jitter) {
        for (const pass of member.history) {
          for (const [key, coverage] of pass) {
            const kept = member.requested.get(key)
            if (!kept || kept.pixels < coverage.pixels) member.requested.set(key, coverage)
          }
        }
      }
      member.fresh = true
    }
  }

  // Frees the target and materials, and the pixel buffers given the renderer
  public dispose(renderer?: THREE.WebGLRenderer): void {
    if (renderer) {
      const gl = renderer.getContext() as WebGL2RenderingContext
      for (const pbo of this.pbos) gl.deleteBuffer(pbo)
      if (this.pending) gl.deleteSync(this.pending.fence)
      ReadbackGate.for(gl).cancel(this)
    }
    this.pbos = []
    this.pending = null
    this.target.dispose()
    for (const member of this.members) member.material.dispose()
    this.members = []
    this.byId = []
    for (const material of this.depthMaterials.values()) material.dispose()
  }
}

// A mesh that writes depth and hides what is behind it
const isOpaqueMesh = (object: THREE.Object3D): object is THREE.Mesh => {
  if (!(object as THREE.Mesh).isMesh) return false
  const materials = ([] as THREE.Material[]).concat((object as THREE.Mesh).material)
  return materials.length > 0 && materials.every((m) => m.visible && !m.transparent && m.depthWrite && m.colorWrite && m.opacity >= 1)
}

const sideOf = (material: THREE.Material | THREE.Material[]): THREE.Side => {
  const sides = ([] as THREE.Material[]).concat(material).map((m) => m.side)
  return sides.includes(THREE.DoubleSide) || new Set(sides).size > 1 ? THREE.DoubleSide : sides[0]
}

const isRenderable = (object: THREE.Object3D): boolean => {
  const o = object as THREE.Object3D & { isMesh?: boolean; isLine?: boolean; isPoints?: boolean; isSprite?: boolean }
  return Boolean(o.isMesh || o.isLine || o.isPoints || o.isSprite)
}
