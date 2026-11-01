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

// Renders the registered meshes at low resolution with a shader that outputs the page each
// pixel wants, reads the result back and decodes it into a set of page keys. The scene's other
// opaque meshes go into depth first, so a texture hidden behind something asks for nothing
// there. The readback goes through a pixel pack buffer behind a fence and is collected a frame
// or two later, so a busy GPU never stalls the frame.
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
  public readonly material: THREE.ShaderMaterial
  public scale: number
  public sync: boolean
  public occluders: boolean
  public jitter: boolean

  private buffer: Uint8Array = new Uint8Array(0)
  private pending: { pbo: WebGLBuffer; fence: WebGLSync } | null = null
  private pbos: WebGLBuffer[] = []
  private pboSize: number = 0
  private renders: number = 0
  // Depth-only stand-ins for other meshes' materials, one per side
  private depthMaterials: Map<THREE.Side, THREE.MeshBasicMaterial> = new Map()
  private width: number = 1
  private height: number = 1
  // Wanted pages with how much of the screen each covered and where
  private requested: Map<PageKey, PageCoverage> = new Map()
  // The pages each of the last cycle's passes saw, oldest overwritten
  private history: Map<PageKey, PageCoverage>[] = JITTER.map(() => new Map())
  private decodes: number = 0
  private manifest: TileManifest

  constructor(
    manifest: TileManifest,
    uniforms: Record<string, THREE.IUniform>,
    { scale = 8, sync = false, occluders = true, jitter = true }: FeedbackPassOptions = {}
  ) {
    this.manifest = manifest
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

    this.material = new THREE.ShaderMaterial({
      uniforms: {
        atlasVirtualSize: uniforms.atlasVirtualSize,
        atlasPageGrid: uniforms.atlasPageGrid,
        atlasMaxLevel: uniforms.atlasMaxLevel,
        atlasFlipV: uniforms.atlasFlipV,
        // Derivatives are `scale` times larger at the feedback resolution, so pull the lod back
        atlasLodBias: { value: (uniforms.atlasLodBias.value as number) - Math.log2(scale) },
      },
      vertexShader: feedbackVertexShader,
      fragmentShader: feedbackFragmentShader,
      side: THREE.DoubleSide,
    })
  }

  public setLodBias(bias: number): void {
    this.material.uniforms.atlasLodBias.value = bias - Math.log2(this.scale)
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

  // Renders the feedback and starts its readback; with `sync` it is read and decoded at once and
  // returned, otherwise `collect` returns it once the GPU is done. Returns null when nothing is
  // ready, including while a readback is still in flight
  public render(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.Camera,
    meshes: Iterable<THREE.Mesh>
  ): Map<PageKey, PageCoverage> | null {
    if (this.pending) return null
    // One optional pass a frame across everything on the context (see ReadbackGate.turn)
    if (!ReadbackGate.for(renderer.getContext() as WebGL2RenderingContext).turn(this)) return null
    const size = renderer.getSize(new THREE.Vector2())
    this.setSize(size.x, size.y)

    const members = new Set<THREE.Mesh>(meshes)
    const swapped: Array<{ mesh: THREE.Mesh; material: THREE.Material | THREE.Material[] }> = []
    const hidden: THREE.Object3D[] = []
    const occluding: THREE.Mesh[] = []
    // Anything else that draws (lines, points, sprites, see-through meshes) would be decoded as
    // pages or hide what it does not; opaque meshes become depth-only occluders
    scene.traverse((object) => {
      if (!isRenderable(object) || members.has(object as THREE.Mesh) || !object.visible) return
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
    const restoreProjection = this.jitter ? this.shift(camera, JITTER[this.renders % JITTER.length]) : null
    // Occluders first, members hidden, so a member drawn behind one fails the depth test rather
    // than writing its page before the occluder's depth arrives
    const memberVisibility = [...members].map((mesh) => mesh.visible)
    if (occluding.length > 0) {
      for (const mesh of members) mesh.visible = false
      renderer.render(scene, camera)
      ;[...members].forEach((mesh, i) => (mesh.visible = memberVisibility[i]))
    }
    for (const mesh of occluding) mesh.visible = false
    for (const mesh of members) {
      swapped.push({ mesh, material: mesh.material })
      mesh.material = this.material
    }
    renderer.render(scene, camera)
    restoreProjection?.()
    this.renders++

    let result: Map<PageKey, PageCoverage> | null = null
    if (this.sync) {
      renderer.readRenderTargetPixels(this.target, 0, 0, this.width, this.height, this.buffer)
      result = this.decode()
    } else {
      // The target's framebuffer is bound: read into a pixel pack buffer and fence it
      const gl = renderer.getContext() as WebGL2RenderingContext
      const pbo = this.acquirePbo(gl)
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo)
      gl.readPixels(0, 0, this.width, this.height, gl.RGBA, gl.UNSIGNED_BYTE, 0)
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null)
      const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)!
      gl.flush()
      this.pending = { pbo, fence }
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
    ;[...members].forEach((mesh, i) => (mesh.visible = memberVisibility[i]))
    for (const { mesh, material } of swapped) mesh.material = material
    for (const object of hidden) object.visible = true
    scene.background = previousBackground
    scene.environment = previousEnvironment
    return result
  }

  // The wanted pages from a readback once the GPU has finished it, or null
  public collect(renderer: THREE.WebGLRenderer): Map<PageKey, PageCoverage> | null {
    const pending = this.pending
    if (!pending) return null
    const gl = renderer.getContext() as WebGL2RenderingContext
    if (!ReadbackGate.for(gl).collected(this)) return null
    this.pending = null
    return this.decode()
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

  private decode(): Map<PageKey, PageCoverage> {
    const seen = this.jitter ? this.history[this.decodes++ % JITTER.length] : this.requested
    this.requested.clear()
    seen.clear()
    const buffer = this.buffer
    const maxLevel = this.manifest.levels - 1
    const { width, height } = this
    for (let i = 0; i < buffer.length; i += 4) {
      if (buffer[i + 3] !== 255) continue
      const level = buffer[i + 2]
      if (level > maxLevel) continue
      const { cols, rows } = pagesAtLevel(this.manifest, level)
      const x = buffer[i]
      const y = buffer[i + 1]
      if (x >= cols || y >= rows) continue
      const key = pageKey(level, x, y)
      const pixel = i / 4
      const sx = ((pixel % width) + 0.5) / width * 2 - 1
      const sy = (Math.floor(pixel / width) + 0.5) / height * 2 - 1
      const entry = seen.get(key)
      if (entry) {
        entry.x += sx
        entry.y += sy
        entry.pixels++
      } else {
        seen.set(key, { pixels: 1, x: sx, y: sy })
      }
    }
    for (const entry of seen.values()) {
      entry.x /= entry.pixels
      entry.y /= entry.pixels
    }
    if (!this.jitter) return seen
    for (const pass of this.history) {
      for (const [key, coverage] of pass) {
        const kept = this.requested.get(key)
        if (!kept || kept.pixels < coverage.pixels) this.requested.set(key, coverage)
      }
    }
    return this.requested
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
    this.material.dispose()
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
