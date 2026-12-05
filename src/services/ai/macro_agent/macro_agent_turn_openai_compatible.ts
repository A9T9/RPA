import { reportUsage } from '@/services/usage'
import { getXModuleVersion } from '@/services/xmodules2/routing'
import Ext from '@/common/web_extension'
import { store } from '@/redux'
import { chatCompletionsUrl } from '@/common/uiv_link'
import { getAIProviderConfig } from '../computer_use/service'
import { uivInstallHeader } from '../uivision_free_tier'
import { openrouterReasoningParam, isReasoningMandatoryError, markReasoningMandatory } from '../openai_compatible/reasoning'
import { parseToolCallArgumentsLenient, describeJsonParseError } from './tools'
import type { MacroAgentToolResult } from './tools'
import { backfillMissingToolResults, pruneOldImages, trimHistoryToBudget } from './macro_agent_history'
import type { ProviderTurn } from './service'

// Server-served prompt contract version (HANDOVER-server-prompt-extension.md
// in the uivision-ai-proxy repo). On the Ui.Vision tier with the default
// prompt, requests carry a "UIV-PROMPT: v<n>" stub instead of the full ~114 KB
// system prompt and the literal string "UIV-TOOLS" instead of the tool
// schemas; the proxy expands both from its prompts/ files. Bump the version
// ONLY when the tool contract or prompt STRUCTURE changes (new/removed tool,
// changed schema) — wording-only prompt changes are a server-side file edit
// and need no bump. Release rule: regenerate and deploy the proxy's files
// (make-prompts.js) BEFORE shipping an extension release that changes
// DEFAULT_MACRO_AGENT_SYSTEM_PROMPT or MACRO_AGENT_TOOLS.
const UIV_PROMPT_STUB_VERSION = 1

/**
 * Run one agent turn on an OpenAI-compatible chat completions endpoint.
 * @param turn history, callbacks, tools and orphan check of this turn
 * @param baseURL endpoint base URL
 * @param apiKey bearer key; an empty key sends no Authorization header
 * @param model model name sent in each request
 * @param userText the user's message for this turn
 * @param providerLabel provider name shown in status lines
 * @param provider provider id from Settings > AI
 */
