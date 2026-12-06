import Anthropic from '@anthropic-ai/sdk'
import { reportUsage } from '@/services/usage'
import type { AIProviderConfig } from '../computer_use/service'
import type { MacroAgentToolResult } from './tools'
import { backfillMissingToolResultsAnthropic, pruneOldImages, trimHistoryToBudget } from './macro_agent_history'
import type { ProviderTurn } from './service'

/**
 * Run one agent turn on the Anthropic Messages API.
 * @param turn history, callbacks, tools and orphan check of this turn
 * @param providerConfig resolved Anthropic provider: key, endpoint and model
 * @param userText the user's message for this turn
 */
export const runAnthropic = async (turn: ProviderTurn, providerConfig: AIProviderConfig, userText: string): Promise<void> => {
  const anthropic = new Anthropic({ apiKey: providerConfig.apiKey, baseURL: providerConfig.baseURL, dangerouslyAllowBrowser: true })

  const tools = turn.toolDefs().map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters
  }))

  backfillMissingToolResultsAnthropic(turn.messages)
  // the backfill may have ended the history on a stub user message, and
  // Anthropic requires strictly alternating roles — merge instead of
  // pushing a second consecutive user message
  const lastMsg: any = turn.messages[turn.messages.length - 1]
  if (lastMsg && lastMsg.role === 'user' && Array.isArray(lastMsg.content)) {
    lastMsg.content.push({ type: 'text', text: userText })
  } else {
    turn.messages.push({ role: 'user', content: [{ type: 'text', text: userText }] })
  }
  trimHistoryToBudget(turn.messages, turn.params.logMessage)
  pruneOldImages(turn.messages, turn.params.logMessage)

  for (let loop = 0; loop < turn.maxLoops; loop++) {
    if (turn.params.shouldStop()) return

    // cache the growing history: strip old markers, mark the newest block
    const messagesWithCache = turn.messages.map((m: any) => ({
      ...m,
      content: Array.isArray(m.content)
        ? m.content.map((block: any) => {
            if (block && typeof block === 'object' && block.cache_control) {
              const { cache_control, ...rest } = block
              return rest
            }
            return block
          })
        : m.content
    }))
    const lastMessage = messagesWithCache[messagesWithCache.length - 1]
    if (lastMessage && Array.isArray(lastMessage.content) && lastMessage.content.length > 0) {
      const lastIndex = lastMessage.content.length - 1
      const lastBlock = lastMessage.content[lastIndex]
      if (lastBlock && typeof lastBlock === 'object') {
        lastMessage.content[lastIndex] = { ...lastBlock, cache_control: { type: 'ephemeral' } }
      }
    }

    turn.params.logMessage(`Calling API (Anthropic ${providerConfig.model})`, 'status')

    // 16384, not 4096: a set_macro carrying a real script IS the output.
    // The 27KB accuracy-range demo is ~8k tokens, so under the old 4096 cap
    // every faithful refactor truncated at max_tokens — which non-streaming
    // Anthropic delivers as a tool_use with EMPTY input. Opus retried the
    // "empty" call ten times before giving up (benchmark T9, 2026-08-13).
    const response = await anthropic.messages.create({
      model: providerConfig.model,
      max_tokens: 16384,
      system: [{ type: 'text', text: turn.systemPrompt(), cache_control: { type: 'ephemeral' } } as any],
      tools: tools as any,
      messages: messagesWithCache
    })

    // stopped or abandoned while waiting: discard the whole response.
    // Nothing of it has been pushed yet, so the history stays consistent
    // (it simply ends at the user message).
    if (turn.orphaned() || turn.params.shouldStop()) return

    const usage: any = (response as any).usage
    const cachedTokens = usage?.cache_read_input_tokens || 0
    const cachedText = cachedTokens > 0 ? ` / ${cachedTokens} cached` : ''
    turn.params.logMessage(`API call complete (tokens: ${usage?.input_tokens ?? '?'} in${cachedText} / ${usage?.output_tokens ?? '?'} out)`, 'status')

    if (response.content?.length) reportUsage('ai', 'own-key')
    turn.messages.push({ role: 'assistant', content: response.content })

    for (const block of response.content) {
      if ((block as any).type === 'text' && (block as any).text) {
        turn.params.logMessage((block as any).text, 'ai')
      }
    }

    // A response cut off at the token limit delivers its unfinished
    // tool_use with empty input — executing that produces a misleading
    // "requires script" error and the model re-sends the same doomed call.
    // Name the real problem instead, visibly and to the model.
    const truncated = (response as any).stop_reason === 'max_tokens'
    if (truncated) {
      turn.params.logMessage('The response hit the output-token limit — a tool call this turn may have arrived incomplete', 'status')
    }

    const toolUses = response.content.filter((b: any) => b.type === 'tool_use')
    if (!toolUses.length) return

    const toolResults: any[] = []
    const errorScreenBlocks: any[] = []
    for (const toolUse of toolUses as any[]) {
      if (turn.orphaned()) return
      // Stop pressed mid-turn: the assistant message with its tool_use
      // blocks is already in the history, so every id still needs an
      // answer — an unanswered tool_use poisons the chat permanently
      // (see backfillMissingToolResults for the OpenAI-side twin).
      if (turn.params.shouldStop()) {
        toolResults.push({
          type: 'tool_result',
          tool_use_id: toolUse.id,
          content: [{ type: 'text', text: 'Stopped by the user before this tool ran.' }]
        })
        continue
      }

      if (truncated && (!toolUse.input || !Object.keys(toolUse.input).length)) {
        turn.params.logMessage(`${toolUse.name} — arrived empty: the response was cut off at the output-token limit`, 'ai', 'action')
        toolResults.push({
          type: 'tool_result',
          tool_use_id: toolUse.id,
          content: [{ type: 'text', text: 'This tool call arrived EMPTY — your response hit the output-token limit before the arguments finished, so nothing was executed. Resend the call once; if it truncates again, the payload is too large for one response — send a shorter script (trim comments) or split the change into smaller edits.' }],
          is_error: true
        })
        continue
      }

      const why = toolUse.input && toolUse.input.why ? String(toolUse.input.why) : ''
      turn.params.logMessage(why ? `${toolUse.name} — ${why}` : toolUse.name, 'ai', 'action')
      const result: MacroAgentToolResult = await turn.tools.execute(toolUse.name, toolUse.input)
      if (turn.orphaned()) return

      const content: any[] = [{ type: 'text', text: result.text }]
      if (result.base64Image) {
        const image = {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: result.base64Image }
        }

        // Anthropic refuses a tool_result marked is_error that holds any
        // non-text block, so a failed tool's screenshot follows the tool
        // results in the same user message, captioned with its call;
        // isError is true for a failure and false or absent for success.
        if (result.isError === true) {
          errorScreenBlocks.push({ type: 'text', text: `Screen after the failed ${toolUse.name} call:` }, image)
        } else {
          content.push(image)
        }
      }

      toolResults.push({
        type: 'tool_result',
        tool_use_id: toolUse.id,
        content,
        is_error: !!result.isError
      })
    }

    turn.messages.push({ role: 'user', content: [...toolResults, ...errorScreenBlocks] })
  }

  turn.params.logMessage('E501: AI stopped after 50 loops. Send a follow-up request to continue, or split the task into smaller steps.', 'ai')
}
