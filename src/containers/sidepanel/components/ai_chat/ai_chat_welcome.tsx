import React from 'react'
import { Button } from 'antd'

import { getAIProviderConfig } from '@/services/ai/computer_use/service'
import { MacroResultStatus } from '@/services/kv_data/macro_extra_data'
import { getMacroExtraByMacroId } from '@/recomputed'
import type { AiChatStateProps } from './index'

// one welcome chip: a prompt to send, or a replay of the loaded macro
interface WelcomeExamplePrompt {
  label: string
  prompt?: string
  runAgain?: boolean
}

// chat props the welcome chips derive from
type WelcomeChipSource = Pick<AiChatStateProps, 'editing' | 'macrosExtra' | 'logs'> & {
  // draw in [0, 1) choosing the creation example offered beside a loaded macro
  welcomeChipSeed: number
}

interface AiChatWelcomeProps extends WelcomeChipSource {
  // greet once right after the free-tier opt-in
  freeTierJustChosen: boolean
  onSend: (prompt: string) => void
  onOpenSettings: () => void
}

interface AiChatProviderChoiceProps {
  // show the Close preview button that ends the debug preview
  showClosePreview: boolean
  onClosePreview: () => void
  onChooseFreeTier: () => void
  onOpenSettings: () => void
}

// one-time AI setup choice, shown until the user picks the free tier here
// or a provider in Settings > AI (both save config.aiProvider). Doubles as
// the privacy consent for the free tier — see isFreeTierConsentPending.
export const AiChatProviderChoice = ({ showClosePreview, onClosePreview, onChooseFreeTier, onOpenSettings }: AiChatProviderChoiceProps) => (
  <div className="ai-welcome">
    <div className="ai-setup-card">
      {showClosePreview && <Button size="small" onClick={onClosePreview}>Close preview</Button>}
      <p>
        <strong>One-time setup: choose your AI</strong>
      </p>
      <p>
        Ui.Vision is built for 100% local operation - you can connect your own AI (local, or with your API key)
        in the settings at any time. Because local AI takes some setup and a fast machine, we offer a free
        Ui.Vision AI service.
      </p>
      <p>
        If you use it, your chat content (including screenshots) is sent to our server only to compute the AI
        answer. We do not store this content on our server. Selecting the Free Plan turns on basic extension
        usage statistics. You can review them or turn them off anytime in Settings &gt; Advanced &gt; Privacy.
      </p>
      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', margin: '10px 0' }}>
        <Button type="primary" onClick={onChooseFreeTier} style={{ height: 'auto', whiteSpace: 'normal', padding: '8px 15px' }}>
          Use Ui.Vision AI - free, no setup needed
        </Button>
        <Button onClick={onOpenSettings} style={{ height: 'auto', whiteSpace: 'normal', padding: '8px 15px' }}>I use my own AI - open settings</Button>
      </div>
      <p>Either way, the created macros run 100% locally in this browser extension.</p>
    </div>
  </div>
)

// context-aware starter prompts: with a macro loaded the chips work ON
// that macro (fix / explain / extend); without one they show what the
// assistant can create. Clicking sends directly.
const welcomeExamplePrompts = ({ editing, macrosExtra, logs, welcomeChipSeed }: WelcomeChipSource): WelcomeExamplePrompt[] => {
  const src = editing && editing.meta ? editing.meta.src : null
  const hasCommands = !!(editing && editing.commands && editing.commands.length)
  const macroLoaded = !!(src || hasCommands)
  const macroName = src && src.name ? src.name : 'unsaved macro'

  // did the loaded macro's last run fail? (same per-macro status the file
  // tree and status bar use)
  const extra = src && src.id && macrosExtra ? getMacroExtraByMacroId(macrosExtra, src.id) : null
  const lastRunFailed = !!(extra && (extra.status === MacroResultStatus.Error || extra.status === MacroResultStatus.ErrorInSub))
  const lastError = (logs || [])
    .slice()
    .reverse()
    .find((log: any) => log.type === 'error' && !(log.options && log.options.ignored))
  const lastErrorText = lastError && typeof lastError.text === 'string' ? lastError.text : null

  const creationPrompts = [
    {
      label: 'Search Wikipedia for "Solar cell"',
      prompt: 'Search Wikipedia for "Solar cell".'
    },
    {
      label: 'Extract GitHub stars to CSV',
      prompt:
        'Extract the star count from https://github.com/A9T9/RPA and save it to a csv file with a date/time stamp.'
    },
    {
      label: 'Fill the Ui.Vision contact form with test data',
      prompt:
        'Fill out the Ui.Vision contact form with funny test data and submit it. Use subject [AI Test] so the team can filter these out.'
    },
    {
      label: 'Download the 3 XModules (Win, Mac, Linux)',
      prompt: 'Download the 3 Ui.Vision XModules (Win, Mac, Linux) from https://ui.vision/rpa/x/download'
    },
    {
      label: 'Run OCR on the Ui.Vision logo at ocr.space',
      prompt: 'Go to ocr.space and run OCR on https://ui.vision/content/images/ui.vision.logo2.webp'
    },
    {
      label: 'What can you automate?',
      prompt: 'What kinds of tasks can you automate for me? Give a few concrete examples.'
    }
  ]

  return macroLoaded
    ? [
        lastRunFailed
          ? {
              label: `Fix the last error (${macroName})`,
              prompt: `My macro "${macroName}" failed${lastErrorText ? ` with this error:\n${lastErrorText}` : ''}.\n\nPlease fix the current macro.`
            }
          : {
              label: `Run again (${macroName})`,
              runAgain: true
            },
        {
          label: 'Explain the current macro',
          prompt: 'Explain what the current macro does, step by step, in simple terms.'
        },
        // keep one creation example so "build something new" stays visible —
        // randomly drawn from the pool (minus the informational last entry)
        creationPrompts[Math.floor(welcomeChipSeed * (creationPrompts.length - 1))]
      ]
    : creationPrompts
}

// empty-chat welcome: what the assistant does, one-click example prompts,
// and — if the configured provider has no API key yet — a setup hint shown
// BEFORE the first send can fail on the missing key
export const AiChatWelcome = ({ freeTierJustChosen, onSend, onOpenSettings, ...chipSource }: AiChatWelcomeProps) => {
  const providerConfig = getAIProviderConfig()
  const needsApiKey = providerConfig.provider !== 'local' && !providerConfig.apiKey

  return (
    <div className="ai-welcome">
      {freeTierJustChosen ? (
        <p>
          <strong>Great — you are all set!</strong> What macro should we create?
        </p>
      ) : null}
      <p>
        Tell the AI what to automate. It builds the macro in the editor, runs it and fixes it until it works. Try an
        example:
      </p>
      <div className="ai-example-prompts">
        {welcomeExamplePrompts(chipSource).map((p) => (
          <button
            key={p.label}
            className="ai-example-prompt"
            onClick={() => p.runAgain ? window.dispatchEvent(new Event('uiv-play-current-macro')) : onSend(p.prompt || p.label)}
          >
            {p.label}
          </button>
        ))}
      </div>
      {needsApiKey ? (
        <p className="ai-key-hint">
          One-time setup: add a {providerConfig.label} API key first —{' '}
          <a
            href="#"
            onClick={(e) => {
              e.preventDefault()
              onOpenSettings()
            }}
          >
            open AI settings
          </a>
          .
        </p>
      ) : null}
    </div>
  )
}
