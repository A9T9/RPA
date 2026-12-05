import AIEnginePicker from '@/components/ai_engine_picker'
import React from 'react'
import { connect } from 'react-redux'
import { bindActionCreators, Dispatch } from 'redux'

import * as actions from '@/actions'
import { Actions as simpleActions } from '@/actions/simple_actions'
import { State } from '@/reducers/state'
import './ai-chat.scss'
import {
  CHAT_TITLE_MAX_LENGTH, ChatAccess, ChatNotice, ChatRecord, ConversationImage, ConversationItem, Sender,
  acquireChatLock, announceChat, cloneChat, deleteChat, deletePromptContexts, getChat, getPromptContext, listChats,
  renameChat, runWithChatLock, saveChat, savePromptContext, waitForChatLock, watchChat
} from './ai_conversation'
import { registerChatForBridge } from './bridge_hook'
import { chatIdFromLocation, writeChatIdToLocation } from './ai_chat_location'
import { AiChatMessageItem } from './ai_chat_message_render'
import { AiChatProviderChoice, AiChatWelcome } from './ai_chat_welcome'

import { getVarsInstance } from '@/common/variables'
import { captureScreenShot } from '@/modules/helper'
import { isFreeTierConsentPending } from '@/services/ai/uivision_free_tier'
import { AgentHistory, MacroAgentService } from '@/services/ai/macro_agent/service'
import { ComputerUseMessageType } from '@/services/ai/computer_use/model'
import { Alert, Button, Dropdown, Input, List, Modal, Tabs, Tooltip, message } from 'antd'
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome'
// Deep-path imports keep webpack from bundling the whole icon set (tree-shaking
// is disabled by the CommonJS babel transform in webpack.prod.config.js)
import { faArrowUp } from '@fortawesome/free-solid-svg-icons/faArrowUp'
import { faStop } from '@fortawesome/free-solid-svg-icons/faStop'
import { faPlus } from '@fortawesome/free-solid-svg-icons/faPlus'
import { openPanelChat, openSettings } from '@/ext/common/tab'

// id and title of a History entry as the Rename dialog edits it
type ChatTitleDraft = Pick<ChatRecord, 'id' | 'title'>

// sub-tab of the AI chat section: the chat itself, or the saved chats list
type AiChatPane = 'chat' | 'history'

// a prompt whose model context is stored, and the run it starts
type PromptTurn = { promptId: string; runSeq: number }

// notice for a chat another panel page owns
const CHAT_OWNED_ELSEWHERE_NOTICE = 'This chat is active in another tab'

interface AiChatState {
  processRunning: boolean
  conversation: ConversationItem[]
  aiPromptText: string
  // live one-liner shown in the status bar while the agent works ("Waiting
  // for AI answer", tool being executed, ...) so the chat never looks hung
  statusText: string
  // true right after the free-tier opt-in — greets once in the welcome screen
  freeTierJustChosen: boolean
  debugProviderChoice: boolean
  // id of the chat this panel shows and saves under
  chatId: string
  // whether this page owns chatId or views it read-only while another page
  // owns it; null while the lock request for chatId is pending
  access: ChatAccess | null
  // run status the owner page of chatId last announced to this viewer page;
  // null while that page runs nothing or before its first notice
  ownerStatus: string | null
  // saved chats for the History submenu, read when the actions menu opens
  chatHistory: ChatRecord[]
  // History entry being retitled in the Rename dialog; null while the dialog is closed
  chatRename: ChatTitleDraft | null
  // sub-tab on screen
  chatPane: AiChatPane
}

export interface AiChatStateProps {
  config: { [key: string]: any }
  editing: { script?: string; commands: any[]; meta: { src: null | { id: string; name: string } } }
  ui?: { [key: string]: any }
  logs?: any[]
  macrosExtra?: { [id: string]: any }
  updateUI?: (data: { [key: string]: any }) => void
  updateConfig?: (config: { [key: string]: any }) => void
  renderStatus: (statusText: string) => void
}

interface AiChatHistoryProps {
  // chat this page shows, listed as open here rather than offered to open
  chatId: string
  processRunning: boolean
  onOpenChat: (id: string) => void
  onShowChat: () => void
}

