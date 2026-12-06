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
  // a sent prompt's key to the model context stored when it was sent
  promptId?: string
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

// The model context chat `chatId` held when it sent prompt `promptId`, so an
// edited prompt resends from the context the original saw.
export interface PromptContext {
  chatId: string
  promptId: string
  agent: AgentHistory
}

// Saved chats live in their own IndexedDB database, apart from the macro
// store in src/models/db.js, so neither schema versions with the other.
const chatDb = new Dexie('uiv-ai-chat')
chatDb.version(1).stores({ chats: 'id,updatedAt' })
chatDb.version(2).stores({ promptContexts: '[chatId+promptId],chatId' })
const chatTable: Table<ChatRecord, string> = chatDb.table('chats')
const promptContextTable: Table<PromptContext, [string, string]> = chatDb.table('promptContexts')

// What the owner page of a chat tells the chat's viewer pages: it saved the
// chat, or its run status changed, null once the run settles.
export type ChatNotice = { kind: 'saved' } | { kind: 'status'; status: string | null }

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
 * set elsewhere survives the next message. Once stored, the chat's viewer
 * pages hear of the save.
 */
export const saveChat = async (id: string, transcript: ConversationItem[], agent: AgentHistory): Promise<void> => {
  await chatDb.transaction('rw', chatTable, async () => {
    const stored = await chatTable.get(id)
    const updatedAt = Date.now()
    if (stored === undefined) {
      await chatTable.put({ id, title: titleTranscript(transcript), createdAt: updatedAt, updatedAt, transcript, agent })
    } else {
      await chatTable.put({ ...stored, updatedAt, transcript, agent })
    }
  })
  announceChat(id, { kind: 'saved' })
}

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

/** Remove chat `id` and its prompt contexts from history; a missing id leaves the store unchanged. */
export const deleteChat = (id: string): Promise<void> =>
  chatDb.transaction('rw', chatTable, promptContextTable, async () => {
    await chatTable.delete(id)
    await promptContextTable.where('chatId').equals(id).delete()
  })

/** Store `agent` as the model context chat `chatId` held when it sent prompt `promptId`. */
export const savePromptContext = async (chatId: string, promptId: string, agent: AgentHistory): Promise<void> => {
  await promptContextTable.put({ chatId, promptId, agent })
}

/** Read the model context prompt `promptId` of chat `chatId` was sent under; undefined when none is stored. */
export const getPromptContext = async (chatId: string, promptId: string): Promise<AgentHistory | undefined> => {
  const stored = await promptContextTable.get([chatId, promptId])
  return stored?.agent
}

/** Remove the contexts of prompts `promptIds` in chat `chatId`; ids with none stored leave the store unchanged. */
export const deletePromptContexts = (chatId: string, promptIds: string[]): Promise<void> =>
  promptContextTable.bulkDelete(promptIds.map((promptId): [string, string] => [chatId, promptId]))

/**
 * Store a copy of chat `id` under a new id and resolve that id. The copy
 * keeps the stored transcript, the context each of its prompts was sent
 * under, and the model context of the original's last finished turn, takes
 * the original's title marked as a copy, and enters History as a new chat.
 * Rejects when no chat with that id is stored.
 */
export const cloneChat = (id: string): Promise<string> =>
  chatDb.transaction('rw', chatTable, promptContextTable, async () => {
    const stored = await chatTable.get(id)
    if (stored === undefined) {
      throw new Error(`cannot clone chat ${id}: no chat with that id is stored`)
    }
    const cloneId = crypto.randomUUID()
    const createdAt = Date.now()
    await chatTable.put({ ...stored, id: cloneId, title: `${stored.title} (copy)`, createdAt, updatedAt: createdAt })
    const contexts = await promptContextTable.where('chatId').equals(id).toArray()
    await promptContextTable.bulkPut(contexts.map((context) => ({ ...context, chatId: cloneId })))
    return cloneId
  })

// How a panel page holds a chat: the owner page alone runs and saves it;
// every other page showing it is a read-only viewer.
export type ChatAccess = 'owner' | 'viewer'

// Name the Web Locks lock that marks chat `id` as owned, and the broadcast
// channel its owner page talks to its viewer pages on. The browser shares
// both across every page of the extension and releases the lock when its
// page exits.
const chatScopeName = (id: string): string => `uiv-chat:${id}`

/** Deliver `notice` to every other page listening on chat `id`. */
export const announceChat = (id: string, notice: ChatNotice): void => {
  const channel = new BroadcastChannel(chatScopeName(id))
  channel.postMessage(notice)
  channel.close()
}

/**
 * Pass each notice another page announces on chat `id` to `onNotice`, until
 * the returned function stops listening.
 */
export const watchChat = (id: string, onNotice: (notice: ChatNotice) => void): (() => void) => {
  const channel = new BroadcastChannel(chatScopeName(id))
  channel.onmessage = (event: MessageEvent<ChatNotice>) => onNotice(event.data)
  return () => channel.close()
}

/**
 * Take ownership of chat `id` unless another page holds it. Resolves 'owner'
 * when granted, holding the lock until `release` resolves or the page exits;
 * resolves 'viewer' when another page owns the chat.
 */
export const acquireChatLock = (id: string, release: Promise<void>): Promise<ChatAccess> =>
  new Promise<ChatAccess>((resolve, reject) => {
    navigator.locks
      .request(chatScopeName(id), { ifAvailable: true }, (lock) => {
        let held: Promise<void> | undefined
        if (lock === null) {
          resolve('viewer')
          held = undefined
        } else {
          resolve('owner')
          held = release
        }
        return held
      })
      .catch(reject)
  })

/**
 * Queue for ownership of chat `id` behind its current owner. On grant,
 * `onGrant` runs and the lock stays held until the promise it returns
 * resolves or the page exits; the returned promise settles with that release.
 */
export const waitForChatLock = (id: string, onGrant: () => Promise<void>): Promise<void> =>
  navigator.locks.request(chatScopeName(id), onGrant)

/**
 * Run `action` on chat `id` while holding its lock, so no owner page rewrites
 * the record during it. Resolves false without running `action` when another
 * page owns the chat.
 */
export const runWithChatLock = (id: string, action: () => Promise<void>): Promise<boolean> =>
  navigator.locks.request(chatScopeName(id), { ifAvailable: true }, async (lock) => {
    let ran: boolean
    if (lock === null) {
      ran = false
    } else {
      await action()
      ran = true
    }
    return ran
  })
