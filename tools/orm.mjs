#!/usr/bin/env node
// Packs occlusion, roughness and metalness into one image's r, g and b, for an ormMap channel.
//
//   atlas orm <out.png> [--ao image|value] [--roughness image|value] [--metalness image|value] [--size N] [--force]
//
// Each input is an image (its first channel is taken) or a constant from 0 to 1; left out, occlusion
// is 1, roughness 1 and metalness 0. Every image is resized to the largest input, or to --size on
// its longer side.

import { existsSync } from "node:fs"
import sharp from "sharp"

const args = process.argv.slice(2)
const positional = args.filter((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--"))
const option = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i === -1 ? fallback : args[i + 1]
}

const fail = (message) => {
  console.error(`orm: ${message}`)
  process.exit(1)
}
const [out] = positional
if (!out) fail("usage: atlas orm <out.png> [--ao image|value] [--roughness image|value] [--metalness image|value] [--size N] [--force]")
if (existsSync(out) && !args.includes("--force")) fail(`${out} exists; pass --force to replace it`)

const unlimited = { limitInputPixels: false }
const inputs = [
  ["ao", option("ao", "1")],
  ["roughness", option("roughness", "1")],
  ["metalness", option("metalness", "0")],
].map(([name, value]) => {
  const constant = Number(value)
  if (!Number.isNaN(constant)) {
    if (constant < 0 || constant > 1) fail(`--${name} ${value} is not between 0 and 1`)
    return { name, constant }
  }
  if (!existsSync(value)) fail(`--${name} ${value} is neither a file nor a number`)
  return { name, file: value }
})

const images = inputs.filter((input) => input.file)
const sizes = await Promise.all(images.map((input) => sharp(input.file, unlimited).metadata().catch((error) => fail(`cannot read ${input.file}: ${error.message}`))))
const largest = sizes.reduce((best, m) => (m.width * m.height > best.width * best.height ? m : best), { width: 1, height: 1 })
const size = option("size", null)
const scale = size ? Number(size) / Math.max(largest.width, largest.height) : 1
const width = Math.max(1, Math.round(largest.width * scale))
const height = Math.max(1, Math.round(largest.height * scale))

const planes = await Promise.all(
  inputs.map((input) =>
    input.file
      ? sharp(input.file, unlimited).extractChannel(0).resize(width, height, { fit: "fill" }).raw().toBuffer()
      : Buffer.alloc(width * height, Math.round(input.constant * 255))
  )
)
const packed = Buffer.alloc(width * height * 3)
for (let i = 0; i < width * height; i++) {
  packed[i * 3] = planes[0][i]
  packed[i * 3 + 1] = planes[1][i]
  packed[i * 3 + 2] = planes[2][i]
}
await sharp(packed, { raw: { width, height, channels: 3 } }).png().toFile(out)
console.log(`${width}x${height}: ${inputs.map((input) => `${input.name} ${input.file ?? input.constant}`).join(", ")}`)
