import Dexie, { Table } from 'dexie'
import type { AgentHistory } from '@/services/ai/macro_agent/service'

export type Sender = 'You' | 'AI' | 'Action' | 'Error'

// A vision image the agent just created, attached to the log line that
// announces it. Shown inline in the chat: the file name alone says nothing
// about WHAT was cropped, so a wrong crop stays invisible until the macro
// misbehaves. Raw pixel size travels along so the view can scale tiny icon
// crops up to something a human can actually judge.
export interface ConversationImage {
  dataUrl: string
  width: number
  height: number
}

export interface ConversationItem {
  sender: Sender
  message: string
  image?: ConversationImage
}

// One saved chat: what the panel shows plus the model context of its last
// finished turn, keyed by the id the panel assigns when the chat starts.
export interface ChatRecord {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  transcript: ConversationItem[]
  agent: AgentHistory
}

// Saved chats live in their own IndexedDB database, apart from the macro
// store in src/models/db.js, so neither schema versions with the other.
const chatDb = new Dexie('uiv-ai-chat')
chatDb.version(1).stores({ chats: 'id,updatedAt' })
const chatTable: Table<ChatRecord, string> = chatDb.table('chats')

export const CHAT_TITLE_MAX_LENGTH = 60

// Name a chat after its first prompt. A chat started by a panel notice rather
// than a prompt (setup gate, debug banner) takes its first message instead.
const titleTranscript = (transcript: ConversationItem[]): string => {
  const prompt = transcript.find((item) => item.sender === 'You')
  const named = prompt !== undefined ? prompt : transcript[0]
  if (named === undefined) {
    throw new Error('cannot title a chat from an empty transcript; its first save needs 1+ message')
  }
  return named.message.slice(0, CHAT_TITLE_MAX_LENGTH)
}

/**
 * Store the transcript and model context of chat `id`. The first save names
 * the chat and stamps its creation time; later saves keep both, so a title
 * set elsewhere survives the next message.
 */
export const saveChat = (id: string, transcript: ConversationItem[], agent: AgentHistory): Promise<void> =>
  chatDb.transaction('rw', chatTable, async () => {
    const stored = await chatTable.get(id)
    const updatedAt = Date.now()
    if (stored === undefined) {
      await chatTable.put({ id, title: titleTranscript(transcript), createdAt: updatedAt, updatedAt, transcript, agent })
    } else {
      await chatTable.put({ ...stored, updatedAt, transcript, agent })
    }
  })

/** Read chat `id`; undefined when no chat with that id is stored. */
export const getChat = (id: string): Promise<ChatRecord | undefined> => chatTable.get(id)

/** List every stored chat, most recently updated first. */
export const listChats = (): Promise<ChatRecord[]> => chatTable.orderBy('updatedAt').reverse().toArray()

/**
 * Retitle chat `id`, leaving its transcript, model context and History
 * position unchanged. Resolves false when no chat with that id is stored,
 * eg another panel page deleted it after the menu listed it.
 */
export const renameChat = async (id: string, title: string): Promise<boolean> =>
  (await chatTable.update(id, { title })) === 1

/** Remove chat `id` from history; a missing id leaves the store unchanged. */
export const deleteChat = (id: string): Promise<void> => chatTable.delete(id)