// History tab: saved chats newest first, read when the tab mounts; the tab
// unmounts while hidden, so each visit lists chats other pages saved since.
// Picking a chat shows it in the Chat tab
const AiChatHistory = (props: AiChatHistoryProps) => {
  // null until the stored chats are read
  const [records, setRecords] = React.useState<ChatRecord[] | null>(null)
  React.useEffect(() => {
    void listChats().then(setRecords)
  }, [])
  return (
    <List
      className="ai-chat-history"
      loading={records === null}
      dataSource={records === null ? undefined : records}
      rowKey="id"
      header={props.processRunning ? 'Opening another chat stops the current run' : undefined}
      locale={{ emptyText: 'No saved chats yet' }}
      renderItem={(record) => (
        <List.Item>
          <Button
            type="text"
            block
            className="chat-history-entry"
            onClick={record.id === props.chatId ? props.onShowChat : () => props.onOpenChat(record.id)}
          >
            <span className="chat-history-title">{record.title}</span>
            <span className="chat-history-time">
              {record.id === props.chatId ? 'Open in this tab' : new Date(record.updatedAt).toLocaleString()}
            </span>
          </Button>
        </List.Item>
      )}
    />
  )
}

// AI chat = macro assistant. The agent reads/edits the macro in the editor,
// runs it through the player, inspects the page and iterates — it does not
// click around via computer use (that mode was removed from the chat; the
// aiComputerUse macro command still exists).
class AiChat extends React.Component<AiChatStateProps, AiChatState> {
  macroAgentService: MacroAgentService | null = null
  conversationRef: React.RefObject<HTMLDivElement>
  // instance flag, not state: setState is batched, and the agent loop checks
  // this synchronously right after Send is clicked
  running = false
  // which run the promise handlers in send() belong to — "new chat" bumps it
  // so an abandoned run resolving late cannot flip processRunning or drop an
  // error message into the fresh conversation
  runSeq = 0
  // model context of the last finished turn, saved with every transcript
  // change, so a stored chat never holds a turn still in flight
  agentSnapshot: AgentHistory
  // fixed per mount so the randomly picked creation chip in the welcome
  // screen doesn't change on every re-render
  welcomeChipSeed = Math.random()
  // stick-to-bottom: keep the newest message in view unless the user
  // scrolled up to read older ones (scrolling back down re-enables it)
  stickToBottom = true
  // end this page's hold on the chat lock it owns; each claim replaces it,
  // and before the first claim there is no hold to end
  releaseChatLock: () => void = () => undefined
  // sequence of this page's chat claims: each claim and the unmount advance
  // it, so a lock request settling for an ended claim sees a stale value
  chatClaimSeq = 0
  // stop following the owner page's notices for the chat this viewer page
  // shows; each viewer claim replaces it
  stopWatchingChat: () => void = () => undefined

  constructor(props: AiChatStateProps) {
    super(props)
    this.conversationRef = React.createRef<HTMLDivElement>()
    this.appendMessage = this.appendMessage.bind(this)
    this.agentSnapshot = this.getMacroAgentService().exportHistory()
  }

  state: AiChatState = {
    processRunning: false,
    conversation: [],
    aiPromptText: ``,
    statusText: '',
    debugProviderChoice: window.location.hash === '#debugbluebutton',
    freeTierJustChosen: false,
    chatId: chatIdFromLocation(),
    access: null,
    ownerStatus: null,
    chatHistory: [],
    chatRename: null,
    chatPane: 'chat'
  }

  // entry point for other parts of the app ("Fix with AI" in the status bar):
  // they set ui.aiChatPrefill and switch to this tab; the text lands in the
  // composer for the user to review and send
  maybeConsumePrefill = () => {
    const prefill = this.props.ui && this.props.ui.aiChatPrefill
    if (!prefill || !this.props.updateUI) return

    this.props.updateUI({ aiChatPrefill: null })
    this.setState({ aiPromptText: prefill })
  }

  onDebugHashChange = () => {
    this.setState({ debugProviderChoice: window.location.hash === '#debugbluebutton' })
  }

  dismissDebugProviderChoice = () => {
    this.setState({ debugProviderChoice: false })
    if (window.location.hash === '#debugbluebutton') {
      window.history.replaceState(null, '', window.location.pathname + window.location.search)
    }
  }

  componentDidMount() {
    window.addEventListener('hashchange', this.onDebugHashChange)
    this.maybeConsumePrefill()
    writeChatIdToLocation(this.state.chatId)
    void this.claimChat(this.state.chatId)
    void getChat(this.state.chatId).then(this.showBoundChat)
    // the bridge drives THIS instance — the closures read live state, so the
    // handle never goes stale while the pane stays mounted (antd keeps
    // inactive panes mounted once activated)
    registerChatForBridge({
      send: (p: string) => {
        void this.send(p)
      },
      newChat: this.newChat,
      transcript: () => this.state.conversation,
      running: () => this.state.processRunning,
      access: () => this.state.access,
      stop: this.stop
    })
  }

