import { describe, it, expect } from "vitest"
import * as THREE from "three"
import { applyVirtualTexture } from "../patchMaterial.js"
import type AtlasChannel from "../AtlasChannel.js"

const channel = (name: string) => ({ name, cache: { texture: new THREE.Texture() }, uniforms: {} }) as unknown as AtlasChannel
const compile = (material: THREE.Material) => {
  const shader = { uniforms: {}, vertexShader: THREE.ShaderLib.physical.vertexShader, fragmentShader: THREE.ShaderLib.physical.fragmentShader } as unknown as THREE.WebGLProgramParametersWithUniforms
  material.onBeforeCompile(shader, null as unknown as THREE.WebGLRenderer)
  return shader.fragmentShader
}

describe("applyVirtualTexture", () => {
  it("feeds aoMap, roughnessMap and metalnessMap from one ormMap lookup taken ahead of them", () => {
    const material = new THREE.MeshStandardMaterial()
    const orm = channel("ormMap")
    applyVirtualTexture(material, [orm], {})
    expect(material.aoMap).toBe(orm.cache.texture)
    expect(material.roughnessMap).toBe(orm.cache.texture)
    expect(material.metalnessMap).toBe(orm.cache.texture)
    const fragment = compile(material)
    expect(fragment.match(/atlasSample_ormMap\( vRoughnessMapUv \)/g)).toHaveLength(1)
    expect(fragment).not.toMatch(/texture2D\( (aoMap|roughnessMap|metalnessMap)/)
    const sampled = fragment.indexOf("atlasOrmTexel = atlasSample_ormMap")
    for (const read of ["texelRoughness = atlasOrmTexel", "texelMetalness = atlasOrmTexel", "atlasOrmTexel.r"]) expect(fragment.indexOf(read)).toBeGreaterThan(sampled)
  })

  it("keeps separate maps on lookups of their own", () => {
    const material = new THREE.MeshStandardMaterial()
    applyVirtualTexture(material, [channel("roughnessMap"), channel("aoMap")], {})
    const fragment = compile(material)
    expect(fragment).toMatch(/atlasSample_roughnessMap\( vRoughnessMapUv \)/)
    expect(fragment).toMatch(/atlasSample_aoMap\( vAoMapUv \)/)
    expect(fragment).not.toMatch(/atlasOrmTexel/)
  })

  it("works out the level and UV once per pixel, from the first channel's UV, ahead of every lookup", () => {
    const material = new THREE.MeshStandardMaterial()
    applyVirtualTexture(material, [channel("map"), channel("normalMap"), channel("ormMap")], {})
    const fragment = compile(material)
    expect(fragment.match(/atlasPrepare\( vMapUv \);/g)).toHaveLength(1)
    const main = fragment.indexOf("void main() {")
    expect(fragment.indexOf("atlasPrepare( vMapUv );")).toBeGreaterThan(main)
    for (const name of ["map", "normalMap", "ormMap"]) expect(fragment.lastIndexOf(`atlasSample_${name}(`)).toBeGreaterThan(fragment.indexOf("atlasPrepare( vMapUv );"))
  })
})
