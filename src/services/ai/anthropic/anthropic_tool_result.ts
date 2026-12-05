import { ImageBlockParam, TextBlockParam, ToolResultBlockParam } from '@anthropic-ai/sdk/resources'

/** One tool call's outcome, as the Anthropic Messages API receives it. */
export interface AnthropicToolOutcome {
  toolUseId: string
  toolName: string
  text: string
  base64Image?: string
  isError?: boolean
}

/**
 * Build the content of the user message answering one assistant turn's tool
 * calls: one tool_result per outcome in call order, followed by the
 * screenshots of failed calls. A tool_result carries is_error only when its
 * outcome defines isError.
 */
export const buildAnthropicToolResultContent = (
  outcomes: AnthropicToolOutcome[]
): Array<ToolResultBlockParam | TextBlockParam | ImageBlockParam> => {
  const toolResults: ToolResultBlockParam[] = []
  const errorScreenBlocks: Array<TextBlockParam | ImageBlockParam> = []
  for (const outcome of outcomes) {
    const content: Array<TextBlockParam | ImageBlockParam> = [{ type: 'text', text: outcome.text }]
    if (outcome.base64Image) {
      const image: ImageBlockParam = {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: outcome.base64Image }
      }

      // Anthropic refuses a tool_result marked is_error that holds any
      // non-text block, so a failed tool's screenshot follows the tool
      // results in the same user message, captioned with its call.
      if (outcome.isError === true) {
        errorScreenBlocks.push({ type: 'text', text: `Screen after the failed ${outcome.toolName} call:` }, image)
      } else {
        content.push(image)
      }
    }

    toolResults.push({
      type: 'tool_result',
      tool_use_id: outcome.toolUseId,
      content,
      ...(outcome.isError === undefined ? {} : { is_error: outcome.isError })
    })
  }
  return [...toolResults, ...errorScreenBlocks]
}
