import * as THREE from "three"
import { ResidencyPool } from "@nickpaustian/tethys"

export interface PageCacheOptions {
  tileSize: number
  border: number
  // Largest the square atlas may be, in texels; as many whole slots as fit are used
  atlasSize?: number
  colorSpace?: THREE.ColorSpace
  // Milliseconds a slot used by a texture's feedback stays safe from being taken
  protectMs?: number
  // When the atlas is full and tiles are still wanted, pick coarser pages (see lodBias)
  budget?: boolean
  // Milliseconds a texture keeps a tile another texture has claimed, fading it out over the
  // tile beneath before the slot goes; a little over the textures' fadeMs. Default 300
  yieldMs?: number
}

// The physical texture: a square atlas of equal slots, each holding one bordered tile, shared
// by every channel streaming into it (one cache per tile size, border and colour space; see
// AtlasPool). Which slot a tile goes in, and which channel loses one, is a ResidencyPool's
// (@nickpaustian/tethys): free first, then least recently used across channels, wants ranked
// across channels by screen coverage, and a budget scale that is every channel's lodBias.
export default class PageCache {
  public readonly texture: THREE.DataTexture
  public readonly tileSize: number
  public readonly border: number
  public readonly colorSpace: THREE.ColorSpace
  public readonly slotSize: number
  public readonly slotsPerRow: number
  public readonly capacity: number
  public readonly size: number
  public readonly residency: ResidencyPool

  private initialised: boolean = false
  // Page tables that still name a slot since given to another page, refreshed once the uploads
  // that reuse it are done (see refreshStale)
  private readonly staleTables: Set<() => void> = new Set()

  constructor({ tileSize, border, atlasSize = 4096, colorSpace = THREE.SRGBColorSpace, protectMs = 200, budget = true, yieldMs = 300 }: PageCacheOptions) {
    this.tileSize = tileSize
    this.border = border
    this.colorSpace = colorSpace
    this.slotSize = tileSize + border * 2
    // One slot is the floor: the channel then only ever shows its root page
    const slotsPerRow = Math.max(1, Math.floor(atlasSize / this.slotSize))
    if (atlasSize < this.slotSize) {
      console.warn(`[atlas] atlasSize ${atlasSize} is below one slot of ${this.slotSize} texels; using one slot`)
    }
    this.slotsPerRow = slotsPerRow
    this.capacity = slotsPerRow * slotsPerRow
    this.size = this.slotSize * slotsPerRow
    // The scale moves half a level up and a quarter down at a time, to at most four levels
    this.residency = new ResidencyPool({
      slots: this.capacity,
      protectMs,
      budget,
      yieldMs,
      raiseBy: Math.SQRT2,
      easeBy: 2 ** 0.25,
      maxScale: 2 ** 4,
    })

    this.texture = new THREE.DataTexture(
      new Uint8Array(this.size * this.size * 4),
      this.size,
      this.size,
      THREE.RGBAFormat,
      THREE.UnsignedByteType
    )
    this.texture.colorSpace = colorSpace
    this.texture.magFilter = THREE.LinearFilter
    this.texture.minFilter = THREE.LinearFilter
    this.texture.generateMipmaps = false
    this.texture.flipY = false
    this.texture.needsUpdate = true
  }

  // Allocates the GPU storage once so sub-region uploads have somewhere to land
  public initialise(renderer: THREE.WebGLRenderer): void {
    if (this.initialised) return
    const max = renderer.capabilities.maxTextureSize
    if (this.size > max) {
      throw new Error(`Atlas: atlas of ${this.size} texels exceeds this GPU's maximum texture size ${max}`)
    }
    renderer.initTexture(this.texture)
    this.initialised = true
  }

  public fits(tileSize: number, border: number, colorSpace: THREE.ColorSpace): boolean {
    return tileSize === this.tileSize && border === this.border && colorSpace === this.colorSpace
  }

  public get memoryBytes(): number {
    return this.size * this.size * 4
  }

  // Levels every channel in the cache adds to its lod bias to fit; 0 when everything wanted fits
  public get lodBias(): number {
    return Math.log2(this.residency.scale)
  }

  public slotPosition(slot: number): { x: number; y: number } {
    return {
      x: (slot % this.slotsPerRow) * this.slotSize,
      y: Math.floor(slot / this.slotsPerRow) * this.slotSize,
    }
  }

  // Copies one bordered tile into its slot without touching the rest of the atlas.
  // Done on the raw context with an explicit texture unit: three's copyTextureToTexture
  // trusts its binding cache and can write to whichever texture the active unit holds.
  public upload(renderer: THREE.WebGLRenderer, slot: number, image: ImageBitmap): void {
    this.initialise(renderer)
    const { x, y } = this.slotPosition(slot)

    const gl = renderer.getContext() as WebGL2RenderingContext
    const handle = (renderer.properties.get(this.texture) as { __webglTexture?: WebGLTexture }).__webglTexture!
    const unit = gl.TEXTURE0 + renderer.capabilities.maxTextures - 1
    renderer.state.activeTexture(unit)
    const bindTexture = renderer.state.bindTexture as (
      type: number,
      texture: WebGLTexture | null,
      slot?: number
    ) => void
    bindTexture(gl.TEXTURE_2D, handle, unit)

    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE)
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4)
    gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, gl.RGBA, gl.UNSIGNED_BYTE, image)
  }

  // A channel lost a slot; `refresh` rebuilds its page table
  public markStale(refresh: () => void): void {
    this.staleTables.add(refresh)
  }

  // Rebuilds the page table of every channel that lost a slot, so none draws from a slot another
  // page now holds. Each channel's upload pass calls it: a slot is only reused there, and the
  // channel that lost it may have updated its own table earlier in the frame
  public refreshStale(): void {
    for (const refresh of this.staleTables) refresh()
    this.staleTables.clear()
  }

  public dispose(): void {
    this.texture.dispose()
  }
}
