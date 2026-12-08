import Ext from '@/common/web_extension'
import { getIpcCache } from '@/common/ipc/ipc_cache'
import { isWebTab, pickBridgeTab } from '@/common/tab_utils'
import config from '@/config'

// One browser_evaluate outcome in the shape the MCP bridge replies.
export interface PageEvalReply {
  text: string
  isError: boolean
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
 * Evaluate a function body in the page world of a tab's top frame.
 * @param tabId the target tab
 * @param code function body; its return value is awaited
 * @returns the page-side JSON report of the returned value
 */
export function runPageEval (tabId: number, code: string): Promise<string> {
  return getIpcCache().get(tabId).then(ipc => ipc.ask('RUN_EVAL_JSON', { code }))
}

/**
 * Bound a JSON report for the MCP client: above maxLength it is refused with
 * a request for a narrower value, above warnLength it is returned behind a
 * warning to narrow the next request.
 * @param json the page-side JSON report
 * @returns the reply for the bridge
 */
export function boundPageEvalJson (json: string): PageEvalReply {
  const { warnLength, maxLength } = config.pageEval
  let reply: PageEvalReply
  if (json.length > maxLength) {
    reply = {
      text: `Error: browser_evaluate result is ${json.length} characters of JSON, over the ${maxLength}-character limit, so none of it was returned. Be more specific: return only the fields you need, slice arrays, or return a count instead of a list.`,
      isError: true
    }
  } else if (json.length > warnLength) {
    reply = {
      text: `Warning: this result is ${json.length} characters of JSON, over the ${warnLength}-character advisory size; be more specific in the next request (pick fields, slice arrays).\n${json}`,
      isError: false
    }
  } else {
    reply = { text: json, isError: false }
  }
  return reply
}