  componentWillUnmount() {
    window.removeEventListener('hashchange', this.onDebugHashChange)
    registerChatForBridge(null)
    // end the claim: hand the chat to a viewer page queued for it, and let a
    // queued grant for this page go as it arrives
    this.chatClaimSeq++
    this.releaseChatLock()
    this.stopWatchingChat()
  }

  // mount restore and takeover: show the stored chat the page is bound to. An
  // id with no stored record names a chat with no message yet, which stays
  // empty; a chat switch made before the read returns wins over the restore
  showBoundChat = (record: ChatRecord | undefined) => {
    if (record === undefined || record.id !== this.state.chatId) return
    this.openChat(record)
  }

  // take the lock on chat ID for this page, ending the hold on, or the watch
  // of, the chat it showed before; the lock request settles in showChatAccess
  claimChat = async (id: string) => {
    this.releaseChatLock()
    this.stopWatchingChat()
    const claimSeq = ++this.chatClaimSeq
    this.setState({ access: null, ownerStatus: null })
    this.showChatAccess(claimSeq, id, await acquireChatLock(id, this.holdChatLock()))
  }

  // start a hold on a chat lock: the returned promise keeps the lock held
  // until releaseChatLock resolves it
  holdChatLock = (): Promise<void> =>
    new Promise<void>((resolve) => {
      this.releaseChatLock = resolve
    })

  // apply the ACCESS claim CLAIMSEQ on chat ID won. A chat switch or the
  // unmount, made while the request was pending, already ended that claim's
  // hold. A viewer page follows the owner page's notices and queues to take
  // the chat over once its owner lets go
  showChatAccess = (claimSeq: number, id: string, access: ChatAccess) => {
    if (claimSeq !== this.chatClaimSeq) return
    this.setState({ access })
    switch (access) {
      case 'owner':
        // the lock stays held until releaseChatLock runs
        break
      case 'viewer':
        this.stopWatchingChat = watchChat(id, (notice) => this.applyChatNotice(claimSeq, notice))
        void waitForChatLock(id, () => this.takeOverChat(claimSeq, id))
        break
    }
  }

  // queued lock grant for claim CLAIMSEQ: the owner page of chat ID let go.
  // Hold the lock and reload the record that page saved last; a claim ended
  // meanwhile by a chat switch or the unmount lets the lock go at once
  takeOverChat = (claimSeq: number, id: string): Promise<void> => {
    if (claimSeq !== this.chatClaimSeq) return Promise.resolve()
    const hold = this.holdChatLock()
    void getChat(id).then((record) => this.ownTakenOverChat(claimSeq, record))
    return hold
  }

  // become the owner under claim CLAIMSEQ, showing RECORD, the copy its last
  // owner page saved; a claim ended during the read already let this lock go
  ownTakenOverChat = (claimSeq: number, record: ChatRecord | undefined) => {
    if (claimSeq !== this.chatClaimSeq) return
    this.stopWatchingChat()
    this.setState({ access: 'owner', ownerStatus: null })
    this.showBoundChat(record)
  }

  // notice from the owner page of the chat this viewer page shows under claim
  // CLAIMSEQ: reload the record it saved, or show its run status; a claim
  // ended by a chat switch or the unmount ignores it
  applyChatNotice = (claimSeq: number, notice: ChatNotice) => {
    if (claimSeq !== this.chatClaimSeq) return
    switch (notice.kind) {
      case 'saved':
        void getChat(this.state.chatId).then((record) => this.showWatchedChat(claimSeq, record))
        break
      case 'status':
        this.setState({ ownerStatus: notice.status })
        break
    }
  }

  // show RECORD, the copy the owner page saved, unless claim CLAIMSEQ ended
  // during the read
  showWatchedChat = (claimSeq: number, record: ChatRecord | undefined) => {
    if (claimSeq !== this.chatClaimSeq) return
    this.showBoundChat(record)
  }

  // status bar text of this page's own run; null while it runs none
  ownRunStatus = (): string | null => {
    let status: string | null
    if (!this.state.processRunning) {
      status = null
    } else if (this.state.statusText === '') {
      status = 'Working'
    } else {
      status = this.state.statusText
    }
    return status
  }

  // status bar text: a viewer page shows the run of the page owning its chat,
  // any other page its own run; null while no run is in progress
  runStatusText = (): string | null => {
    let status: string | null
    switch (this.state.access) {
      case 'viewer':
        status = this.state.ownerStatus
        break
      case 'owner':
      case null:
        status = this.ownRunStatus()
        break
    }
    return status
  }

  // "Open AI settings" links: settings live on the options page — one
  // surface for sidebar and IDE alike
  openAiSettings = () => {
    this.dismissDebugProviderChoice()
    openSettings('ai')
  }

