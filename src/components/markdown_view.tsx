import React from 'react'
import Markdown, { Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import remend, { RemendOptions } from 'remend'
import { PluggableList, unified } from 'unified'

import './markdown_view.scss'

interface MarkdownViewProps {
  text: string
}

interface MarkdownBlockProps {
  source: string
}

// element overrides: links open outside the host page, and a wide table
// scrolls inside its own box instead of across the whole page; `_node` is the
// hast element react-markdown passes beside the DOM props, unused by both
const MARKDOWN_COMPONENTS: Components = {
  a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noreferrer" />,
  table: ({ node: _node, ...props }) => (
    <div className="markdown-table-scroll">
      <table {...props} />
    </div>
  )
}

// GitHub-flavored extensions: tables, strikethrough, task lists, autolinks
const MARKDOWN_PLUGINS: PluggableList = [remarkGfm]

// an unterminated link at the tail shows its text until its URL arrives,
// since react-markdown's URL filter would blank remend's placeholder URL
const TAIL_REPAIR_OPTIONS: RemendOptions = { linkMode: 'text-only' }

// the block splitter parses with the grammar react-markdown renders with,
// so each split point falls on a block boundary the renderer agrees on
const blockParser = unified().use(remarkParse).use(remarkGfm)

/**
 * Split markdown into the source text of each top-level block, cut at the
 * start offset of each block the parser finds.
 *
 * @param text markdown source
 * @returns one source string per top-level block, in order; [] for text holding no block
 */
export const splitMarkdownBlocks = (text: string): string[] => {
  const starts = blockParser.parse(text).children.map((block) => {
    const offset = block.position?.start.offset

    // remark-parse positions every node it creates
    if (offset === undefined) {
      throw new Error(`markdown block of type '${block.type}' has no start offset; remark-parse positions every node it parses`)
    }
    return offset
  })
  return starts.map((start, i) => text.slice(start, i + 1 < starts.length ? starts[i + 1] : text.length))
}

// one top-level block's source as React elements; memo skips a block whose
// source is unchanged while later text grows
const MarkdownBlock = React.memo(({ source }: MarkdownBlockProps) => (
  <Markdown remarkPlugins={MARKDOWN_PLUGINS} components={MARKDOWN_COMPONENTS}>
    {source}
  </Markdown>
))

/**
 * Render markdown text as memoized top-level blocks, closing unterminated
 * syntax at its tail first, so a growing text renders without raw markers and
 * re-renders only its changed tail block. Block keys are indexes: growth
 * appends blocks or changes the last one.
 *
 * @param props.text markdown source, complete or still growing
 * @returns the rendered blocks inside a `.markdown-view` container
 */
export const MarkdownView = ({ text }: MarkdownViewProps) => {
  const blocks = React.useMemo(() => splitMarkdownBlocks(remend(text, TAIL_REPAIR_OPTIONS)), [text])
  return (
    <div className="markdown-view">
      {blocks.map((source, i) => <MarkdownBlock key={i} source={source} />)}
    </div>
  )
}
