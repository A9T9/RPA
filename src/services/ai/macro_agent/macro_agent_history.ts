import type { MacroAgentServiceParams } from './service'
import { buildAnthropicToolResultContent } from '@/services/ai/anthropic'

// A tool call whose result never got pushed poisons the history PERMANENTLY:
// MacroAgentService.messages survives the turn (only createNewChat clears it), and the
// API rejects every later request with "No tool output found for function
// call <id>" — the chat is dead until the user starts a new one. The tool
// executor catches its own errors, so the gap needs something else to go
// wrong between the assistant push and the tool push (the panel closing
// under logMessage, an aborted turn); rare in the wild, but the failure is
// terminal, so the history is repaired here instead of guarded there.
export const backfillMissingToolResults = (messages: any[]): void => {
  for (let i = 0; i < messages.length; i++) {
    const m: any = messages[i]
    if (m.role !== 'assistant' || !Array.isArray(m.tool_calls) || !m.tool_calls.length) continue

    // Everything belonging to this assistant turn: the role:"tool" answers
    // plus the "Image belonging to..." user companions. Providers require
    // the answers DIRECTLY after the assistant message, so a companion
    // interleaved between two answers (multi-tool turn whose early tool
    // returned a screenshot — written by versions before the deferred
    // image push in runOpenAICompatible) is itself the "No tool output found" poison, even
    // when nothing is missing. Collect the whole block, then rebuild it
    // as answers → stubs → companions.
    const answered = new Set<string>()
    const results: any[] = []
    const companions: any[] = []
    let outOfOrder = false
    let j = i + 1
    for (; j < messages.length; j++) {
      const next: any = messages[j]
      if (next.role === 'tool') {
        if (companions.length) outOfOrder = true
        answered.add(next.tool_call_id)
        results.push(next)
      } else if (isToolImageCompanion(next)) {
        companions.push(next)
      } else break
    }

    const missing = m.tool_calls.filter((c: any) => !answered.has(c.id))
    if (!missing.length && !outOfOrder) continue

    const stubs = missing.map((c: any) => ({
      role: 'tool',
      tool_call_id: c.id,
      content: 'The previous turn ended before this tool ran, so there is no result. Call it again if you still need it.'
    }))
    messages.splice(i + 1, j - (i + 1), ...results, ...stubs, ...companions)
  }
}

// the user message that carries a tool result's screenshot (see the
// deferred image push in runOpenAICompatible)
const isToolImageCompanion = (m: any): boolean =>
  !!m && m.role === 'user' && Array.isArray(m.content) &&
  m.content.some((p: any) => p && p.type === 'image_url') &&
  typeof m.content[0]?.text === 'string' &&
  m.content[0].text.startsWith('Image belonging to the')

// A chat that outgrows the model's context dies with a provider 400 and
// never recovers ("requested about 1,582,135 tokens ... maximum is
// 1,050,000" — the same user hit it twice, Aug 22 proxy logs; nothing
// client-side trimmed old turns, and production requests reach p99=342
// messages). Chars are the token proxy (~4:1); images are priced flat
// because base64 length wildly overstates their token cost. The budget is
// far above any healthy conversation — a stop-loss, not a tuner.
const HISTORY_CHAR_BUDGET = 2_000_000 // ~500k tokens
const TRIM_NOTE =
  '[Note: this chat grew past the context budget, so its OLDEST messages were removed. Ask the user again for anything from that early part you still need.]\n\n'

export const trimHistoryToBudget = (messages: any[], logMessage: MacroAgentServiceParams['logMessage']): void => {
  const cost = (m: any): number => {
    let n = 0
    if (typeof m.content === 'string') n += m.content.length
    else if (Array.isArray(m.content)) {
      for (const p of m.content) {
        if (p && typeof p.text === 'string') n += p.text.length
        else if (p && (p.type === 'image_url' || p.type === 'image')) n += 4000
        else n += JSON.stringify(p ?? '').length
      }
    }
    if (m.tool_calls) n += JSON.stringify(m.tool_calls).length
    return n
  }

  let total = 0
  for (const m of messages) total += cost(m)
  if (total <= HISTORY_CHAR_BUDGET) return

  // Walk forward dropping cost until under budget, then extend the cut to
  // the next SAFE boundary: a plain user message — never a role:"tool"
  // answer, an image companion, or an Anthropic tool_result carrier
  // (starting the kept history inside a tool exchange is the same protocol
  // poison the backfills above repair). The system prompt always stays.
  const first = (messages[0] as any)?.role === 'system' ? 1 : 0
  let cut = first
  while (cut < messages.length - 1 && total > HISTORY_CHAR_BUDGET) {
    total -= cost(messages[cut])
    cut++
  }
  const isSafeStart = (m: any): boolean =>
    !!m && m.role === 'user' && !isToolImageCompanion(m) &&
    !(Array.isArray(m.content) && m.content.some((p: any) => p && p.type === 'tool_result'))
  while (cut < messages.length - 1 && !isSafeStart(messages[cut])) cut++
  if (cut <= first || !isSafeStart(messages[cut])) return // nothing safely trimmable

  const removed = cut - first
  messages.splice(first, removed)
  // the note rides INSIDE the first kept user message — a standalone user
  // message would break Anthropic's strict role alternation
  const keep: any = messages[first]
  if (typeof keep.content === 'string') keep.content = TRIM_NOTE + keep.content
  else if (Array.isArray(keep.content)) keep.content = [{ type: 'text', text: TRIM_NOTE }, ...keep.content]
  logMessage(`Long chat: removed the ${removed} oldest messages to stay under the model context limit`, 'status')
}

