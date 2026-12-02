interface Coordinates {
  coords: Array<{ x: number; y: number }>
  isSinglePoint?: boolean
}

type ScaleImageIfNeededResult = {
  buffer: ArrayBuffer 
  scaleFactor: number
  originalWidth: number
  originalHeight: number
}

const MAX_WIDTH = 1280
const MAX_HEIGHT = 800

export function parseCoordinates(responseText: string): Coordinates {
    // Split by ||| separator
    const parts = responseText.split('|||').filter((part) => part.trim())

    // Parse coordinates based on number of parts
    const coordinates = parts
      .map((part) => {
        const matches = part.match(/(\d+)\s*,\s*(\d+)/)
        if (matches) {
          return {
            x: parseInt(matches[1]),
            y: parseInt(matches[2])
          }
        }
        return null
      })
      .filter((coord) => coord !== null)

    return {
      coords: coordinates,
      isSinglePoint: coordinates.length === 1
    }
  }

  // ** Using Jimp
export async function scaleImageIfNeeded(imageBuffer: ArrayBuffer): Promise<ScaleImageIfNeededResult> {
    //API accepts only 1280x800 max!!!
    // Lazy-load jimp (~700 KB) so it stays out of the eager panel bundle
    const { Jimp } = await import('jimp')
    const image = await Jimp.read(imageBuffer)

    // const metadata = (await image.metadata()) as Omit<Metadata, 'width' | 'height'> & { width: number; height: number }
    const metadata = {
      width: image.bitmap.width,
      height: image.bitmap.height
    }

    console.log('image metadata:>> ', metadata)

    // Calculate scaling factor if image exceeds maximum dimensions
    let scaleFactor = 1
    if (metadata.width > MAX_WIDTH || metadata.height > MAX_HEIGHT) {
      console.log('Scaling image:>> ')
      const widthRatio = MAX_WIDTH / metadata.width
      const heightRatio = MAX_HEIGHT / metadata.height
      scaleFactor = Math.min(widthRatio, heightRatio)

      // Resize image
      const newWidth = Math.round(metadata.width * scaleFactor)
      const newHeight = Math.round(metadata.height * scaleFactor)

      // image.resize(256, 256); // resize
      image.resize({ w: newWidth, h: newHeight })

      const imageArrayBuffer = await image.getBuffer('image/png')

      return {
        buffer: imageArrayBuffer,
        scaleFactor,
        originalWidth: metadata.width,
        originalHeight: metadata.height
      }
    }

    return {
      buffer: imageBuffer,
      scaleFactor,
      originalWidth: metadata.width,
      originalHeight: metadata.height
    }
  }
