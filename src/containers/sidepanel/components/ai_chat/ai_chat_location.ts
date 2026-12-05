import { PANEL_CHAT_PARAM } from '@/ext/common/tab'

// read the chat id the page URL names; a URL naming none (no or empty
// ?chat=) gets a fresh id, which componentDidMount writes back
export const chatIdFromLocation = (): string => {
  const urlChatId = new URLSearchParams(window.location.search).get(PANEL_CHAT_PARAM)
  let chatId: string
  if (urlChatId === null || urlChatId === '') {
    chatId = crypto.randomUUID()
  } else {
    chatId = urlChatId
  }
  return chatId
}

// bind the page URL to CHAT_ID so a reload shows the same chat; other query
// parameters and the hash (#debugbluebutton) stay
export const writeChatIdToLocation = (chatId: string): void => {
  const url = new URL(window.location.href)
  url.searchParams.set(PANEL_CHAT_PARAM, chatId)
  window.history.replaceState(null, '', url.pathname + url.search + url.hash)
}
