import { beforeEach, describe, expect, test } from "bun:test"
import sharp, { type SharpOptions } from "sharp"

import type { ResolvedResponsesImageRecompression } from "@copilot-api/runtime/config"
import type {
  ResponseInputImage,
  ResponsesPayload,
} from "~/lib/types/responses"

import {
  clearImageRecompressionCacheForTests,
  recompressLargeInputImages,
  type SharpLoader,
} from "~/routes/responses/image-recompression"

const options: ResolvedResponsesImageRecompression = {
  minBytes: 300_000,
  maxDimension: 1600,
  jpegQuality: 80,
}

// Smooth gradients with mild grain, like rendered game screenshots: PNG stays
// large while JPEG compresses well.
const screenshotPixels = (
  width: number,
  height: number,
  channels: 3 | 4,
): Buffer => {
  const pixels = Buffer.alloc(width * height * channels)
  let state = 0x2545_f491
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * channels
      for (let channel = 0; channel < 3; channel += 1) {
        state ^= state << 13
        state ^= state >>> 17
        state ^= state << 5
        const base = ((x + y * (channel + 1)) * 255) / (width + height * 3)
        pixels[offset + channel] = Math.min(
          255,
          Math.max(0, base + (state & 15) - 8),
        )
      }
      if (channels === 4) pixels[offset + 3] = 128
    }
  }
  return pixels
}

const pngDataUrl = async (
  width: number,
  height: number,
  channels: 3 | 4 = 3,
): Promise<string> => {
  const png = await sharp(screenshotPixels(width, height, channels), {
    raw: { width, height, channels },
  })
    .png()
    .toBuffer()
  return `data:image/png;base64,${png.toString("base64")}`
}

const toolPayload = (...imageUrls: Array<string>): ResponsesPayload =>
  ({
    input: [
      {
        content: [{ text: "look", type: "input_text" }],
        role: "user",
      },
      {
        call_id: "call_1",
        input: "look()",
        name: "exec",
        type: "custom_tool_call",
      },
      {
        call_id: "call_1",
        output: imageUrls.map((image_url) => ({
          image_url,
          type: "input_image",
        })),
        type: "custom_tool_call_output",
      },
    ],
    model: "gpt-test",
  }) as unknown as ResponsesPayload

const outputImages = (payload: ResponsesPayload): Array<ResponseInputImage> =>
  (payload.input as Array<{ output?: Array<ResponseInputImage> }>)[2].output
  ?? []

const countingLoader = (): { loader: SharpLoader; calls: () => number } => {
  let created = 0
  const counted = ((input: Buffer, sharpOptions?: SharpOptions) => {
    created += 1
    return sharp(input, sharpOptions)
  }) as unknown as Awaited<ReturnType<SharpLoader>>
  return { loader: () => Promise.resolve(counted), calls: () => created }
}

describe("recompressLargeInputImages", () => {
  beforeEach(() => clearImageRecompressionCacheForTests())

  test("re-encodes large tool screenshots as bounded JPEGs", async () => {
    const original = await pngDataUrl(2000, 1000)
    const payload = toolPayload(original)

    const result = await recompressLargeInputImages(payload, options)

    const [image] = outputImages(payload)
    expect(result).toMatchObject({ recompressed: 1, encoded: 1 })
    expect(image.image_url).toStartWith("data:image/jpeg;base64,")
    expect(image.image_url!.length).toBeLessThan(original.length * 0.9)
    const jpeg = Buffer.from(image.image_url!.split(",")[1], "base64")
    expect(await sharp(jpeg).metadata()).toMatchObject({
      width: 1600,
      height: 800,
    })
  })

  test("produces identical bytes for replayed history from cache and after a cache reset", async () => {
    const original = await pngDataUrl(1800, 900)
    const { loader, calls } = countingLoader()

    const first = toolPayload(original)
    await recompressLargeInputImages(first, options, loader)
    const createdAfterFirst = calls()
    const replayed = toolPayload(original)
    const cached = await recompressLargeInputImages(replayed, options, loader)
    const createdAfterReplay = calls()
    clearImageRecompressionCacheForTests()
    const fresh = toolPayload(original)
    await recompressLargeInputImages(fresh, options, loader)

    expect(cached).toMatchObject({ recompressed: 1, encoded: 0 })
    expect(createdAfterFirst).toBeGreaterThan(0)
    expect(createdAfterReplay).toBe(createdAfterFirst)
    expect(outputImages(replayed)[0].image_url).toBe(
      outputImages(first)[0].image_url,
    )
    expect(outputImages(fresh)[0].image_url).toBe(
      outputImages(first)[0].image_url,
    )
  })

  test("leaves small, transparent and file-backed images unchanged", async () => {
    const small = await pngDataUrl(64, 64)
    const transparent = await pngDataUrl(1200, 800, 4)
    const payload = toolPayload(small, transparent)
    const fileBacked = {
      file_id: "file_1",
      image_url: await pngDataUrl(1200, 800),
      type: "input_image",
    } as ResponseInputImage
    outputImages(payload).push(fileBacked)
    const before = outputImages(payload).map((image) => image.image_url)

    const result = await recompressLargeInputImages(payload, options)

    expect(result.recompressed).toBe(0)
    expect(outputImages(payload).map((image) => image.image_url)).toEqual(
      before,
    )
  })

  test("sends images unchanged when sharp is unavailable", async () => {
    const original = await pngDataUrl(1600, 900)
    const payload = toolPayload(original)

    const result = await recompressLargeInputImages(payload, options, () =>
      Promise.resolve(null),
    )

    expect(result.recompressed).toBe(0)
    expect(outputImages(payload)[0].image_url).toBe(original)
  })
})