  componentDidUpdate(prevProps: AiChatStateProps, prevState: AiChatState) {
    this.maybeConsumePrefill()

    // a chat switch (New chat, History open) re-binds the page URL
    if (prevState.chatId !== this.state.chatId) {
      writeChatIdToLocation(this.state.chatId)
      void this.claimChat(this.state.chatId)
    }

    // an owner page's run status change reaches the viewer pages of its chat
    if (this.state.access === 'owner' && (prevState.processRunning !== this.state.processRunning || prevState.statusText !== this.state.statusText)) {
      announceChat(this.state.chatId, { kind: 'status', status: this.ownRunStatus() })
    }

    // auto-scroll on every new message — and again when the chat tab comes
    // back into view: while it is hidden (the agent switches to the Macro tab
    // during run_macro) the pane has no height, so scrolling there is a no-op
    // and must be redone on return
    const tabBecameVisible =
      this.props.ui &&
      this.props.ui.sidebarTab === 'AiChat' &&
      (!prevProps.ui || prevProps.ui.sidebarTab !== 'AiChat')

    if ((prevState.conversation !== this.state.conversation && this.stickToBottom) || tabBecameVisible) {
      this.scrollToBottom()
      // once more after layout settles (long messages wrap, fonts load)
      setTimeout(this.scrollToBottom, 100)
    }
  }

  scrollToBottom = () => {
    const el = this.conversationRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
    // fallback for layouts where the tabs content holder ends up scrolling
    // instead of the conversation div
    const holder = el.closest('.ant-tabs-content-holder')
    if (holder) holder.scrollTop = holder.scrollHeight
  }

  onConversationScroll = () => {
    const el = this.conversationRef.current
    if (!el || el.clientHeight === 0) return // hidden pane — not a user scroll
    this.stickToBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80
  }

  appendMessage = (
    message: string,
    type: ComputerUseMessageType | null = null,
    isActionOrResult: 'action' | 'result' | null = null,
    image?: ConversationImage
  ) => {
    // keep the status bar current: API waits are the long silent stretches,
    // everything else (actions, tool results) shows as "what runs right now"
    if (type === 'status') {
      const calling = /^Calling API \((.+)\)$/.exec(message)
      this.setState({ statusText: calling ? `Waiting for AI answer (${calling[1]})` : message })
    } else if (isActionOrResult) {
      this.setState({ statusText: message })
    }

    if (type === 'ai') {
      if (isActionOrResult === 'action') {
        this.addConversation('Action', message)
      } else if (isActionOrResult === 'result') {
        // tool results are fed back to the model; don't clutter the chat
      } else {
        this.addConversation('AI', message)
      }
    } else if (type === 'user') {
      if (isActionOrResult === 'result') {
        this.addConversation('Action', message, false, image)
      } else {
        // the agent sends user messages only as tool results; startTurn adds
        // every You entry, each with the promptId its edit pencil needs
        throw new Error(`appendMessage: agent message of type 'user' has isActionOrResult=${String(isActionOrResult)}; expected 'result', because only startTurn adds You entries`)
      }
    } else if (type === 'status') {
      this.props.renderStatus(message)
    }
  }

  getMacroAgentService = (): MacroAgentService => {
    if (!this.macroAgentService) {
      const captureScreenShotFunction = async (opts?: { desktop?: boolean }) => {
        const vars = getVarsInstance()
        // an explicit scope from the tool wins in BOTH directions (the MCP
        // screenshot tool promises "the browser tab unless scope: desktop");
        // only a call without one follows the CV scope setting like the
        // classic commands do (OPEN-ISSUES 20.3)
        const isDesktop = (opts && typeof opts.desktop === 'boolean') ? opts.desktop : this.props.config.cvScope === 'desktop'
        const shot = await captureScreenShot({
          vars,
          isDesktop
        })
        if (!shot) throw new Error('screenshot capture failed')
        return shot
      }

      this.macroAgentService = new MacroAgentService({
        logMessage: this.appendMessage,
        shouldStop: () => !this.running,
        captureScreenShotFunction
      })
    }
    return this.macroAgentService
  }

  addConversation = (sender: Sender, message: string, isError?: boolean, image?: ConversationImage) => {
    this.appendConversationItem({
      sender,
      message,
      image
    })
  }

  appendConversationItem = (item: ConversationItem) => {
    // functional update — several log calls can land before a re-render, and
    // spreading this.state.conversation would drop all but the last of them
    this.setState((prev) => ({
      conversation: [...prev.conversation, item]
    }), this.storeChat)
    // scrolling happens in componentDidUpdate (stick-to-bottom)
  }

