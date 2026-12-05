import { store } from '@/redux'
import csIpc from '@/common/ipc/ipc_cs'
import { toJSONString } from '@/common/convert_utils'
import { isFirefox } from '@/common/dom_utils'
import { isMac, isWindows } from '@/common/ts_utils'
import { STARTER_SCRIPT } from '@/config/preinstall_js_scripts'
import { delayMs } from '@/common/utils'
import { getXModule2API } from '@/services/xmodules2/native'
import { isXModuleOcrAvailable } from '@/modules/ocr'
import { NO_ANTHROPIC_API_KEY_ERROR } from '../anthropic'
import { getAIProviderConfig } from '../computer_use/service'
import { ensureAllUrlsPermission } from '@/common/firefox_permission'
import { isFreeTierConsentPending, mapUIVisionFreeTierError } from '../uivision_free_tier'
import { ComputerUseMessageType } from '../computer_use/model'
import { MACRO_AGENT_TOOLS, MacroAgentTools, LoggedImage, isUntouchedPreinstallDemo } from './tools'
import { runAnthropic } from './macro_agent_turn_anthropic'
import { runOpenAICompatible } from './macro_agent_turn_openai_compatible'
import { MACRO_AGENT_SYSTEM_PROMPT } from '@macro-agent-prompt'

// Agent that builds and fixes Ui.Vision macros from the AI chat tab.
// It replaces the old computer-use chat: instead of clicking coordinates on
// screenshots, the model edits the macro in the editor, runs it through the
// real player, reads the logs, and iterates. Works with all configured
// providers (Anthropic native tools, OpenAI-compatible function tools).

// The built-in system prompt. Users can override it in Settings > AI (stored
// in config.aiMacroAgentSystemPrompt; empty = use this default, so prompt
// improvements shipped in updates reach everyone who didn't customize it).
// The default system prompt is resolved at BUILD time via the
// @macro-agent-prompt alias: prompt_full.PRIVATE.ts when present (private dev
// repo), prompt_basic.ts otherwise (public open-source copy, and any build
// with PUBLIC_BUILD=1 — which is how store releases are made, so the shipped
// bundle matches the open repo). On the Ui.Vision tier the server serves the
// full prompt either way via the UIV-PROMPT stub (macro_agent_turn_openai_compatible.ts); own-key providers and
// the E712 fallback use whatever this build embeds.
export const DEFAULT_MACRO_AGENT_SYSTEM_PROMPT = MACRO_AGENT_SYSTEM_PROMPT

// effective system prompt: the user's override from Settings > AI, or the
// default — plus the runtime environment (browser + XModule state), so the
// model knows e.g. that uiv.browser.* cannot work here on Firefox, and whether
// XClick/XType would run or fail with Error #301
// Firefox has no debugger API, so the uiv.browser.* tier does not exist there
// and set_macro refuses a script that calls it. The Environment sentence at
// the END of the prompt said so — and 52 of 117 Firefox installs in the 09-09
// proxy drop still got the refusal, about 6 times per chat, the model
// re-offending inside the same conversation (OPEN-ISSUES 44.1). So on Firefox
// the prompt gets a banner at the TOP and the uiv.browser.* bullet is replaced;
// the tool descriptions stop naming uiv.browser.click. The proxy applies the
// same overlay to the prompt it serves (aiproxy.js applyFirefoxOverlay, keyed
// on the Environment tail the client appends); this one covers own-key
// providers, where the extension sends the full prompt itself.
export const FIREFOX_PROMPT_BANNER =
  'THIS INSTALL RUNS FIREFOX — uiv.browser.* DOES NOT EXIST HERE. Firefox gives extensions no debugger API, so uiv.browser.click / type / hover / press / down / up / move are refused by set_macro and create_macro before the script runs. ' +
  'Clicks are uiv.page.click, typing is uiv.page.fill (keys as text: uiv.page.fill(field, \'${KEY_ENTER}\')), and real OS input is uiv.desktop.* (needs the XModule). Wherever this prompt mentions uiv.browser.*, read uiv.page.* instead.\n\n'
