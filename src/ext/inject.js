import { onSameWindowMessage } from '../common/ipc/cs_postmessage'
import { PAGE_EVAL } from '../common/constant'

const clone = (data) => {
  const str = JSON.stringify(data)
  if (str === undefined)  return undefined
  return JSON.parse(str)
}

// Pages enforcing Trusted Types (require-trusted-types-for 'script'; e.g.
// docs.google.com) reject window.eval(string) outright. Wrapping the code in
// a TrustedScript from our own policy satisfies the TT check on pages that
// still allow 'unsafe-eval'. Policy creation can itself be refused (a
// trusted-types allowlist directive) — then fall back to the plain string and
// let eval report the original error.
let ttPolicy = null
const asEvalable = (code) => {
  if (window.trustedTypes && window.trustedTypes.createPolicy) {
    if (!ttPolicy) {
      try {
        ttPolicy = window.trustedTypes.createPolicy('uivision-eval', { createScript: (s) => s })
      } catch (e) { /* policy name not allowed by the page's CSP */ }
    }
    if (ttPolicy) return ttPolicy.createScript(code)
  }
  return code
}

// Describe a DOM node in one line: tag, id and classes for an element, the
// URL for a document, the leading text for a text node.
const describeNode = (node) => {
  let text
  if (node.nodeType === Node.ELEMENT_NODE) {
    const id = node.id === '' ? '' : `#${node.id}`
    const classes = Array.from(node.classList).map(c => `.${c}`).join('')
    text = `[Element ${node.localName}${id}${classes}]`
  } else if (node.nodeType === Node.DOCUMENT_NODE) {
    text = `[Document ${node.URL}]`
  } else if (node.nodeType === Node.TEXT_NODE) {
    text = `[Text ${JSON.stringify(node.data.slice(0, 40))}]`
  } else {
    // comments, doctypes, fragments and attributes: the node name says enough
    text = `[Node ${node.nodeName}]`
  }
  return text
}

// Serialize an evaluation result as JSON an MCP client can read: DOM nodes
// and the window become one-line descriptors, an object repeated on its own
// path becomes "[Circular]", a BigInt becomes its decimal string, an Error
// becomes its message and first stack frame, a Map or Set becomes an object
// holding its entries under a "[Map]" or "[Set]" key, and undefined,
// functions and symbols become markers instead of vanishing.
const toReportJson = (value) => {
  const path = []

  // the replacer locates its holder through this, so the property name
  // argument goes unused
  return JSON.stringify(value, function (_key, val) {
    // JSON.stringify calls the replacer with the holding object as this;
    // drop the path entries the walk has already left
    while (path.length > 0 && path[path.length - 1] !== this) path.pop()

    let out
    if (val === undefined) {
      out = '[undefined]'
    } else if (typeof val === 'bigint') {
      out = val.toString()
    } else if (typeof val === 'function') {
      out = `[Function ${val.name === '' ? 'anonymous' : val.name}]`
    } else if (typeof val === 'symbol') {
      out = `[${val.toString()}]`
    } else if (val === window) {
      out = '[Window]'
    } else if (val instanceof Node) {
      out = describeNode(val)
    } else if (val instanceof Error) {
      out = `[${describeEvalError(val)}]`
    } else if (val !== null && typeof val === 'object' && path.includes(val)) {
      out = '[Circular]'
    } else if (val instanceof Map) {
      // the marker object becomes the holder the walk descends through, and
      // the collection stays on the path for the cycle check
      out = { '[Map]': Array.from(val.entries()) }
      path.push(val, out)
    } else if (val instanceof Set) {
      out = { '[Set]': Array.from(val.values()) }
      path.push(val, out)
    } else if (val !== null && typeof val === 'object') {
      path.push(val)
      out = val
    } else {
      // strings, numbers, booleans and null are JSON already
      out = val
    }
    return out
  })
}

// Render a thrown value as its string form plus the first stack frame that
// carries a line:column position, so the caller can locate the failure.
const describeEvalError = (error) => {
  const stack = error instanceof Error && typeof error.stack === 'string' ? error.stack : ''
  const frame = stack.split('\n').find(line => /:\d+:\d+/.test(line))
  let text
  if (frame === undefined) {
    text = String(error)
  } else {
    text = `${String(error)}\n${frame.trim()}`
  }
  return text
}

// The debugger row of browser_evaluate compiles its code outside this script
// and hands the awaited value here, so both rows serialize alike.
Object.defineProperty(window, PAGE_EVAL.REPORT_JSON_GLOBAL, { value: toReportJson, configurable: true })

// Only the content script of this very window may drive this (it posts to
// its own window); a cross-origin frame or opener holding a reference to
// this window is refused by the source check inside onSameWindowMessage.
onSameWindowMessage(window, ({ cmd, args }) => {
  switch (cmd) {
    case 'INJECT_READY': {
      document.body.setAttribute('data-injected', 'done')
      return true
    }

    case 'INJECT_RUN_EVAL': {
      // Note: clone the data in case it contains some Object that can't be passed via postMessage (eg. HTMLDocument)
      // eslint-disable-next-line no-eval
      return Promise.resolve(window.eval(asEvalable(args.code)))
      .then(result => {
        return { result: clone(result) }
      })
    }

    case 'INJECT_RUN_EVAL_JSON': {
      // a synchronous throw from eval (syntax error, refused by CSP) enters
      // the same rejection path as an awaited rejection
      return Promise.resolve()
      // eslint-disable-next-line no-eval
      .then(() => window.eval(asEvalable(args.code)))
      .then(
        result => ({ kind: 'json', json: toReportJson(result) }),
        error => {
          // a CSP-refused string compile throws EvalError; reporting it as a
          // refusal lets the caller relax the page's CSP and land the code
          if (error instanceof EvalError) return { kind: 'refused', error: describeEvalError(error) }
          throw new Error(describeEvalError(error))
        }
      )
    }
  }
})