  // save under the open chat id after each transcript change and run settle;
  // loading a chat calls none of those, so opening one leaves its updatedAt
  // and History position unchanged
  storeChat = () => {
    void saveChat(this.state.chatId, this.state.conversation, this.agentSnapshot)
  }

  // keep the model context of the turn that just settled and save it with
  // the transcript
  recordAgentHistory = () => {
    this.agentSnapshot = this.getMacroAgentService().exportHistory()
    this.storeChat()
  }

  send = async (prompt_?: string) => {
    const prompt = prompt_ || this.state.aiPromptText
    // only the owner page runs a chat; a viewer page shows it read-only
    if (this.state.processRunning || prompt === '' || this.state.access !== 'owner') {
      return
    }

    // Reopen onboarding for review without resetting the saved provider or transcript.
    if (prompt.trim().toLowerCase() === '#debugbluebutton') {
      this.setState({ debugProviderChoice: true, aiPromptText: '' })
      return
    }
    if (this.state.debugProviderChoice) return

    // QA hook: type debugshowaiprobanner to render the daily-limit error with
    // its AI PRO banner — the SAME error text and match path a real E703
    // takes, so what this shows is exactly what users get. No AI call is made.
    if (prompt.trim().toLowerCase() === 'debugshowaiprobanner') {
      this.setState({ aiPromptText: '' })
      this.addConversation('Error', 'Daily free AI limit reached. It resets at midnight. Add your own API key in Settings > AI for unlimited use or sign-up for the Ui.Vision AI PRO plan.', true)
      return
    }

    // consent gate: without an explicit choice the default provider would be
    // the free tier, and nothing may be sent to its server before the opt-in
    if (isFreeTierConsentPending(this.props.config)) {
      this.addConsentNotice()
      return
    }

    return this.storeContextThenSend(this.getMacroAgentService().exportHistory(), (turn) => {
      this.setState({ aiPromptText: '' })
      return this.startTurn(prompt, turn)
    })
  }

  // ask the user to choose an AI setup before anything is sent
  addConsentNotice = () => {
    this.addConversation('AI', 'Please choose your AI setup first (see above): the free Ui.Vision AI, or your own AI in the settings.')
  }

  // close the send gate, store CONTEXT as the model context of a new prompt,
  // then hand that prompt's turn to SEND_TURN; report instead, with the gate
  // reopened, when the write fails, the chat changes, or Stop runs before the
  // write finishes, so every sent prompt has a stored context to resend from
  storeContextThenSend = async (context: AgentHistory, sendTurn: (turn: PromptTurn) => Promise<void>) => {
    const chatId = this.state.chatId
    const turn: PromptTurn = { promptId: crypto.randomUUID(), runSeq: ++this.runSeq }
    this.running = true
    this.setState({
      processRunning: true,
      statusText: 'Starting'
    })
    const writeError = await savePromptContext(chatId, turn.promptId, context).then(
      () => undefined,
      (error: Error) => error
    )
    if (turn.runSeq !== this.runSeq) {
      message.warning(`The prompt was not sent: chat ${chatId} was left before its model context was stored`)
    } else if (writeError !== undefined) {
      this.stop()
      message.error(`The prompt was not sent: storing its model context in chat ${chatId} failed: ${writeError.message}`)
    } else if (!this.running) {
      message.warning(`The prompt was not sent: Stop ran before its model context was stored in chat ${chatId}`)
    } else {
      await sendTurn(turn)
    }
  }

  // send PROMPT as the chat's next turn TURN under the agent's current model
  // context, which TURN's promptId holds in storage
  startTurn = (prompt: string, turn: PromptTurn) => {
    this.appendConversationItem({ sender: 'You', message: prompt, promptId: turn.promptId })

    return this.getMacroAgentService()
      .run(prompt)
      .then(() => {
        if (turn.runSeq !== this.runSeq) return
        this.running = false
        this.setState({ processRunning: false, statusText: '' })
        this.recordAgentHistory()
      })
      .catch((error) => {
        if (turn.runSeq !== this.runSeq) return
        console.log('error:>> ', error)
        this.running = false
        this.setState({ processRunning: false, statusText: '' })
        this.recordAgentHistory()
        this.addConversation('Error', error.message, true)
      })
  }

