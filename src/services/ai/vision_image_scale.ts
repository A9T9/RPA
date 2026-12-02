// Scales screenshots down to the pixel ceiling every vision provider is sent
// at: a full-resolution screenshot is mostly wasted tokens, and every provider
// bills for them.

export const MAX_PIXELS = 1191888

/**
 * Bytes and sizes of an image after scaling it to the pixel ceiling.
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
 * Scale a PNG down to the pixel ceiling. Returns the bytes to send plus the
 * factor, because coordinates come back in the scaled image's space and have to
 * be divided back out — get this wrong and every click lands proportionally
 * off, which looks like a bad model rather than bad arithmetic.
 * @param imageBuffer PNG bytes of the full-resolution image
 * @returns the bytes to send, the factor applied, and the scaled and original sizes
 */
export async function scaleForVision (imageBuffer: ArrayBuffer): Promise<ProcessedImageResult> {
  // lazy: jimp is ~700 KB and must stay out of the eager panel bundle
  const { Jimp } = await import('jimp')
  const image = await Jimp.read(imageBuffer)

  const originalWidth = image.bitmap.width
  const originalHeight = image.bitmap.height
  const totalPixels = originalWidth * originalHeight
  let result: ProcessedImageResult

  if (totalPixels > MAX_PIXELS) {
    const scaleFactor = Math.sqrt(MAX_PIXELS / totalPixels)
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