const FIREFOX_BROWSER_BULLET = '$1NOT AVAILABLE IN FIREFOX (this install): every uiv.browser.* call is refused before the script runs — use uiv.page.* (synthetic DOM events) or uiv.desktop.* (XModule) instead.'
export const applyFirefoxPromptOverlay = (prompt: string, firefox: boolean = isFirefox()): string => {
  if (!firefox) return prompt
  return FIREFOX_PROMPT_BANNER + prompt.replace(/^( {2}\* uiv\.browser\.\* — ).*$/m, FIREFOX_BROWSER_BULLET)
}
export const applyFirefoxToolOverlay = <T,>(defs: T, firefox: boolean = isFirefox()): T =>
  firefox ? JSON.parse(JSON.stringify(defs).replace(/uiv\.browser\.click/g, 'uiv.page.click')) : defs
const agentToolDefs = () => applyFirefoxToolOverlay(MACRO_AGENT_TOOLS)

const getSystemPrompt = (xmoduleStatus: string, localOcrAvailable: boolean): string => {
  const override = (store.getState().config.aiMacroAgentSystemPrompt || '').trim()
  const prompt = applyFirefoxPromptOverlay(override.length > 0 ? override : DEFAULT_MACRO_AGENT_SYSTEM_PROMPT)
  // The AI writes JS SCRIPTS, always — for new macros AND for fixes. In-format
  // table fixes generated user support and bug reports (fixes gone wrong), so
  // a table macro that needs fixing is converted to a script first; the
  // copy-on-write in set_macro keeps the user's original table file intact.
  // The classic command reference stays in the prompt above — it is what the
  // agent needs to READ the table macro it is converting, and uiv.run needs
  // the command list. If table generation is ever wanted back, this is the one
  // place that decides it.
  const jsFirstNote = '\n\nMACRO FORMAT — NOT A CHOICE: ALWAYS produce JS script macros. Never produce a command table ({"Commands": [...]}), whatever the "when script, when table" rule above says, and not even when the user asks for one — reply that the assistant writes JS scripts and build the script. HOW TO PASS IT: use the "script" parameter of create_macro/set_macro (with "name" on create_macro) and write the program as PLAIN JAVASCRIPT — real newlines, real quotes, no JSON escaping of any kind. Do NOT wrap it in macro_json: that makes you escape the program into a JSON string by hand, and a selector like css=[aria-label="Go"] or xpath=//a[contains(@id, \'x\')] then breaks the JSON. macro_json exists for command tables only. This includes FIXES: when the macro to fix or extend is a command-table macro, convert it to a JS script and fix it there in the same set_macro call — the change is saved as a new copy, the original table file is never modified; recommend the conversion in your summary (script fixes are far more reliable) rather than asking permission first. Preserve the targeting TECHNIQUE while converting (visual stays visual — see PRESERVE THE TECHNIQUE). The command reference above is what you need to READ the table macro you are converting, and for uiv.run(command, target, value), which reaches every classic command from inside a script. FORMAT the script as readable multi-line JavaScript — one statement per line, normal indentation — NEVER as a minified one-liner: it is what the user reads and edits in the editor, and a single-line script is rejected by set_macro/create_macro.'

  // OCR reader guidance for the AUTHOR (see the prompt's OCR section). The
  // engine is NEVER switched at runtime — a macro runs with exactly the
  // configured/requested engine — so the best available reader is suggested
  // HERE, at creation time, for the agent to write into the macro.
  const cfg = store.getState().config || {}
  const ocrEngine = cfg.ocrEngine
  const cloudHint = cfg.ocrSpaceApiKey
    ? "an OCR.Space API key IS configured — when local OCR reads badly, use {engine: 'ocrspace_engine2'} (finders/clicking) or {engine: 'ocrspace_engine3'} (best pure-text reads; x/y less accurate — coordinate fallback only when engine2 fails); both auto-detect the text language"
    : "NO OCR.Space API key configured — when local OCR reads badly (not even the anchor-word + uiv.offset trick helps), use the AI provider as OCR engine ({engine: 'aiprovider'} — integrated with findText/read like a cloud engine, billable, approximate coordinates), or uiv.ai.ask with a screenshot for pure reads; also mention that a FREE key from https://ocr.space/ocrapi entered under Settings > OCR is the stronger dedicated OCR"
  // JS scripts NAME the reader — engine numbers are classic-macro syntax and
  // are refused outright by uiv.ocr.* (resolveOcrEngine). This line is where
  // the agent learns which reader to write, so it must speak in names only:
  // a number leaking in here becomes a macro that fails on its first OCR step.
  const osLocalName = isMac() ? 'builtin_mac' : 'builtin_win'
  const engineName = ({ 98: 'builtin', 99: osLocalName, 90: 'aiprovider', 1: 'ocrspace_engine1', 2: 'ocrspace_engine2', 3: 'ocrspace_engine3' } as any)[ocrEngine] || 'builtin'
  const ocrNote = [1, 2, 3].includes(ocrEngine)
    ? `default reader is the OCR.Space cloud ('${engineName}')${ocrEngine === 1 ? " — 'ocrspace_engine1' reads worst of the cloud engines: write {engine: 'ocrspace_engine2'} (clicking) or {engine: 'ocrspace_engine3'} (pure reads) into OCR steps instead; both auto-detect the text language" : ''}`
    : ocrEngine === 90
      ? `default reader is the AI provider ('aiprovider' — billable, approximate word coordinates); the local OS reader ({engine: '${osLocalName}'}) is ${localOcrAvailable ? 'AVAILABLE — prefer it for finders/clicking (free, instant, exact boxes)' : 'not installed'}; ${cloudHint}`
      : `default reader is '${engineName}' (local); the OS reader ({engine: '${osLocalName}'}) is ${localOcrAvailable ? `AVAILABLE — write {engine: '${osLocalName}'} into EVERY uiv.ocr.* step you generate, browser scope included, as the DEFAULT, not as an escalation: it reads UI text (light-on-dark labels, small glyphs, autocomplete dropdowns) better than the cross-platform 'builtin' engine, and a macro that starts on the weaker reader usually comes back to you as 'OCR found nothing'. Omit the engine only when the XModule is absent` : 'not installed'}; ${cloudHint}`

  // OS matters for generated macros: modifier keys (KEY_CMD vs KEY_CTRL),
  // file-path conventions, and which XModule installer to recommend.
  // CONTRACT: the proxy parses the Environment line below for per-install
  // metrics (browser/OS/XModule) — see HANDOVER-env-logging.md in the
  // uivision-ai-proxy repo before rewording anything up to "OCR:".
  const osName = isWindows() ? 'Windows' : isMac() ? 'macOS' : 'Linux'
  return `${prompt}${jsFirstNote}\n\nEnvironment: the extension is running in ${isFirefox() ? 'Firefox' : 'a Chromium-based browser (Chrome/Edge)'} on ${osName}. RealUser Simulation XModule (needed for uiv.desktop.* and the classic X commands): ${xmoduleStatus}. OCR: ${ocrNote}.`
}