  // inline edit of sent prompt PROMPT_ID: drop it and every later transcript
  // entry, hand the agent the model context the prompt was first sent under,
  // and send TEXT in its place
  editPrompt = async (promptId: string, text: string) => {
    const chatId = this.state.chatId
    const context = await getPromptContext(chatId, promptId)
    if (context === undefined) {
      message.error(`No model context is stored for prompt ${promptId} of chat ${chatId}, so the edit cannot resend from that point`)
    } else if (this.state.processRunning || this.state.access !== 'owner') {
      message.warning('The edited prompt was not resent: a turn is running, or another tab owns this chat')
    } else if (isFreeTierConsentPending(this.props.config)) {
      this.addConsentNotice()
    } else {
      await this.storeContextThenSend(context, (turn) => this.resendPrompt(promptId, text, context, turn))
    }
  }

  // cut the transcript at sent prompt PROMPT_ID, hand the agent CONTEXT, and
  // send TEXT as TURN; Clear can empty the transcript while the edit's
  // context is being stored, so the cut point is found after that write
  resendPrompt = async (promptId: string, text: string, context: AgentHistory, turn: PromptTurn) => {
    const index = this.state.conversation.findIndex((item) => item.promptId === promptId)
    if (index === -1) {
      this.stop()
      message.warning('The edited prompt left the chat on screen before it could be resent')
    } else {
      this.dropPromptContexts(this.state.conversation.slice(index))
      this.getMacroAgentService().importHistory(context)
      this.agentSnapshot = context
      this.setState((prev) => ({ conversation: prev.conversation.slice(0, index) }), () => void this.startTurn(text, turn))
    }
  }

  // remove the stored model contexts of the prompts among ITEMS, which are
  // leaving the transcript
  dropPromptContexts = (items: ConversationItem[]) => {
    const promptIds = items.flatMap((item) => (item.promptId === undefined ? [] : [item.promptId]))
    void deletePromptContexts(this.state.chatId, promptIds)
  }

  stop = () => {
    this.running = false
    this.setState({ processRunning: false, statusText: '' })
  }

  // orphan the run in flight: its late resolve or reject sees a stale runSeq
  // and leaves the panel alone
  abandonRun = () => {
    this.running = false
    this.runSeq++
    this.setState({ processRunning: false, statusText: '' })
  }

  // works during a run too: the click means "abandon this run and start
  // fresh" — the service's generation bump silences whatever is still in
  // flight (API response, remaining tool calls)
  newChat = () => {
    this.abandonRun()
    this.getMacroAgentService().createNewChat()
    this.agentSnapshot = this.getMacroAgentService().exportHistory()
    this.setState({ chatId: crypto.randomUUID(), conversation: [] })
  }

  // show a saved chat and hand its model context to the agent; like newChat
  // it abandons a run in flight
  openChat = (record: ChatRecord) => {
    this.abandonRun()
    this.getMacroAgentService().importHistory(record.agent)
    this.agentSnapshot = record.agent
    this.setState({ chatId: record.id, conversation: record.transcript })
  }

  // History click: read the chat fresh, since another panel page can have
  // saved it after the menu listed it
  openStoredChat = async (id: string) => {
    const record = await getChat(id)
    if (record === undefined) {
      message.warning(`Chat ${id} is no longer in history`)
    } else {
      this.openChat(record)
    }
  }

  // History tab pick: show the chosen saved chat in the Chat tab
  openHistoryChat = async (id: string) => {
    await this.openStoredChat(id)
    this.showChatPane()
  }

  showChatPane = () => this.setState({ chatPane: 'chat' })

  // read the History entries each time the chat actions menu opens
  onChatActionsOpenChange = async (open: boolean) => {
    // closing the menu keeps the entries it listed
    if (!open) return
    this.setState({ chatHistory: await listChats() })
  }

  // Rename dialog OK: store the trimmed title; the actions menu relists
  // History on its next open, so the new title shows there
  commitChatRename = async (chatRename: ChatTitleDraft) => {
    this.setState({ chatRename: null })
    await this.runHistoryAction(chatRename.id, async () => {
      if (await renameChat(chatRename.id, chatRename.title.trim())) {
        message.success('Chat renamed')
      } else {
        message.warning(`Chat ${chatRename.id} is no longer in history`)
      }
    })
  }

  // History Delete: drop the stored chat; a chat open on screen stays there,
  // and its next message saves it again as a new History entry
  deleteStoredChat = (id: string) =>
    this.runHistoryAction(id, async () => {
      await deleteChat(id)
      message.success('Chat deleted from history')
    })

  // run History ACTION on stored chat ID unless another page owns it, since
  // that owner's next save would rewrite the record over the action
  runHistoryAction = async (id: string, action: () => Promise<void>) => {
    if (await this.runOnUnownedChat(id, action)) return
    message.warning(CHAT_OWNED_ELSEWHERE_NOTICE)
  }

