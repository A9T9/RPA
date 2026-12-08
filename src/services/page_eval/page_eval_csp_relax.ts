import Ext from '@/common/web_extension'

/*
 * Per-tab relaxation of the response headers that stop browser_evaluate.
 * Top-frame documents of the armed origin lose Content-Security-Policy, and
 * every response the tab receives allows that origin through CORS with
 * credentials. A relaxation lasts until the tab closes, its top frame leaves
 * the armed origin, the MCP bridge connects or disconnects, or the panel
 * context holding it ends.
 */

// One relaxed tab: the top-frame origin the relaxation is scoped to and the
// teardown of the provider that armed it.
interface RelaxedTab {
  origin: string
  disarm: () => Promise<void>
}

// A header-rewriting mechanism. applies reads the browser's API surface; arm
// installs the edits for one tab and returns their teardown; sweep removes
// edits a previous panel context left behind.
interface CspRelaxProvider {
  name: string
  applies: () => boolean
  arm: (tabId: number, origin: string) => Promise<() => Promise<void>>
  sweep: () => Promise<void>
}

// One header set on a response.
interface ResponseHeader {
  name: string
  value: string
}

// The members of a Firefox webRequest event this module reads.
interface WebRequestDetails {
  requestId: string
  type: string
  url: string
}

// A Firefox onHeadersReceived event registered with 'responseHeaders'.
interface WebRequestHeadersDetails extends WebRequestDetails {
  responseHeaders: { name: string, value?: string }[]
}

// The members of a Firefox StreamFilter that stripMetaCsp drives.
interface StreamFilter {
  ondata: (event: { data: ArrayBuffer }) => void
  onstop: () => void
  write: (data: Uint8Array) => void
  close: () => void
}

// What relaxPageCsp armed, for the notice browser_evaluate replies with.
export interface PageCspRelaxation {
  origin: string
  provider: string
}

const CSP_HEADER = 'content-security-policy'