// uiv.desktop.* (and the classic X command family) needs the Desktop
// Automation native app (xmodule2). Probed once per chat turn (cheap
// native-messaging ping) so the prompt's Environment line reflects the
// current state.
const detectXModuleStatus = async (): Promise<string> => {
  try {
    const version = await Promise.race([
      getXModule2API().getVersion(),
      delayMs(3000).then(() => null as any)
    ])
    if (!version) return 'status unknown (detection timed out)'
    return `installed (version ${version || 'unknown'})`
  } catch (e) {
    return 'NOT installed'
  }
}

// Model context of one chat: the provider-format history plus the sampling
// key it was built under, so a chat reopened on another provider or model
// starts a fresh history the way a provider switch does.
export interface AgentHistory {
  samplingKey: string
  messages: any[]
}

export interface MacroAgentServiceParams {
  // the optional 4th argument carries a vision image a tool just created, so
  // the chat can show the crop and not just its file name
  logMessage: (
    message: string,
    userOrAi?: ComputerUseMessageType,
    isActionOrResult?: 'action' | 'result',
    image?: LoggedImage
  ) => void
  shouldStop: () => boolean
  captureScreenShotFunction: (opts?: { desktop?: boolean }) => Promise<ArrayBuffer>
}

// What one provider turn loop reads and extends: the chat history it appends
// to, the service's callbacks and tools, the loop cap, the system prompt and
// tool schemas, and whether a newer run or a new chat has orphaned the turn.
export interface ProviderTurn {
  messages: any[]
  params: MacroAgentServiceParams
  tools: MacroAgentTools
  maxLoops: number
  systemPrompt: () => string
  toolDefs: () => typeof MACRO_AGENT_TOOLS
  orphaned: () => boolean
}

