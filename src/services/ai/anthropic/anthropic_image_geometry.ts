import { fitFactorWithin } from '@/common/ts_utils'
import type { VisionImageLimit } from '../vision_image_scale'

const MAX_WIDTH = 1280
const MAX_HEIGHT = 800

/**
 * The largest screenshot the Anthropic coordinate finder sends: the API accepts
 * at most 1280x800, so the factor fits both sides inside those bounds.
 */
export const ANTHROPIC_SCREEN_BOUNDS: VisionImageLimit = {
  fitFactor: (width, height) => fitFactorWithin({ width, height }, { width: MAX_WIDTH, height: MAX_HEIGHT })
}
