import React from 'react'

import { ConversationImage } from './ai_conversation'

// Minimal inline markdown for AI answers — just **bold** and `code`, the two
// forms the model actually uses in chat. Output is React nodes (no HTML
// injection); real newlines are preserved by white-space: pre-wrap in the scss.
export const renderInlineMarkdown = (text: string): React.ReactNode => {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g)
  return parts.map((part, i) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return <strong key={i}>{part.slice(2, -2)}</strong>
    }
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return <code key={i}>{part.slice(1, -1)}</code>
    }
    return part
  })
}

// On-screen size for an inline vision image. Crops arrive in raw device
// pixels, so a toolbar icon is ~30px — too small to judge — while a button
// crop from a HiDPI shot can be wider than the panel. Scale tiny ones UP to
// MIN_SIDE and large ones down to fit, aspect ratio preserved; an upscaled
// crop renders pixelated so icon edges stay readable instead of smearing.
const VISION_IMAGE_MIN_SIDE = 64
const VISION_IMAGE_MAX_WIDTH = 260
const VISION_IMAGE_MAX_HEIGHT = 220

export const visionImageStyle = ({ width, height }: ConversationImage): React.CSSProperties => {
  const w = Math.max(1, width)
  const h = Math.max(1, height)
  const up = Math.max(1, VISION_IMAGE_MIN_SIDE / Math.max(w, h))
  const scale = up * Math.min(1, VISION_IMAGE_MAX_WIDTH / (w * up), VISION_IMAGE_MAX_HEIGHT / (h * up))
  const rendering: 'pixelated' | 'auto' = scale > 1 ? 'pixelated' : 'auto'
  // WIDTH ONLY, height comes from the CSS (height: auto). The panel can be
  // dragged to its 260px minimum, narrower than this width plus the 56px of
  // container insets, and the stylesheet's max-width: 100% is what stops the
  // crop from putting a horizontal scrollbar across the whole transcript.
  // An inline height would beat that rule's height: auto and squash the
  // aspect ratio the moment max-width clamped the width — so the height is
  // left to the intrinsic ratio, which yields the same box when nothing
  // clamps (the scale below already honours both caps) and the right one when
  // something does. Floor at 1px: a crop clamped against the capture edge can
  // come back 600x1, and rounding its short side to 0 would render nothing.
  return {
    width: Math.max(1, Math.round(w * scale)),
    imageRendering: rendering
  }
}

// Open a chat image full-size in its own tab. The inline rendering is a few
// hundred px wide — fine for "is the red box on the right icon", useless for
// reading a full-desktop run screenshot. A data: URL cannot be a top-level
// page in Chrome, so it goes out as a blob URL; not revoked, because the tab
// may live (and be reloaded) long after any timer we could pick, and the
// backing bytes are already held in chat state anyway.
export const openImageFullSize = (dataUrl: string) => {
  try {
    const [meta, b64] = dataUrl.split(',')
    const mime = (meta.match(/^data:([^;]+)/) || [])[1] || 'image/png'
    const bytes = atob(b64)
    const arr = new Uint8Array(bytes.length)
    for (let i = 0; i < bytes.length; i++) arr[i] = bytes.charCodeAt(i)
    const url = URL.createObjectURL(new Blob([arr], { type: mime }))
    window.open(url, '_blank')
  } catch (e) {
    // a broken image is not worth an error dialog
  }
}
