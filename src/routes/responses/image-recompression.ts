import type { ResolvedResponsesImageRecompression } from "@copilot-api/runtime/config"
import type {
  ResponseInputImage,
  ResponsesPayload,
} from "~/lib/types/responses"
import type { Sharp, SharpOptions } from "sharp"

import consola from "consola"
import { createHash } from "node:crypto"

import { collectInputImages } from "./utils"

type SharpFactory = (input: Buffer, options?: SharpOptions) => Sharp
export type SharpLoader = () => Promise<SharpFactory | null>

export interface ImageRecompressionResult {
  recompressed: number
  encoded: number
  savedBytes: number
}

const BASE64_DATA_URL_PATTERN =
  /^data:image\/(?<format>png|jpeg|jpg|webp);base64,(?<data>[\d+/=A-Za-z]+)$/u
// Outputs that do not shrink the image by at least 10% keep the original.
const MIN_SAVING_RATIO = 0.9
const MAX_CONCURRENT_ENCODES = 4
// Bounds the memory held by cached recompressed data URLs.
const CACHE_MAX_BYTES = 128 * 1024 * 1024
const MAX_INPUT_PIXELS = 50_000_000

const cache = new Map<string, string | null>()
let cacheBytes = 0
const pending = new Map<string, Promise<string | null>>()
let defaultSharp: Promise<SharpFactory | null> | undefined
let warnedUnavailable = false

const loadDefaultSharp: SharpLoader = () => {
  defaultSharp ??= import("sharp").then(
    (module) => module.default as unknown as SharpFactory,
    (error: unknown) => {
      if (!warnedUnavailable) {
        warnedUnavailable = true
        consola.warn(
          "Responses image recompression is enabled, but sharp could not be loaded; images are sent unchanged.",
          error,
        )
      }
      return null
    },
  )
  return defaultSharp
}

/**
 * Re-encodes large inline input images as smaller JPEGs. The output depends only
 * on the image bytes and the options, so replayed history keeps the same bytes
 * and prompt-cache prefixes stay stable across turns.
 */
export async function recompressLargeInputImages(
  payload: ResponsesPayload,
  options: ResolvedResponsesImageRecompression,
  loadSharp: SharpLoader = loadDefaultSharp,
): Promise<ImageRecompressionResult> {
  const result: ImageRecompressionResult = {
    recompressed: 0,
    encoded: 0,
    savedBytes: 0,
  }
  if (!Array.isArray(payload.input)) return result

  const candidates = collectInputImages(payload.input).filter((image) =>
    isLargeDataUrl(image, options.minBytes),
  )
  if (!candidates.length) return result

  const sharp = await loadSharp()
  if (!sharp) return result

  await runWithConcurrency(
    candidates,
    MAX_CONCURRENT_ENCODES,
    async (image) => {
      const original = image.image_url as string
      const key = cacheKey(original, options)
      let replacement = lookup(key)
      if (replacement === undefined) {
        replacement = await encodeOnce(key, original, options, sharp)
        result.encoded += 1
      }
      if (!replacement) return
      image.image_url = replacement
      result.recompressed += 1
      result.savedBytes += original.length - replacement.length
    },
  )
  return result
}

function isLargeDataUrl(image: ResponseInputImage, minBytes: number): boolean {
  if (typeof image.image_url !== "string" || image.file_id) return false
  // Base64 encodes 3 bytes in 4 characters.
  return (image.image_url.length * 3) / 4 >= minBytes
}

function cacheKey(
  dataUrl: string,
  options: ResolvedResponsesImageRecompression,
): string {
  return createHash("sha256")
    .update(`${options.maxDimension}:${options.jpegQuality}:`)
    .update(dataUrl)
    .digest("hex")
}

function encodeOnce(
  key: string,
  dataUrl: string,
  options: ResolvedResponsesImageRecompression,
  sharp: SharpFactory,
): Promise<string | null> {
  const existing = pending.get(key)
  if (existing) return existing
  const task = encodeDataUrl(dataUrl, options, sharp)
    .catch((error: unknown) => {
      consola.debug("Could not recompress Responses input image:", error)
      return null
    })
    .then((replacement) => {
      remember(key, replacement)
      return replacement
    })
    .finally(() => pending.delete(key))
  pending.set(key, task)
  return task
}

async function encodeDataUrl(
  dataUrl: string,
  options: ResolvedResponsesImageRecompression,
  sharp: SharpFactory,
): Promise<string | null> {
  const data = BASE64_DATA_URL_PATTERN.exec(dataUrl)?.groups?.data
  if (!data) return null
  const input = Buffer.from(data, "base64")
  const sharpOptions: SharpOptions = {
    failOn: "error",
    limitInputPixels: MAX_INPUT_PIXELS,
  }

  const metadata = await sharp(input, sharpOptions).metadata()
  if ((metadata.pages ?? 1) > 1) return null
  if (metadata.hasAlpha) {
    const { isOpaque } = await sharp(input, sharpOptions).stats()
    if (!isOpaque) return null
  }

  const output = await sharp(input, sharpOptions)
    .resize({
      width: options.maxDimension,
      height: options.maxDimension,
      fit: "inside",
      withoutEnlargement: true,
    })
    .removeAlpha()
    .jpeg({ quality: options.jpegQuality })
    .toBuffer()
  if (output.length >= input.length * MIN_SAVING_RATIO) return null
  return `data:image/jpeg;base64,${output.toString("base64")}`
}

function lookup(key: string): string | null | undefined {
  if (!cache.has(key)) return undefined
  const value = cache.get(key) ?? null
  cache.delete(key)
  cache.set(key, value)
  return value
}

function remember(key: string, replacement: string | null): void {
  cache.set(key, replacement)
  cacheBytes += replacement?.length ?? 0
  for (const [oldKey, value] of cache) {
    if (cacheBytes <= CACHE_MAX_BYTES) break
    cache.delete(oldKey)
    cacheBytes -= value?.length ?? 0
  }
}

async function runWithConcurrency<T>(
  items: Array<T>,
  limit: number,
  run: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (next < items.length) {
        const item = items[next]
        next += 1
        await run(item)
      }
    },
  )
  await Promise.all(workers)
}

export function clearImageRecompressionCacheForTests(): void {
  cache.clear()
  pending.clear()
  cacheBytes = 0
}