  // run ACTION on chat ID while no other page owns it; resolves false without
  // running it otherwise. This page's own chat needs no lock request: as its
  // owner the page holds that lock already
  runOnUnownedChat = async (id: string, action: () => Promise<void>): Promise<boolean> => {
    let ran: boolean
    if (id !== this.state.chatId) {
      ran = await runWithChatLock(id, action)
    } else if (this.state.access === 'owner') {
      await action()
      ran = true
    } else {
      // a viewer page, or one whose lock request is pending: another page can own the chat
      ran = false
    }
    return ran
  }

  // banner and actions-menu Clone: copy the chat on screen and open the copy
  // in a new tab, where no page holds its lock yet, so it opens writable there
  // while the page owning the original runs on undisturbed
  cloneViewedChat = async () => {
    const cloneId = await cloneChat(this.state.chatId)
    await openPanelChat(cloneId)
  }

  // show the Rename dialog over the panel; OK stays off while the title is blank
  renderChatRenameDialog = (chatRename: ChatTitleDraft) => (
    <Modal
      open
      title="Rename chat"
      okButtonProps={{ disabled: chatRename.title.trim() === '' }}
      onOk={() => void this.commitChatRename(chatRename)}
      onCancel={() => this.setState({ chatRename: null })}
    >
      <Input
        autoFocus
        aria-label="Chat title"
        maxLength={CHAT_TITLE_MAX_LENGTH}
        value={chatRename.title}
        onChange={(e) => this.setState({ chatRename: { ...chatRename, title: e.target.value } })}
      />
    </Modal>
  )

  // wipe only the visible transcript — the agent keeps its session/context
  // (unlike newChat, which starts a fresh conversation with the model)
  clearChat = () => {
    this.dropPromptContexts(this.state.conversation)
    this.setState({
      conversation: []
    }, this.storeChat)
  }

  chooseFreeTier = () => {
    this.dismissDebugProviderChoice()
    if (this.props.updateConfig) {
      // the tier is explicit: "free" here must not inherit a PRO tier left
      // over in config from a previous selection
      this.props.updateConfig({ aiProvider: 'uivision', uivisionTier: 'free', shareUsageStatistics: true })
    }
    this.setState({ freeTierJustChosen: true })
  }