// a <meta http-equiv="Content-Security-Policy"> tag in any quoting and case
const META_CSP_PATTERN = /<meta\b[^>]*http-equiv\s*=\s*["']?content-security-policy\b[^>]*>/gi

// String.fromCharCode receives at most this many bytes per call
const BINARY_STRING_SLICE = 8192

/**
 * Build the CORS headers that let a page on origin read cross-origin responses.
 * @param origin the armed top-frame origin
 * @returns the headers set on every response the tab receives
 */
const corsHeaders = (origin: string): ResponseHeader[] => [
  { name: 'Access-Control-Allow-Origin', value: origin },
  { name: 'Access-Control-Allow-Credentials', value: 'true' },
  { name: 'Access-Control-Allow-Methods', value: 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS' }
]

/**
 * Map bytes one-to-one onto code points 0-255, so ASCII markup matches in a
 * document of any ASCII-compatible charset without decoding it.
 * @param bytes the response body
 * @returns one character per byte
 */
const bytesToBinaryString = (bytes: Uint8Array): string => {
  const parts: string[] = []
  for (let start = 0; start < bytes.length; start += BINARY_STRING_SLICE) {
    parts.push(String.fromCharCode.apply(null, Array.from(bytes.subarray(start, start + BINARY_STRING_SLICE))))
  }
  return parts.join('')
}

/**
 * Map a string of code points 0-255 back onto the bytes it stands for.
 * @param text output of bytesToBinaryString, possibly edited
 * @returns one byte per character
 */
const binaryStringToBytes = (text: string): Uint8Array => Uint8Array.from(text, c => c.charCodeAt(0))

/**
 * Remove meta CSP tags from one document response as it streams to the page.
 * The whole body is held until the response ends, so a tag split across
 * chunks still matches.
 * @param filter the Firefox StreamFilter of the response
 */
const stripMetaCsp = (filter: StreamFilter): void => {
  const chunks: ArrayBuffer[] = []
  filter.ondata = (event: { data: ArrayBuffer }) => { chunks.push(event.data) }
  filter.onstop = async () => {
    const body = bytesToBinaryString(new Uint8Array(await new Blob(chunks).arrayBuffer()))
    filter.write(binaryStringToBytes(body.replace(META_CSP_PATTERN, '')))
    filter.close()
  }
}

// Firefox: blocking webRequest listeners scoped to the tab by their filter.
// filterResponseData exists only in Firefox, so its presence selects this row.
const webRequestProvider: CspRelaxProvider = {
  name: 'blocking webRequest',
  applies: () => typeof Ext.webRequest?.filterResponseData === 'function',
  arm: async (tabId, origin) => {
    const cors = corsHeaders(origin)
    const corsNames = cors.map(h => h.name.toLowerCase())
    const onHeadersReceived = (details: WebRequestHeadersDetails) => {
      const ownDocument = details.type === 'main_frame' && new URL(details.url).origin === origin
      const kept = details.responseHeaders.filter(h => {
        const name = h.name.toLowerCase()
        return !corsNames.includes(name) && !(ownDocument && name === CSP_HEADER)
      })
      return { responseHeaders: kept.concat(cors) }
    }
    const onBeforeRequest = (details: WebRequestDetails) => {
      // documents of other origins keep their meta CSP
      if (new URL(details.url).origin !== origin) return {}
      stripMetaCsp(Ext.webRequest.filterResponseData(details.requestId))
      return {}
    }
    Ext.webRequest.onHeadersReceived.addListener(onHeadersReceived, { urls: ['<all_urls>'], tabId }, ['blocking', 'responseHeaders'])
    Ext.webRequest.onBeforeRequest.addListener(onBeforeRequest, { urls: ['<all_urls>'], tabId, types: ['main_frame'] }, ['blocking'])
    return async () => {
      Ext.webRequest.onHeadersReceived.removeListener(onHeadersReceived)
      Ext.webRequest.onBeforeRequest.removeListener(onBeforeRequest)
    }
  },
  // the listeners live in this panel context and end with it, so a previous
  // context leaves nothing behind
  sweep: async () => {}
}

/**
 * Derive the two session rule ids of a tab: its CSP rule and its CORS rule.
 * @param tabId a positive browser tab id
 * @returns [cspRuleId, corsRuleId]
 */
const sessionRuleIds = (tabId: number): number[] => [tabId * 2, tabId * 2 + 1]

// storage.session key listing the session rule ids this module armed; the
// list and the rules share the extension session's lifetime
const OWNED_RULE_IDS_KEY = 'page_eval_csp_rule_ids'

/**
 * Read the session rule ids this module armed and has not yet removed.
 * @returns the recorded rule ids
 */
const readOwnedRuleIds = async (): Promise<number[]> => {
  const stored = await Ext.storage.session.get(OWNED_RULE_IDS_KEY)
  const ids: number[] | undefined = stored[OWNED_RULE_IDS_KEY]
  return ids === undefined ? [] : ids
}

/**
 * Record the complete list of session rule ids this module holds.
 * @param ids every rule id armed and not yet removed
 */
const writeOwnedRuleIds = (ids: number[]): Promise<void> => Ext.storage.session.set({ [OWNED_RULE_IDS_KEY]: ids })

// Chrome: declarativeNetRequest session rules scoped by tabIds. The CSP rule
// matches top-frame documents on the armed host only.
const sessionRuleProvider: CspRelaxProvider = {
  name: 'declarativeNetRequest session rules',
  applies: () => typeof Ext.declarativeNetRequest?.updateSessionRules === 'function' && typeof Ext.storage?.session?.get === 'function',
  arm: async (tabId, origin) => {
    const ruleIds = sessionRuleIds(tabId)
    const [cspRuleId, corsRuleId] = ruleIds
    await Ext.declarativeNetRequest.updateSessionRules({
      removeRuleIds: ruleIds,
      addRules: [
        {
          id: cspRuleId,
          priority: 1,
          action: { type: 'modifyHeaders', responseHeaders: [{ header: CSP_HEADER, operation: 'remove' }] },
          condition: { tabIds: [tabId], resourceTypes: ['main_frame'], requestDomains: [new URL(origin).hostname] }
        },
        {
          id: corsRuleId,
          priority: 1,
          action: { type: 'modifyHeaders', responseHeaders: corsHeaders(origin).map(h => ({ header: h.name, operation: 'set', value: h.value })) },
          condition: { tabIds: [tabId] }
        }
      ]
    })
    const owned = await readOwnedRuleIds()
    await writeOwnedRuleIds(owned.filter(id => !ruleIds.includes(id)).concat(ruleIds))
    return async () => {
      await Ext.declarativeNetRequest.updateSessionRules({ removeRuleIds: ruleIds })
      const remaining = await readOwnedRuleIds()
      await writeOwnedRuleIds(remaining.filter(id => !ruleIds.includes(id)))
    }
  },
  // rules a previous panel context armed outlive it until the extension
  // unloads; the recorded ids name them
  sweep: async () => {
    await Ext.declarativeNetRequest.updateSessionRules({ removeRuleIds: await readOwnedRuleIds() })
    await writeOwnedRuleIds([])
  }
}

// providers in order of preference; the first that applies arms the tab
const PROVIDERS: CspRelaxProvider[] = [webRequestProvider, sessionRuleProvider]

const relaxedTabs = new Map<number, RelaxedTab>()

/**
 * Report whether a tab already holds a relaxation.
 * @param tabId the tab to look up
 * @returns true while the tab's responses are relaxed
 */
export const isPageCspRelaxed = (tabId: number): boolean => relaxedTabs.has(tabId)

/**
 * Remove CSP from a tab's top-frame documents on its current origin and allow
 * that origin through CORS. The edits reach responses that arrive after this
 * resolves, so the page keeps its CSP until it reloads.
 * @param tabId the tab to relax
 * @returns the armed origin and the provider that armed it
 */
export async function relaxPageCsp (tabId: number): Promise<PageCspRelaxation> {
  const provider = PROVIDERS.find(p => p.applies())
  if (provider === undefined) {
    throw new Error('browser_evaluate: this browser offers neither blocking webRequest with filterResponseData nor declarativeNetRequest session rules, so the page\'s Content-Security-Policy cannot be removed.')
  }
  const tab = await Ext.tabs.get(tabId)
  const origin = new URL(tab.url).origin
  const disarm = await provider.arm(tabId, origin)
  relaxedTabs.set(tabId, { origin, disarm })
  return { origin, provider: provider.name }
}

/**
 * Remove one tab's relaxation; a tab holding none stays as it is.
 * @param tabId the tab to restore
 */
const disarmTab = async (tabId: number): Promise<void> => {
  const relaxed = relaxedTabs.get(tabId)
  if (relaxed === undefined) return
  relaxedTabs.delete(tabId)
  await relaxed.disarm()
}

/**
 * Remove every relaxation, including session rules a previous panel context
 * left; runs when the MCP bridge connects or disconnects.
 */
export async function disarmAllPageCspRelax (): Promise<void> {
  await Promise.all(Array.from(relaxedTabs.keys()).map(disarmTab))
  await Promise.all(PROVIDERS.filter(p => p.applies()).map(p => p.sweep()))
}

// a closed tab takes its relaxation with it
Ext.tabs.onRemoved.addListener((tabId: number) => { disarmTab(tabId) })

// a top frame leaving the armed origin ends the relaxation
Ext.tabs.onUpdated.addListener((tabId: number, changeInfo: { url?: string }) => {
  const relaxed = relaxedTabs.get(tabId)
  if (relaxed === undefined || changeInfo.url === undefined || new URL(changeInfo.url).origin === relaxed.origin) return
  disarmTab(tabId)
})