export class MacroAgentService {
  private tools: MacroAgentTools
  // conversation history, in the currently-configured provider's format
  private messages: any[] = []
  // Bumped by every run() and by createNewChat(). Each run captures its own
  // generation and bails after every await if it no longer matches — so a
  // turn abandoned by "new chat" (or orphaned by a newer run) cannot log
  // into the fresh conversation or push into the just-cleared history.
  private generation = 0
  private samplingKey = ''
  // XModule install state shown in the system prompt's Environment line,
  // refreshed at the start of every run()
  private xmoduleStatus = 'status unknown'
  private localOcrAvailable = false

  constructor(private params: MacroAgentServiceParams) {
    this.tools = new MacroAgentTools({
      logMessage: params.logMessage,
      shouldStop: params.shouldStop,
      captureScreenShotFunction: params.captureScreenShotFunction,
      askFirefoxHostPermission: ensureAllUrlsPermission
    })
  }

  createNewChat = () => {
    this.abandonTurn()
    this.messages = []
  }

  /** Copy the model context so later turns leave the copy unchanged. */
  exportHistory = (): AgentHistory => ({
    samplingKey: this.samplingKey,
    messages: structuredClone(this.messages)
  })

  /** Replace the model context with a saved chat's, abandoning the turn in flight. */
  importHistory = (history: AgentHistory): void => {
    this.abandonTurn()
    this.messages = structuredClone(history.messages)
    this.samplingKey = history.samplingKey
  }

  // orphan the turn in flight: it loses the generation, so it stops logging
  // and pushing history; it also skips its own unmark, so the tab marker is
  // cleared here
  private abandonTurn = () => {
    this.generation++
    csIpc.ask('PANEL_AI_TAB_MARK', { marked: false }).catch(() => {})
  }

  private getMaxLoops(): number {
    return 50
  }

  /**
   * Build the state a provider loop needs for one turn of run generation GEN.
   * @param gen generation of the run the turn belongs to; createNewChat,
   *   importHistory and newer runs bump the service's generation past it
   */
  private providerTurn(gen: number): ProviderTurn {
    return {
      messages: this.messages,
      params: this.params,
      tools: this.tools,
      maxLoops: this.getMaxLoops(),
      systemPrompt: () => getSystemPrompt(this.xmoduleStatus, this.localOcrAvailable),
      toolDefs: agentToolDefs,
      orphaned: () => gen !== this.generation
    }
  }

  // Context the model gets along with the user's request: current macro + last logs
  private buildInitialContext(prompt: string): string {
    const state = store.getState()
    const { editing } = state.editor
    const src = editing.meta && editing.meta.src
    const name = src && src.name ? src.name : 'Untitled'

    const macroText = (() => {
      const script = (editing as any).script
      // the untouched starter tutorial (auto-seeded into an empty editor in
      // JS-first mode) is not user content — don't let the model anchor on it
      if (!src && typeof script === 'string' && script === STARTER_SCRIPT) {
        return '(the editor shows the untouched starter tutorial script — treat it as empty)'
      }
      // JS script macro: the program lives in `script`, Commands stays empty
      if (typeof script === 'string' && script.length) {
        return toJSONString({ name, commands: [], script } as any, { ignoreTargetOptions: true })
      }
      return editing.commands && editing.commands.length
        ? toJSONString({ name, commands: editing.commands }, { ignoreTargetOptions: true })
        : '(the editor is empty — no macro loaded)'
    })()

    // an untouched preinstalled demo was almost certainly auto-selected as
    // "first macro in the tree", not chosen by the user — say so, or the
    // model anchors on it for unrelated requests (the tic-tac-toe incident)
    const macroHeader = isUntouchedPreinstallDemo(editing)
      ? `Macro currently in the editor ("${name}") — NOTE: this is a PREINSTALLED DEMO macro the user has not edited; it was most likely auto-selected, not deliberately opened. Unless the user's request refers to it, it is unrelated context — do not run, modify or borrow from it:`
      : `Macro currently in the editor ("${name}"):`

    const logTail = (state.logs || [])
      .slice(-15)
      .map((l: any) => `[${l.type}] ${l.text}`)
      .join('\n')

    return [
      `User request: ${prompt}`,
      '',
      macroHeader,
      macroText,
      '',
      logTail ? `Most recent log lines:\n${logTail}` : '(no recent log entries)'
    ].join('\n')
  }