export const runOpenAICompatible = async (
  turn: ProviderTurn,
  baseURL: string,
  apiKey: string,
  model: string,
  userText: string,
  providerLabel: string,
  provider: string
): Promise<void> => {
  const tools = turn.toolDefs().map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.parameters }
  }))

  // Server-served prompt (see UIV_PROMPT_STUB_VERSION above): only for the
  // Ui.Vision tier — other providers never contact our proxy — and only with
  // the DEFAULT prompt: a user override is a deliberate choice and keeps
  // being sent in full (the proxy never touches a system message that does
  // not start with "UIV-PROMPT:").
  // DEV SWITCH (Settings > AI, aiDevLocalPrompt / bridge dev_local_prompt):
  // send THIS BUILD's prompt instead of the stub, so prompt edits are
  // testable on the Ui.Vision tier without a proxy deploy. Without it, an
  // edited local prompt silently runs against the server's OLD copy —
  // which invalidates benchmark comparisons without any visible sign.
  const devLocalPrompt = !!store.getState().config.aiDevLocalPrompt
  const isUiVisionDefaultPrompt =
    provider === 'uivision' && !devLocalPrompt && !(store.getState().config.aiMacroAgentSystemPrompt || '').trim()
  if (devLocalPrompt && provider === 'uivision') {
    turn.params.logMessage('DEV: sending the local build\'s prompt (server-served prompt skipped)', 'status')
  }

  // The history always holds the FULL prompt — the stub is substituted at
  // request-build time only, so provider switches mid-chat and the E712
  // retry stay trivial. Everything after the stub's first line (the
  // Environment sentence) is appended verbatim to the server-side prompt,
  // keeping the proxy's env-metrics parsing contract intact.
  const toStub = (full: string): string => {
    const at = full.lastIndexOf('\n\nEnvironment: ')
    return `UIV-PROMPT: v${UIV_PROMPT_STUB_VERSION}\n${at < 0 ? '' : full.slice(at + 2)}`
  }

  const buildRequestBody = (useStub: boolean): any => {
    const body: any = {
      model,
      messages: useStub
        ? turn.messages.map((m, i) => (i === 0 && m.role === 'system' ? { ...m, content: toStub(String(m.content)) } : m))
        : turn.messages,
      tools: useStub ? 'UIV-TOOLS' : tools,
      // 16384, not 4096: a set_macro carrying a real script IS the output —
      // under 4096 a big script truncated mid-arguments, which this path
      // sees as invalid tool-call JSON (benchmark T9, 2026-08-13)
      max_tokens: 16384,
      temperature: 0
    }
    // reasoning off for OpenRouter (unified param, only sent there): keeps
    // thinking tokens from eating the max_tokens budget of long tool calls
    // and measurably improves rule-following (see openai_compatible/sampling.ts)
    if (/openrouter\.ai/i.test(baseURL)) body.reasoning = openrouterReasoningParam(model)
    return body
  }

  if (turn.messages.length === 0) {
    // Start the conversation with current capabilities; refresh them on subsequent turns too.
    turn.messages.push({ role: 'system', content: turn.systemPrompt() })
  }
  if (turn.messages[0]?.role === 'system') turn.messages[0].content = turn.systemPrompt()
  backfillMissingToolResults(turn.messages)
  turn.messages.push({ role: 'user', content: [{ type: 'text', text: userText }] })
  trimHistoryToBudget(turn.messages, turn.params.logMessage)
  pruneOldImages(turn.messages, turn.params.logMessage)

  const turnEngine = store.getState().config.uivisionEngine === 'advanced' ? 'advanced' : 'standard'
  let emptyReplyNudges = 0
  for (let loop = 0; loop < turn.maxLoops; loop++) {
    if (turn.params.shouldStop()) return

    // uivision: the server picks the model — show only the provider label
    // (startsWith, so "Ui.Vision AI PRO" does not start leaking the
    // placeholder model name into the chat)
    turn.params.logMessage(providerLabel.startsWith('Ui.Vision AI') ? `Calling API (${providerLabel})` : `Calling API (${providerLabel} ${model})`, 'status')

    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`
    headers['X-Title'] = 'Ui.Vision RPA'
    // device id — our proxy only; on PRO the Bearer header is the account key
    Object.assign(headers, uivInstallHeader(baseURL))
    if (provider === 'uivision') headers['X-UIV-Engine'] = turnEngine
    // the chat writes and fixes macros: it needs instruction-following and
    // code, not spatial grounding — a different model choice from aiScreenXY
    headers['X-UIV-Task'] = 'aichat'
    // build cohort marker (retention.md 9.4) — hint, not a trust boundary
    headers['X-UIV-Version'] = Ext.runtime.getManifest().version
    headers['X-UIV-XModule-Version'] = getXModuleVersion()

    let res = await fetch(chatCompletionsUrl(baseURL), {
      method: 'POST',
      headers,
      body: JSON.stringify(buildRequestBody(isUiVisionDefaultPrompt))
    })
    // Failed/empty responses can still consume provider credit.
    if (provider === 'uivision') window.dispatchEvent(new Event('uiv-allowance-changed'))

    // E712: the proxy got the stub but has no prompt/tools files loaded (bad
    // deploy) — it refuses to forward, because a bare stub reaching the
    // model would produce garbage with no error anywhere. The full prompt is
    // in the binary anyway: retry once with it, so a botched server deploy
    // degrades to current behavior instead of an outage.
    if (!res.ok && isUiVisionDefaultPrompt) {
      const errBody = await res.text().catch(() => '')
      if (!errBody.includes('E712')) {
        throw new Error(`HTTP ${res.status}: ${errBody.slice(0, 400)}`)
      }
      res = await fetch(chatCompletionsUrl(baseURL), {
        method: 'POST',
        headers,
        body: JSON.stringify(buildRequestBody(false))
      })
    }

    // Models that refuse reasoning-off (HTTP 400 "Reasoning is mandatory",
    // e.g. gemini-3.7-flash): remember the model, rebuild the body — it now
    // gets {effort:'low'} — and retry once.
    if (!res.ok && /openrouter\.ai/i.test(baseURL)) {
      const errBody = await res.text().catch(() => '')
      if (!isReasoningMandatoryError(res.status, errBody)) {
        throw new Error(`HTTP ${res.status}: ${errBody.slice(0, 400)}`)
      }
      markReasoningMandatory(model)
      res = await fetch(chatCompletionsUrl(baseURL), {
        method: 'POST',
        headers,
        body: JSON.stringify(buildRequestBody(isUiVisionDefaultPrompt))
      })
    }

    if (!res.ok) {
      const body = await res.text().catch(() => '')
      throw new Error(`HTTP ${res.status}: ${body.slice(0, 400)}`)
    }

    window.dispatchEvent(new Event('uiv-allowance-changed'))
    const data = await res.json()

    // stopped or abandoned while waiting: discard the whole response —
    // nothing of it has been pushed yet, so the history stays consistent
    if (turn.orphaned() || turn.params.shouldStop()) return

    const message = data?.choices?.[0]?.message
    if (!message) {
      throw new Error(`Empty response from model: ${JSON.stringify(data).slice(0, 400)}`)
    }

    // finish_reason "length" = the response was cut off at max_tokens; a
    // tool call in it likely carries truncated (= unparseable) arguments
    const responseTruncated = data?.choices?.[0]?.finish_reason === 'length'
    if (responseTruncated) {
      turn.params.logMessage('The response hit the output-token limit — a tool call this turn may have arrived incomplete', 'status')
    }

    const usage = data.usage
    turn.params.logMessage(
      `API call complete (tokens: ${usage?.prompt_tokens ?? '?'} in / ${usage?.completion_tokens ?? '?'} out)`,
      'status'
    )

    // some providers return content as an array of parts instead of a string
    const contentText =
      typeof message.content === 'string'
        ? message.content
        : Array.isArray(message.content)
          ? message.content
              .filter((p: any) => p && p.type === 'text' && p.text)
              .map((p: any) => p.text)
              .join('\n')
          : ''
    if (contentText && contentText.trim()) {
      turn.params.logMessage(contentText, 'ai')
    }

    if (contentText.trim() || message.tool_calls?.length) reportUsage('ai', provider === 'uivision' ? (getAIProviderConfig().tier === 'pro' ? 'pro' : 'free') : provider === 'local' ? 'local' : 'own-key')
    turn.messages.push({ role: 'assistant', content: message.content ?? '', tool_calls: message.tool_calls })

    const toolCalls = message.tool_calls || []
    if (!toolCalls.length) {
      // No tool call AND no text: that is never a useful final answer — the
      // turn would just end with the user seeing NOTHING (gemini-3.7-flash
      // did this repeatedly after image-bearing tool results, benchmark
      // 2026-08-25). Nudge the model to continue, visibly and at most twice
      // per turn, so a persistent-empty model still terminates.
      if (!contentText.trim() && emptyReplyNudges < 2) {
        emptyReplyNudges++
        turn.params.logMessage('The model returned an empty reply — asking it to continue', 'status')
        turn.messages.push({
          role: 'user',
          content: [{
            type: 'text',
            text: 'Your last reply was empty — no text and no tool call, so the user saw nothing. Continue the task with the next tool call; if you are done or stuck, say so in text: report what was achieved, what failed, and what you would try next.'
          }]
        })
        continue
      }
      if (!contentText.trim()) throw new Error('The AI returned no text or action after two retries. Your saved macro is unchanged by this empty reply. Try again or choose another engine.')
      return
    }
    // tool-result images are pushed AFTER the whole tool block (see below)
    const deferredImages: any[] = []

    for (const toolCall of toolCalls) {
      if (turn.orphaned()) return
      // Stop pressed mid-turn: the assistant message with its tool_calls is
      // already in the history, so every id still needs a role:"tool"
      // answer — an unanswered call poisons the chat (backfill would repair
      // it on the next send, but answering now keeps the history clean)
      if (turn.params.shouldStop()) {
        turn.messages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: 'Stopped by the user before this tool ran.'
        })
        continue
      }

      // The arguments string is model-emitted JSON, and a large "script"
      // value is escaping-hostile (nested template literals, quotes,
      // backslashes) — the dominant failure was models resending broken
      // payloads invisibly until they gave up (2026-08-13, benchmark T9).
      // Three defenses, in order: the lenient repair that already saves
      // macro_json payloads, a VISIBLE action line when the call still
      // cannot be read (a silently skipped call looks like "no attempt" in
      // the transcript), and an error echo that points AT the broken spot
      // instead of echoing the first 200 chars of a 10KB payload.
      const rawArgs = toolCall.function?.arguments || '{}'
      let args: any = {}
      try {
        args = JSON.parse(rawArgs)
      } catch (parseError) {
        try {
          args = parseToolCallArgumentsLenient(rawArgs)
          turn.params.logMessage(
            `${toolCall.function?.name || 'tool'} — the call arrived with a broken JSON escape in its arguments; repaired automatically`,
            'status'
          )
        } catch (e) {
          const name = toolCall.function?.name || 'tool'
          const reason = responseTruncated ? 'the response was cut off at the output-token limit mid-arguments' : 'the arguments were not valid JSON'
          turn.params.logMessage(`${name} — rejected before it ran: ${reason}`, 'ai', 'action')
          turn.messages.push({
            role: 'tool',
            tool_call_id: toolCall.id,
            content: responseTruncated
              ? 'This tool call arrived CUT OFF — your response hit the output-token limit mid-arguments, so nothing was executed. Resend the call once; if it truncates again, the payload is too large for one response — send a shorter script (trim comments) or split the change into smaller edits.'
              : `Invalid tool arguments (not JSON): ${describeJsonParseError(rawArgs, parseError)}\n` +
                'Resend the SAME call with valid JSON arguments. If you are passing a program in "script": it is a PLAIN TEXT parameter — write real newlines and real quotes and let your serializer do the one round of escaping; these breaks are almost always a quote or backslash escaped by hand.'
          })
          continue
        }
      }

      const name = toolCall.function?.name
      const why = args && args.why ? String(args.why) : ''
      turn.params.logMessage(why ? `${name} — ${why}` : name, 'ai', 'action')
      const result: MacroAgentToolResult = await turn.tools.execute(name, args)
      if (turn.orphaned()) return

      turn.messages.push({
        role: 'tool',
        tool_call_id: toolCall.id,
        content: result.text
      })

      // images cannot ride inside role:"tool" messages portably — but they
      // must NOT be pushed here either: OpenAI-format providers require
      // every tool answer DIRECTLY after the assistant message, and a
      // user message interleaved between two answers of a multi-tool turn
      // 400s every later request with "No tool output found for function
      // call ..." — the permanently-stuck-chat class in the Aug 20/24
      // proxy logs. Collect, push after the block.
      if (result.base64Image) {
        deferredImages.push({
          role: 'user',
          content: [
            { type: 'text', text: `Image belonging to the ${name} tool result above:` },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${result.base64Image}` } }
          ]
        })
      }
    }

    turn.messages.push(...deferredImages)
  }

  turn.params.logMessage('E501: AI stopped after 50 loops. Send a follow-up request to continue, or split the task into smaller steps.', 'ai')
}