  // conversation, status bar and composer of the Chat tab
  renderChatPane() {
    // a viewer page, or one whose lock request is pending, shows its chat read-only
    const readOnly = this.state.access !== 'owner'
    // a sent prompt is editable on the owner page between turns
    const onEditPrompt = readOnly || this.state.processRunning ? undefined : this.editPrompt
    return (
      <>
        <div className="ai-chat">
          <div ref={this.conversationRef} className="ai-conversation" onScroll={this.onConversationScroll}>
            {(this.state.debugProviderChoice || isFreeTierConsentPending(this.props.config))
              ? <AiChatProviderChoice showClosePreview={this.state.debugProviderChoice} onClosePreview={this.dismissDebugProviderChoice} onChooseFreeTier={this.chooseFreeTier} onOpenSettings={this.openAiSettings} />
              : this.state.conversation.length === 0
                ? <AiChatWelcome editing={this.props.editing} macrosExtra={this.props.macrosExtra} logs={this.props.logs} welcomeChipSeed={this.welcomeChipSeed} freeTierJustChosen={this.state.freeTierJustChosen} onSend={this.send} onOpenSettings={this.openAiSettings} />
                : null}
            {!this.state.debugProviderChoice && this.state.conversation.map((item, i) => {
              return (
                <AiChatMessageItem key={item.promptId ?? i} item={item} onOpenSettings={this.openAiSettings} addConversation={this.addConversation} onEditPrompt={onEditPrompt} />
              )
            })}
          </div>
          {this.runStatusText() !== null ? (
            <div className="ai-status-bar">
              <span className="ai-status-spinner" />
              <span className="ai-status-text">{this.runStatusText()}</span>
            </div>
          ) : null}
        </div>
        <div className="chat-footer">
          {this.state.access === 'viewer' ? (
            <Alert
              className="chat-read-only"
              type="info"
              showIcon
              message={CHAT_OWNED_ELSEWHERE_NOTICE}
              action={<Button className="chat-clone-button" size="small" onClick={() => void this.cloneViewedChat()}>Clone</Button>}
            />
          ) : null}
          <Input.TextArea
            className="chat-input"
            aria-label="Message AI"
            disabled={readOnly}
            placeholder="Ask anything or describe a task…"
            autoSize={{ minRows: 1, maxRows: 6 }}
            value={this.state.aiPromptText}
            onChange={(e) => this.setState({ aiPromptText: e.target.value })}
            onKeyDown={(e) => {
              // Enter sends, Shift+Enter inserts a newline
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                this.send()
              }
            }}
          />
          <div className="chat-actions">
            {this.state.chatRename !== null ? this.renderChatRenameDialog(this.state.chatRename) : null}
            <Dropdown trigger={['click']} placement="topLeft" onOpenChange={this.onChatActionsOpenChange} menu={{
              // each entry acts through its own onClick; keys only identify entries
              items: [
                {
                  key: 'new',
                  label: this.state.processRunning ? 'New chat (stops the current run)' : 'New chat',
                  disabled: readOnly,
                  onClick: () => this.newChat()
                },
                {
                  key: 'clear',
                  label: 'Clear chat',
                  disabled: this.state.conversation.length === 0 || readOnly,
                  onClick: () => this.clearChat()
                },
                {
                  // an empty chat has nothing to copy, and one that never held a message has no stored record
                  key: 'clone',
                  label: 'Clone in new tab',
                  disabled: this.state.conversation.length === 0,
                  onClick: () => void this.cloneViewedChat()
                },
                {
                  key: 'history',
                  label: 'History',
                  disabled: this.state.chatHistory.length === 0,
                  children: this.state.chatHistory.map((record) => ({
                    key: record.id,
                    label: record.title,
                    children: [
                      {
                        key: `${record.id}:open`,
                        label: this.state.processRunning ? 'Open (stops the current run)' : 'Open',
                        disabled: record.id === this.state.chatId,
                        onClick: () => void this.openStoredChat(record.id)
                      },
                      {
                        key: `${record.id}:open-tab`,
                        label: 'Open in new tab',
                        onClick: () => void openPanelChat(record.id)
                      },
                      {
                        key: `${record.id}:rename`,
                        label: 'Rename',
                        disabled: record.id === this.state.chatId && readOnly,
                        onClick: () => this.setState({ chatRename: { id: record.id, title: record.title } })
                      },
                      {
                        key: `${record.id}:delete`,
                        label: 'Delete',
                        danger: true,
                        disabled: record.id === this.state.chatId && readOnly,
                        onClick: () => void this.deleteStoredChat(record.id)
                      }
                    ]
                  }))
                }
              ]
            }}>
              <Button
                className="new-chat-button"
                shape="circle"
                type="text"
                aria-label="Chat actions"
              >
                <FontAwesomeIcon icon={faPlus} />
              </Button>
            </Dropdown>
            <div className="chat-model-control">
              {!this.state.debugProviderChoice && !isFreeTierConsentPending(this.props.config) && <AIEnginePicker config={this.props.config} updateConfig={this.props.updateConfig} disabled={this.state.processRunning || readOnly} />}
            </div>
            {this.state.processRunning ? (
              <Tooltip title="Stop">
                <Button aria-label="Stop" className="send-button stop" shape="circle" type="primary" danger onClick={this.stop}>
                  <FontAwesomeIcon icon={faStop} />
                </Button>
              </Tooltip>
            ) : (
              <Tooltip title="Send (Enter)">
                <Button
                  className="send-button"
                  aria-label="Send message"
                  shape="circle"
                  type="primary"
                  disabled={this.state.aiPromptText.trim() === '' || readOnly}
                  onClick={() => {
                    this.send()
                  }}
                >
                  <FontAwesomeIcon icon={faArrowUp} />
                </Button>
              </Tooltip>
            )}
          </div>
        </div>
      </>
    )
  }

  // Chat and History sub-tabs of the AI chat section
  render() {
    return (
      <Tabs
        className="ai-chat-tabs"
        type="card"
        size="small"
        activeKey={this.state.chatPane}
        onChange={(key) => this.setState({ chatPane: key as AiChatPane })}
        items={[
          {
            key: 'chat',
            label: 'Chat',
            children: this.renderChatPane()
          },
          {
            key: 'history',
            label: 'History',
            destroyInactiveTabPane: true,
            children: (
              <AiChatHistory
                chatId={this.state.chatId}
                processRunning={this.state.processRunning}
                onOpenChat={(id) => void this.openHistoryChat(id)}
                onShowChat={this.showChatPane}
              />
            )
          }
        ]}
      />
    )
  }
}

export default connect(
  (state: State) => ({
    status: state.status,
    config: state.config,
    editing: state.editor.editing,
    ui: state.ui,
    logs: state.logs,
    macrosExtra: state.editor.macrosExtra
  }),
  (dispatch: Dispatch) => bindActionCreators({ ...actions, ...simpleActions }, dispatch)
)(AiChat)