// Screenshots pile up and nothing touched them below the 2M-char stop-loss:
// 2,571 images in 580 conversations of the 09-09 proxy drop, 1,710 of
// 9,301 run results carrying a picture (OPEN-ISSUES 44.7). An old picture is
// worthless to the model — the page has moved on — but rides along on every
// later request. Pruned in BATCHES on purpose: editing an old message breaks
// the provider's prompt cache from that point, so "keep only the last 3" on
// every turn would re-bill the whole tail each turn; letting them pile up to
// IMAGES_MAX and cutting back to IMAGES_KEEP breaks the cache once per ~5
// images. Both history formats: OpenAI image_url parts (the companion user
// message) and Anthropic image blocks (inside tool_result content).
const IMAGES_MAX = 8
const IMAGES_KEEP = 3
const IMAGE_STUB =
  '[screenshot removed — an older turn; the page has changed since. Take a new screenshot or browser_snapshot if you need to see the current state]'

export const pruneOldImages = (messages: any[], logMessage: MacroAgentServiceParams['logMessage']): void => {
  const isImg = (p: any) => !!p && (p.type === 'image_url' || p.type === 'image')
  const slots: Array<{ arr: any[], i: number }> = []
  for (const m of messages as any[]) {
    if (!m || !Array.isArray(m.content)) continue
    for (let i = 0; i < m.content.length; i++) {
      const p = m.content[i]
      if (isImg(p)) slots.push({ arr: m.content, i })
      else if (p && p.type === 'tool_result' && Array.isArray(p.content)) {
        for (let j = 0; j < p.content.length; j++) if (isImg(p.content[j])) slots.push({ arr: p.content, i: j })
      }
    }
  }
  if (slots.length <= IMAGES_MAX) return
  const drop = slots.slice(0, slots.length - IMAGES_KEEP)
  for (const s of drop) s.arr[s.i] = { type: 'text', text: IMAGE_STUB }
  logMessage(`Long chat: ${drop.length} older screenshots removed from the history (the newest ${IMAGES_KEEP} stay)`, 'status')
}

// Anthropic-format twin: tool_use blocks live in assistant content arrays
// and their answers are tool_result blocks in the NEXT user message. The
// mid-loop abandon path (generation change during a tool run) returns
// before the collected results are pushed, and unlike the OpenAI side
// there was no repair for that — the dangling tool_use then 400s every
// later request of the chat, permanently (Aug 12 field data shows exactly
// this failure class staying stuck across an hour of retries).
export const backfillMissingToolResultsAnthropic = (messages: any[]): void => {
  for (let i = 0; i < messages.length; i++) {
    const m: any = messages[i]
    if (m.role !== 'assistant' || !Array.isArray(m.content)) continue
    const uses = m.content.filter((b: any) => b && b.type === 'tool_use')
    if (!uses.length) continue

    const next: any = messages[i + 1]
    const nextIsResults =
      next && next.role === 'user' && Array.isArray(next.content) &&
      next.content.some((b: any) => b && b.type === 'tool_result')
    const answered = new Set(
      nextIsResults
        ? next.content.filter((b: any) => b && b.type === 'tool_result').map((b: any) => b.tool_use_id)
        : []
    )
    const missing = uses.filter((u: any) => !answered.has(u.id))
    if (!missing.length) continue

    const stubs = buildAnthropicToolResultContent(
      missing.map((u: any) => ({
        toolUseId: u.id,
        toolName: u.name,
        text: 'The previous turn ended before this tool ran, so there is no result. Call it again if you still need it.'
      }))
    )
    if (nextIsResults) {
      // every tool_use must be answered in that SAME user message
      next.content = [...stubs, ...next.content]
    } else {
      messages.splice(i + 1, 0, { role: 'user', content: stubs })
    }
  }
}
