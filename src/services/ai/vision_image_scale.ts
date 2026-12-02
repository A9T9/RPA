// Scales screenshots down to the size ceiling a vision provider is sent at,
// most often the pixel budget: a full-resolution screenshot is mostly wasted
// tokens, and every provider bills for them. Reads the coordinate pairs a vision model names in that
// scaled image's space out of its reply, and maps them back to original-image pixels.

export const MAX_PIXELS = 1191888

// Extent of the normalized coordinate space some models answer in: 0,0 is the
// top-left of the image and this value on both axes its bottom-right.
const NORMALIZED_COORD_RANGE = 1000

// Coordinate pair formats in a reply, most explicit first: "x=412 y=660",
// "(412, 660)", then a bare "412,660" whose numbers stand clear of words.
const COORD_PAIR_PATTERNS = [
  /x\s*[=:]\s*(\d+)\s*[, ]\s*y\s*[=:]\s*(\d+)/i,
  /\(\s*(\d+)\s*,\s*(\d+)\s*\)/,
  /\b(\d{1,5})\s*,\s*(\d{1,5})\b/
]

/**
 * A point in image pixels.
 */
export type Coord = { x: number; y: number }

/**
 * A vision model's answer: the points its reply names in original-image
 * pixels, whether they name one point rather than a box, and the reply text.
 */
export type VisionResult = {
  coords: Coord[]
  isSinglePoint?: boolean
  aiResponse: string
}

/**
 * Bytes and sizes of an image after scaling it to a size ceiling.
 */
export type ProcessedImageResult = {
  scaledBuffer: ArrayBuffer
  scaleFactor: number
  scaledWidth: number
  scaledHeight: number
  originalWidth: number
  originalHeight: number
}

/**
 * A size ceiling a vision provider accepts.
 */
export interface VisionImageLimit {
  /**
   * Compute the factor that brings an image within the ceiling.
   * @param width image width in pixels
   * @param height image height in pixels
   * @returns the factor, clamped to exactly 1 when the image already fits
   */
  fitFactor (width: number, height: number): number
}

/**
 * The pixel budget most vision providers are sent at: keeps the aspect ratio
 * and brings width × height under MAX_PIXELS.
 */
export const VISION_PIXEL_BUDGET: VisionImageLimit = {
  fitFactor: (width, height) => Math.min(1, Math.sqrt(MAX_PIXELS / (width * height)))
}

/**
 * Scale a PNG down to a limit's ceiling. Returns the bytes to send plus the
 * factor, because coordinates come back in the scaled image's space and have to
 * be divided back out — get this wrong and every click lands proportionally
 * off, which looks like a bad model rather than bad arithmetic.
 * @param limit the ceiling the receiving provider accepts
 * @param imageBuffer PNG bytes of the full-resolution image
 * @returns the bytes to send, the factor applied, and the scaled and original sizes
 */
export async function scaleForVision (limit: VisionImageLimit, imageBuffer: ArrayBuffer): Promise<ProcessedImageResult> {
  // lazy: jimp is ~700 KB and must stay out of the eager panel bundle
  const { Jimp } = await import('jimp')
  const image = await Jimp.read(imageBuffer)

  const originalWidth = image.bitmap.width
  const originalHeight = image.bitmap.height
  const scaleFactor = limit.fitFactor(originalWidth, originalHeight)
  let result: ProcessedImageResult

  // fitFactor clamps to exactly 1, so a factor below 1 means the image exceeds the ceiling
  if (scaleFactor < 1) {
    const scaledWidth = Math.round(originalWidth * scaleFactor)
    const scaledHeight = Math.round(originalHeight * scaleFactor)

    image.resize({ w: scaledWidth, h: scaledHeight })
    const scaledBuffer = await image.getBuffer('image/png')
    result = { scaledBuffer: scaledBuffer as any, scaleFactor, scaledWidth, scaledHeight, originalWidth, originalHeight }
  } else {
    // within the ceiling: send the original bytes unscaled
    result = {
      scaledBuffer: imageBuffer,
      scaleFactor: 1,
      scaledWidth: originalWidth,
      scaledHeight: originalHeight,
      originalWidth,
      originalHeight
    }
  }

  return result
}

/**
 * Read the first coordinate pair one reply part names. Returns nothing rather
 * than a number scraped out of prose, so a match needs two integers close
 * together.
 * @param part one `|||`-separated part of a model reply
 * @returns the pair, or undefined when the part names none
 */
function parseCoordPair (part: string): Coord | undefined {
  const match = COORD_PAIR_PATTERNS
    .map((pattern) => pattern.exec(part))
    .find((candidate): candidate is RegExpExecArray => candidate !== null)
  return match === undefined ? undefined : { x: parseInt(match[1], 10), y: parseInt(match[2], 10) }
}

/**
 * Read the coordinate pairs out of a vision model reply. The prompts ask for
 * "x,y|||" per point, but models embellish — "(412, 660)", "x=412 y=660", a
 * sentence around it — so each `|||`-separated part yields the first plausible
 * pair it holds, and parts holding none drop out.
 * @param text the model's reply
 * @returns one pair per reply part that names one, in reply order
 */
export function parseCoordPairs (text: string): Coord[] {
  return text
    .split('|||')
    .map((part) => parseCoordPair(part))
    .filter((coord): coord is Coord => coord !== undefined)
}

/**
 * Build the answer for a reply that names no coordinates: one point at the
 * origin, not marked as a single point, carrying the reply text.
 * @param aiResponse the model's reply text
 * @returns the placeholder answer the coordinate finders return
 */
export function noCoordsResult (aiResponse: string): VisionResult {
  return { coords: [{ x: 0, y: 0 }], isSinglePoint: false, aiResponse }
}

/**
 * Convert a point a model named on the normalized 0-1000 scale into pixels of
 * the image it was sent.
 * @param coord the point on the normalized scale
 * @param width width in pixels of the sent image
 * @param height height in pixels of the sent image
 * @returns the point in sent-image pixels, unrounded
 */
export function denormalizeCoord (coord: Coord, width: number, height: number): Coord {
  return { x: (coord.x / NORMALIZED_COORD_RANGE) * width, y: (coord.y / NORMALIZED_COORD_RANGE) * height }
}

/**
 * Divide the factor an image was scaled by back out of a point named in the
 * scaled image, giving whole pixels of the original image.
 * @param coord the point in scaled-image pixels
 * @param scaleFactor the factor the sent image was scaled by
 * @returns the point in original-image pixels, rounded to the nearest pixel
 */
export function unscaleCoord (coord: Coord, scaleFactor: number): Coord {
  return { x: unscaleLength(coord.x, scaleFactor), y: unscaleLength(coord.y, scaleFactor) }
}

/**
 * Divide the factor an image was scaled by back out of a length measured in
 * the scaled image, giving whole pixels of the original image.
 * @param length the length in scaled-image pixels
 * @param scaleFactor the factor the sent image was scaled by
 * @returns the length in original-image pixels, rounded to the nearest pixel
 */
export function unscaleLength (length: number, scaleFactor: number): number {
  return Math.round(length / scaleFactor)
}
