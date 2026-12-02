import React from 'react'

import { Button, Input, Tooltip, message } from 'antd'
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome'
// deep-path imports keep webpack from bundling the whole icon set
import { faCopy } from '@fortawesome/free-solid-svg-icons/faCopy'
import { faPen } from '@fortawesome/free-solid-svg-icons/faPen'

import clipboard from '@/common/clipboard'
import { fitFactorWithin } from '@/common/ts_utils'
import { MarkdownView } from '@/components/markdown_view'
import { openSettings } from '@/ext/common/tab'
import { isXModuleOcrAvailable } from '@/modules/ocr'
import { ConversationImage, ConversationItem, Sender } from './ai_conversation'

// resend sent prompt `promptId` as `text`, dropping it and every later entry
type EditPrompt = (promptId: string, text: string) => Promise<void>

interface AiChatMessageItemProps {
  item: ConversationItem
  onOpenSettings: () => void
  addConversation: (sender: Sender, message: string) => void
  // supplied while the chat's sent prompts are editable
  onEditPrompt?: EditPrompt
}

interface AiChatPromptTextProps {
  promptId: string
  message: string
  onEditPrompt: EditPrompt
}

interface AiChatCopyButtonProps {
  markdown: string
}

// the copy control's tooltip and accessible name
const COPY_AS_MARKDOWN_LABEL = 'Copy as markdown'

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
  const scale = up * fitFactorWithin({ width: w * up, height: h * up }, { width: VISION_IMAGE_MAX_WIDTH, height: VISION_IMAGE_MAX_HEIGHT })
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

// A sent prompt's text and its edit control. Editing turns the text into a
// box holding it: Enter or Resend sends the edit in the prompt's place,
// Shift+Enter inserts a newline as in the prompt box, and Escape or Cancel
// keeps the prompt as sent.
const AiChatPromptText = ({ promptId, message, onEditPrompt }: AiChatPromptTextProps) => {
  const [draft, setDraft] = React.useState<string | null>(null)
  const resend = (text: string) => {
    // a blank edit has nothing to send
    if (text.trim() === '') return
    setDraft(null)
    void onEditPrompt(promptId, text)
  }
  return draft === null ? (
    <>
      {message}
      <Tooltip title={<>Edit and resend this message<br />Drops every later message, then sends the edited text</>}>
        <Button className="prompt-edit-button" type="text" size="small" aria-label="Edit and resend this message" onClick={() => setDraft(message)}>
          <FontAwesomeIcon icon={faPen} />
        </Button>
      </Tooltip>
    </>
  ) : (
    <div className="prompt-editor">
      <Input.TextArea
        autoFocus
        aria-label="Edited message"
        autoSize={{ minRows: 1, maxRows: 6 }}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault()
            resend(draft)
          } else if (e.key === 'Escape') {
            e.preventDefault()
            setDraft(null)
          }
        }}
      />
      <div className="prompt-editor-actions">
        <Button size="small" onClick={() => setDraft(null)}>Cancel</Button>
        <Button size="small" type="primary" disabled={draft.trim() === ''} onClick={() => resend(draft)}>Resend</Button>
      </div>
    </div>
  )
}

// An AI answer's copy control: puts the answer's stored text, its raw
// markdown, on the clipboard and reports the outcome. It mutates no chat, so
// read-only tabs show it too.
const AiChatCopyButton = ({ markdown }: AiChatCopyButtonProps) => (
  <Tooltip title={COPY_AS_MARKDOWN_LABEL}>
    <Button
      className="response-copy-button"
      type="text"
      size="small"
      aria-label={COPY_AS_MARKDOWN_LABEL}
      onClick={() => {
        void clipboard.set(markdown).then(
          () => message.success('Copied as markdown'),
          (e: unknown) => message.error(`Copy as markdown failed: ${String(e)}`)
        )
      }}
    >
      <FontAwesomeIcon icon={faCopy} />
    </Button>
  </Tooltip>
)

// an entry's text: an AI answer as markdown with its copy control, a sent
// prompt with its edit control while prompts are editable, any other entry as logged
const renderMessageText = (item: ConversationItem, onEditPrompt: EditPrompt | undefined): React.ReactNode => {
  let text: React.ReactNode
  if (item.sender === 'AI') {
    text = (
      <>
        <MarkdownView text={item.message} />
        <AiChatCopyButton markdown={item.message} />
      </>
    )
  } else if (item.promptId !== undefined && onEditPrompt !== undefined) {
    text = <AiChatPromptText promptId={item.promptId} message={item.message} onEditPrompt={onEditPrompt} />
  } else {
    // a prompt saved before contexts were stored, a read-only or running chat, or a non-prompt entry
    text = item.message
  }
  return text
}

// one transcript entry: sender and text, plus the settings shortcut, upsell,
// XModule help, or vision image its message calls for
export const AiChatMessageItem = ({ item, onOpenSettings, addConversation, onEditPrompt }: AiChatMessageItemProps) => (
  <div className="ai-conversation-item">
    <div
      className={`${item.sender === 'Error' ? 'sender-error' : item.sender === 'You' ? 'sender-you' : item.sender === 'AI' ? 'sender-ai' : 'sender-action'}`}
    >
      <span className="sender">{`${item.sender}: `}</span>
      {renderMessageText(item, onEditPrompt)}
      {/* shortcut into the AI settings tab: missing/invalid API
          key errors, missing local model name, and the loop-limit
          notice (the max-loops setting lives there too) */}
      {(item.sender === 'Error' && /API key|model name/i.test(item.message)) ||
      /Loop Limit Reached/i.test(item.message) ? (
        <a
          href="#"
          style={{ marginLeft: '6px' }}
          onClick={(e) => {
            e.preventDefault()
            onOpenSettings()
          }}
        >
          Open AI settings
        </a>
      ) : null}
      {/* AI PRO upsell under the daily-limit error — the one
          moment the user is guaranteed to be looking. The log
          keeps the plain error; the clickable pitch lives here. */}
      {item.sender === 'Error' && /Daily free AI limit|E703/i.test(item.message) ? (
        <div className="ai-pro-banner">
          Increase your AI limit 10 times with our new AI PRO plan - more details at{' '}
          <a href="https://go.ui.vision/?help=aipro" target="_blank" rel="noreferrer">
            AI PRO
          </a>
          .
        </div>
      ) : null}
    </div>
    {item.sender === 'Error' && /XModule|native.*host|local OCR/i.test(item.message) && <div>
      <Button onClick={() => openSettings('desktop-automation')}>Install XModule</Button>
      <Button onClick={async () => { const available = await isXModuleOcrAvailable(true); addConversation('AI', available ? 'Local OCR is available. Your next message will use the updated capabilities.' : 'Local OCR is still unavailable. Check XModule installation and connection in Desktop Automation settings.'); }}>Check again</Button>
    </div>}
    {/* the vision image a save_element_image / save_relative_image
        step just created — the file name alone hides a wrong
        crop, and this is the moment the user can catch it */}
    {item.image ? (
      <div className="ai-vision-image">
        <img
          src={item.image.dataUrl}
          style={visionImageStyle(item.image)}
          alt={item.message}
          title="Click to open full size in a new tab"
          onClick={() => openImageFullSize(item.image!.dataUrl)}
        />
      </div>
    ) : null}
  </div>
)