  run = async (prompt: string): Promise<void> => {
    // this run's generation; also instantly orphans any earlier run that is
    // somehow still in flight (stopped-but-awaiting-API turns must not revive
    // when a new send flips the panel's running flag back to true)
    const gen = ++this.generation
    const providerConfig = getAIProviderConfig()

    if (providerConfig.provider === 'uivision' && isFreeTierConsentPending(store.getState().config)) {
      throw new Error('One-time AI setup needed: choose the free Ui.Vision AI in the AI chat, or pick a provider in Settings > AI.')
    }
    if (providerConfig.provider === 'anthropic' && !providerConfig.apiKey) {
      throw new Error(NO_ANTHROPIC_API_KEY_ERROR)
    }
    if (providerConfig.provider === 'openrouter' && !providerConfig.apiKey) {
      throw new Error('No OpenRouter API key set. Please enter it in Settings > AI.')
    }
    if (providerConfig.provider === 'local' && !providerConfig.model) {
      throw new Error('No local AI model name set. Please enter it in Settings > AI.')
    }

    // provider/model switch invalidates the stored history format
    const key = `${providerConfig.provider}|${providerConfig.model}|${providerConfig.baseURL}`
    if (key !== this.samplingKey) {
      this.messages = []
      this.samplingKey = key
    }

    const isFirstTurn = this.messages.length === 0
    const userText = isFirstTurn ? this.buildInitialContext(prompt) : prompt

    this.xmoduleStatus = await detectXModuleStatus()
    // Local OCR availability is authoring-time info: the Environment line
    // tells the agent to WRITE {engine: 'xmodule'} into OCR steps when available —
    // the engine is never switched automatically at runtime
    this.localOcrAvailable = await isXModuleOcrAvailable().catch(() => false)

    if (gen !== this.generation) return

    // orange marker (tab group + border) on the browser tab for the whole
    // agent turn — same orange as the AI action text in the chat
    csIpc.ask('PANEL_AI_TAB_MARK', { marked: true }).catch(() => {})

    try {
      if (providerConfig.provider === 'anthropic') {
        await runAnthropic(this.providerTurn(gen), providerConfig, userText)
      } else {
        await runOpenAICompatible(this.providerTurn(gen), providerConfig.baseURL, providerConfig.apiKey, providerConfig.model, userText, providerConfig.label, providerConfig.provider)
      }
    } catch (error: any) {
      // an abandoned turn's failure is nobody's news — surfacing it would put
      // an error from the OLD chat into the NEW one
      if (gen !== this.generation || this.params.shouldStop()) return
      // FIRST, because it is the only branch that reads the proxy's error
      // CODE: E711 is a 401 and the generic "invalid API key" text below would
      // otherwise bury the one thing that matters — the key was replaced and
      // the new one has to be entered.
      const freeTierMessage = mapUIVisionFreeTierError(error?.message || '', providerConfig.tier === 'pro')
      if (freeTierMessage) {
        throw new Error(freeTierMessage)
      }
      if (error && error.message && error.message.includes('Missing Authentication header')) {
        // OpenRouter's 401 when the Bearer token parses as empty — in practice
        // a paste artifact (whitespace or "Sk-" capitalization) in the key
        throw new Error('The API key looks malformed (extra spaces or a capitalized "Sk-" prefix?). Please re-enter it in Settings > AI.')
      }
      if (error && error.message && (error.message.includes('invalid x-api-key') || error.message.includes('HTTP 401'))) {
        throw new Error('Invalid API key. Please re-enter the API key, and save it.')
      }
      throw new Error(`E353: ${providerConfig.label} API returned error: ${error.message}`)
    } finally {
      // a newer run owns the marker now — only the current run may clear it
      if (gen === this.generation) {
        csIpc.ask('PANEL_AI_TAB_MARK', { marked: false }).catch(() => {})
      }
    }
  }
}
