import Ext from '@/common/web_extension'
import { getIpcCache } from '@/common/ipc/ipc_cache'
import { isWebTab, pickBridgeTab } from '@/common/tab_utils'
import { PAGE_EVAL } from '@/common/constant'
import config from '@/config'
import { cdpEvaluate, isCdpInputAvailable } from '@/services/cdp_input'
import type { PageEvalOutcome } from '@/ext/content_script/eval'
import { isPageCspRelaxed, relaxPageCsp } from './page_eval_csp_relax'

// One browser_evaluate outcome in the shape the MCP bridge replies.
export interface PageEvalReply {
  text: string
  isError: boolean
}

// A landed evaluation: the page-side JSON report and, when landing it took
// more than a plain page eval, the notice the reply carries ahead of it.
export interface PageEvalLanding {
  json: string
  notice: string | null
}

/**
 * Resolve the tab an evaluation targets: the tab named by tabId, else the
 * bridge session's play tab.
 * @param tabId browser tabs.id from browser_tabs, or undefined for the play tab
 * @returns the id of a web tab whose content script can run the code
 */
export async function resolvePageEvalTabId (tabId: number | undefined): Promise<number> {
  const tab = tabId === undefined ? (await pickBridgeTab()).tab : await Ext.tabs.get(tabId)
  if (!isWebTab(tab)) {
    const subject = tabId === undefined ? 'this session has no play tab showing a web page' : `tab_id ${tabId} shows a browser or extension page`
    throw new Error(`browser_evaluate: ${subject}; content scripts reach web pages only. Pick a web tab from browser_tabs and pass its tab_id.`)
  }
  return tab.id
}

/**
 * Ask a tab's content script to evaluate a function body through inject.js.
 * @param tabId the target tab
 * @param code function body; its return value is awaited
 * @returns the page's JSON report, or its refusal to compile the code
 */
const askPageEval = (tabId: number, code: string): Promise<PageEvalOutcome> =>
  getIpcCache().get(tabId).then(ipc => ipc.ask('RUN_EVAL_JSON', { code }))

/**
 * Reload a tab and resolve once its new document has loaded.
 * @param tabId the tab to reload
 */
const reloadTab = (tabId: number): Promise<void> => new Promise((resolve, reject) => {
  const stopListening = () => {
    Ext.tabs.onUpdated.removeListener(onUpdated)
    Ext.tabs.onRemoved.removeListener(onRemoved)
  }
  const onUpdated = (id: number, changeInfo: { status?: string }) => {
    if (id !== tabId || changeInfo.status !== 'complete') return
    stopListening()
    resolve()
  }
  const onRemoved = (id: number) => {
    if (id !== tabId) return
    stopListening()
    reject(new Error(`browser_evaluate: tab_id ${tabId} closed while reloading under its relaxed CSP.`))
  }
  Ext.tabs.onUpdated.addListener(onUpdated)
  Ext.tabs.onRemoved.addListener(onRemoved)
  Ext.tabs.reload(tabId).catch((e: Error) => {
    stopListening()
    reject(e)
  })
})

/**
 * Land code a page refused to compile as a string: through the debugger where
 * the browser offers one, else by relaxing the tab's CSP, reloading it and
 * evaluating again.
 * @param tabId the target tab
 * @param code function body; its return value is awaited
 * @param refusal the page's description of its refusal
 * @returns the landed report with a notice naming the route taken
 */
async function landPastCsp (tabId: number, code: string, refusal: string): Promise<PageEvalLanding> {
  const refused = refusal.split('\n')[0]
  let landing: PageEvalLanding
  if (isCdpInputAvailable()) {
    const json = await cdpEvaluate(tabId, `return (async function () {\n${code}\n})().then(window.${PAGE_EVAL.REPORT_JSON_GLOBAL})`)
    landing = { json, notice: `Note: the page's Content-Security-Policy refused string eval (${refused}); the code ran through the debugger instead.` }
  } else if (isPageCspRelaxed(tabId)) {
    throw new Error(`browser_evaluate: tab_id ${tabId} refuses string eval although its CSP was already removed: ${refused}. Read the page with DOM calls through run_macro instead.`)
  } else {
    const relaxation = await relaxPageCsp(tabId)
    await reloadTab(tabId)

    // the reloaded document's content script registers its ipc after load;
    // until it answers, the cache can still hold the unloaded document's entry
    await getIpcCache().domReadyGet(tabId)
    const retry = await askPageEval(tabId, code)
    switch (retry.kind) {
      case 'json':
        landing = {
          json: retry.json,
          notice: `Note: the page's Content-Security-Policy refused string eval (${refused}); browser_evaluate removed CSP for tab_id ${tabId} on ${relaxation.origin} through ${relaxation.provider} and reloaded the tab, so page state from before the reload is gone. The relaxation lasts until the tab leaves that origin, closes, or the MCP bridge disconnects.`
        }
        break
      case 'refused':
        throw new Error(`browser_evaluate: tab_id ${tabId} still refuses string eval after browser_evaluate removed its CSP through ${relaxation.provider} and reloaded it: ${retry.error.split('\n')[0]}`)
    }
  }
  return landing
}

/**
 * Evaluate a function body in the page world of a tab's top frame, landing it
 * past the page's CSP when the page refuses string eval.
 * @param tabId the target tab
 * @param code function body; its return value is awaited
 * @returns the page-side JSON report and the notice of any route past CSP
 */
export async function runPageEval (tabId: number, code: string): Promise<PageEvalLanding> {
  const outcome = await askPageEval(tabId, code)
  let landing: PageEvalLanding
  switch (outcome.kind) {
    case 'json':
      landing = { json: outcome.json, notice: null }
      break
    case 'refused':
      landing = await landPastCsp(tabId, code, outcome.error)
      break
  }
  return landing
}

/**
 * Bound a landed JSON report for the MCP client: above maxLength it is refused
 * with a request for a narrower value, above warnLength it is returned behind
 * a warning to narrow the next request. A landing notice leads the reply.
 * @param landing the page-side JSON report and its notice
 * @returns the reply for the bridge
 */
export function boundPageEvalJson (landing: PageEvalLanding): PageEvalReply {
  const { warnLength, maxLength } = config.pageEval
  const lines = landing.notice === null ? [] : [landing.notice]
  let isError = false
  if (landing.json.length > maxLength) {
    lines.push(`Error: browser_evaluate result is ${landing.json.length} characters of JSON, over the ${maxLength}-character limit, so none of it was returned. Be more specific: return only the fields you need, slice arrays, or return a count instead of a list.`)
    isError = true
  } else if (landing.json.length > warnLength) {
    lines.push(`Warning: this result is ${landing.json.length} characters of JSON, over the ${warnLength}-character advisory size; be more specific in the next request (pick fields, slice arrays).`, landing.json)
  } else {
    lines.push(landing.json)
  }
  return { text: lines.join('\n'), isError }
}
