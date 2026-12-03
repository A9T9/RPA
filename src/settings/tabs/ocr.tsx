// Settings > OCR — extracted from the old settings modal in header.js.
// The manual OCRTEXTX calibration and "Screen Scaling %" fields were removed
// in the move: the uiv.ocr.* finders compute coordinates straight from the
// OCR response; only the legacy XClickTextRelative bridge still reads the
// stored calibration value (default 6), which needs no UI.
import React from 'react'
import { connect } from 'react-redux'
import { bindActionCreators, Dispatch } from 'redux'
import { Button, Input, message, Radio, Select } from 'antd'

import CONFIG from '@/config'
import * as actions from '@/actions'
import { Actions, Actions as simpleActions } from '@/actions/simple_actions'
import { isCVTypeForDesktop } from '@/common/cv_utils'
import { currentDesktopOs, currentDesktopOsName, DesktopOs } from '@/common/ts_utils'
import { cn } from '@/common/utils'
import { ocrViewport, isXModuleOcrAvailable } from '@/modules/ocr'
import { store } from '@/redux'
import { isOcrSpaceFreeKey, testOcrSpaceAPIKey, installedLocalOcrLanguages, ocrEngineNameForNumber, ocrEngineReader, isOcrEngineNumber, describeOcrEngineNumbers } from '@/services/ocr'
import { ocrLanguageOptions } from '@/services/ocr/languages'
import { State } from '@/reducers/state'

interface OcrTabProps {
  config: { [key: string]: any }
  updateConfig: (config: { [key: string]: any }) => void
}

interface OcrTabState {
  ocrLanguageOptions: Array<{ text: string, value: string }>
  userEnteredOCRAPIKey: string
  connectedAPIEndpointType: string | null
  testingOcrAPI: boolean
  // Desktop Automation XModule status for the Local OCR section header:
  // null = still probing
  xmoduleInstalled: boolean | null
}

// One engine radio in the OCR settings tab: the classic engine number it
// selects, the desktop OS hiding it (absent: shown on every OS), and its
// label built from that number and the engine name a JS script writes for
// it; labels naming no number leave the number parameter unread
interface EngineRadio {
  engineNumber: number
  hiddenOnDesktopOs?: DesktopOs
  renderLabel: (engineNumber: number, engineName: string | undefined) => React.ReactNode
}

/**
 * Return the given engine radios after confirming each selects a classic OCR
 * engine; throw naming the first radio whose number selects none.
 */
function requireKnownEngineRadios (radios: readonly EngineRadio[]): readonly EngineRadio[] {
  const unknownRadio = radios.find((radio) => !isOcrEngineNumber(radio.engineNumber))

  if (unknownRadio !== undefined) {
    throw new Error(
      `OCR settings engine radio number ${unknownRadio.engineNumber} selects no classic OCR engine; ` +
      `expected one of ${describeOcrEngineNumbers()}`
    )
  }
  return radios
}

/**
 * Render an OCR.Space engine radio label naming its engine number and the
 * engine name a JS script writes for it.
 */
const renderOcrSpaceRadioLabel = (engineNumber: number, engineName: string | undefined): React.ReactNode => (
  <>OCR.Space, Engine{engineNumber} (ID &ldquo;{engineName}&rdquo;)</>
)

// Local OCR engine radios, in display order
const LOCAL_ENGINE_RADIOS = requireKnownEngineRadios([
  // id 98, {engine: 'builtin'} in JS scripts: the ocrs engine in
  // the native app — the SAME recognition on every OS.
  {
    engineNumber: 98,
    renderLabel: (_engineNumber, engineName) => <>Built-in Cross-Platform OCR (ID &ldquo;{engineName}&rdquo;)</>
  },
  // id 99: the OS reader (Windows.Media.Ocr / Apple Vision).
  // On Linux there is no separate OS reader — both ids run the
  // cross-platform engine, so only one local option is shown.
  {
    engineNumber: 99,
    hiddenOnDesktopOs: 'linux',
    renderLabel: (_engineNumber, engineName) => (
      <>Built-in local {currentDesktopOsName()} OCR (ID &ldquo;{engineName}&rdquo;)</>
    )
  }
])

// Cloud OCR engine radios, in display order; engine 1 has no radio, since
// componentDidMount moves a stored engine 1 to engine 2
const CLOUD_ENGINE_RADIOS = requireKnownEngineRadios([
  { engineNumber: 2, renderLabel: renderOcrSpaceRadioLabel },
  { engineNumber: 3, renderLabel: renderOcrSpaceRadioLabel },
  // id 90, {engine: 'aiprovider'}: the configured AI provider as
  // OCR engine — like using ai.ask for OCR, but integrated with
  // findText & Co the way OCR.Space is (proxy task: 'aiocr').
  {
    engineNumber: 90,
    renderLabel: (_engineNumber, engineName) => (
      <>
        Use{' '}
        <a
          href="#ai"
          onClick={e => { e.preventDefault(); e.stopPropagation(); window.location.hash = 'ai' }}
        >
          AI Provider
        </a>
        {' '}(ID &ldquo;{engineName}&rdquo;)
      </>
    )
  }
])

class OcrTab extends React.Component<OcrTabProps, OcrTabState> {
  state: OcrTabState = {
    ocrLanguageOptions: this.props.config.ocrLanguageOption || ocrLanguageOptions,
    userEnteredOCRAPIKey: '',
    connectedAPIEndpointType: null,
    testingOcrAPI: false,
    xmoduleInstalled: null
  }

  componentDidMount () {
    // Engine1 was removed from the UI; move stored selections to Engine2.
    if (this.props.config.ocrEngine === 1) {
      this.props.updateConfig({ ocrEngine: 2 })
    }
    const key = this.props.config.ocrSpaceApiKey
    if (key) {
      this.setState({ connectedAPIEndpointType: isOcrSpaceFreeKey(key) ? 'free' : 'pro' })
    }
    isXModuleOcrAvailable()
      .then(installed => this.setState({ xmoduleInstalled: installed }))
      .catch(() => this.setState({ xmoduleInstalled: false }))
  }

  onConfigChange = (key: string, val: any) => {
    this.props.updateConfig({ [key]: val })
  }

  onChangeDefaultOCREngine = (value: string) => {
    const onConfigChange = this.onConfigChange
    const lastSelectedEngine = this.props.config.ocrEngine
    onConfigChange('ocrEngine', parseInt(value, 10))
    if (value === '99') {
      // Local OCR = the OS engine inside the Desktop Automation native app.
      // Narrow the language list to what the OS can actually read.
      installedLocalOcrLanguages()
        .then(
          (codes: string[]) => {
            const newOcrlangAr = ocrLanguageOptions.filter(item => codes.indexOf(item.value) > -1)
            if (!newOcrlangAr.length) {
              // host answered but reported nothing usable — keep the full
              // list rather than an empty dropdown
              this.setState({ ocrLanguageOptions: ocrLanguageOptions })
              onConfigChange('ocrLanguageOption', ocrLanguageOptions)
              onConfigChange('ocrLanguage', 'eng')
              return
            }
            this.setState({ ocrLanguageOptions: newOcrlangAr })
            onConfigChange('ocrLanguageOption', newOcrlangAr)
            const haveEng = newOcrlangAr.filter((lang) => lang.value === 'eng')
            onConfigChange('ocrLanguage', haveEng.length !== 0 ? 'eng' : newOcrlangAr[0]['value'])
          },
          () => {
            onConfigChange('ocrLanguage', 'eng')
            onConfigChange('ocrLanguageOption', this.state.ocrLanguageOptions)
            onConfigChange('ocrEngine', lastSelectedEngine)
            message.info('status updated: Not Installed')
          }
        )
    } else {
      this.setState({ ocrLanguageOptions: ocrLanguageOptions })
      onConfigChange('ocrLanguageOption', ocrLanguageOptions)
      onConfigChange('ocrLanguage', 'eng')
    }
  }

  onTestOcrApiKey = () => {
    const onConfigChange = this.onConfigChange
    const key = this.state.userEnteredOCRAPIKey?.trim()
    if (!key) {
      message.error('Please enter a valid API key')
      return
    }
    const isFreeApiKey = isOcrSpaceFreeKey(key)
    // Pro endpoints (apipro1 main / apipro2 backup) are shared by ALL
    // engines; the engine is selected via the OCREngine request param,
    // not the URL. Just use the main pro endpoint here.
    const url = isFreeApiKey ? CONFIG.ocr.freeApiEndpoint : CONFIG.ocr.proApi1Endpoint

    testOcrSpaceAPIKey({ key, url }).then((res: any) => {
      if (res) {
        this.setState({ connectedAPIEndpointType: isFreeApiKey ? 'free' : 'pro' })
        onConfigChange('ocrSpaceApiKey', key)
      } else {
        message.error('Invalid API key')
        this.setState({ connectedAPIEndpointType: null })
        onConfigChange('ocrSpaceApiKey', '')
      }
    }).catch((e: Error) => {
      message.error(e.message)
    })
  }

  /**
   * Render one radio per engine radio this desktop OS shows, in table order,
   * each selecting its engine number and labelled with that engine's name.
   */
  renderEngineRadios (radios: readonly EngineRadio[]): JSX.Element[] {
    return radios
      .filter((radio) => radio.hiddenOnDesktopOs !== currentDesktopOs())
      .map((radio) => (
        <Radio
          key={radio.engineNumber}
          value={String(radio.engineNumber)}
          onClick={() => this.onChangeDefaultOCREngine(String(radio.engineNumber))}
        >
          {radio.renderLabel(radio.engineNumber, ocrEngineNameForNumber(radio.engineNumber))}
        </Radio>
      ))
  }

  render () {
    const { config } = this.props
    const engineReader = ocrEngineReader(config.ocrEngine)
    const onConfigChange = this.onConfigChange

    const paneClass = cn('ocr-pane', {
      'ocr-disabled': config.ocrMode === 'disabled',
      'ocr-enabled': config.ocrMode === 'enabled'
    }) || ''

    return (
      <div className={paneClass}>
        <div>
          <p>
            <span className="label-text">Select Default OCR Engine</span>
          </p>
        </div>
        <div className="row">
          <span className="label-text">Local OCR — needs the{' '}
            <a
              href="#desktop-automation"
              onClick={e => { e.preventDefault(); window.location.hash = 'desktop-automation' }}
            >
              Desktop Automation XModule
            </a>
            {this.state.xmoduleInstalled === null
              ? ''
              : this.state.xmoduleInstalled
                ? ' (status: installed)'
                : ' (status: not installed)'}
            {'  ['}
            <a href="https://go.ui.vision/?help=ocr-local" target="_blank">more info</a>
            {']'}
          </span>
          <br />
          <Radio.Group
            className="radio-block"
            style={{ marginLeft: '5%' }}
            value={'' + config.ocrEngine}
          >
            {this.renderEngineRadios(LOCAL_ENGINE_RADIOS)}
          </Radio.Group>
        </div>
        <div className="row">
          <span className="label-text">Cloud OCR — to use Ocr.Space you need a{' '}
            <a href="https://go.ui.vision/?help=free-ocr-api" target="_blank">Free OCR API account</a>
          </span>
          <br />
          <Radio.Group
            className="radio-block"
            style={{ marginLeft: '5%' }}
            value={'' + config.ocrEngine}
          >
            {this.renderEngineRadios(CLOUD_ENGINE_RADIOS)}
          </Radio.Group>
          <div>
            <span className="label-text">OCR.Space OCR API Key:</span>
            <Input
              type="text"
              style={{ width: '120px' }}
              value={this.state.userEnteredOCRAPIKey}
              disabled={engineReader !== 'ocrSpace'}
              onChange={(e) => this.setState({ userEnteredOCRAPIKey: e.target.value })}
            />
            <Button
              type="primary"
              style={{ marginLeft: '8px' }}
              disabled={engineReader !== 'ocrSpace'}
              onClick={this.onTestOcrApiKey}
            >
              Test
            </Button>
            {this.state.connectedAPIEndpointType ? (
              <span className="api-key-notification">
                API key stored. Connected to {this.state.connectedAPIEndpointType.toUpperCase()} endpoint.
              </span>
            ) : null}
          </div>
        </div>

        <div className="row">
          <div>
            <span className="label-text">Default OCR language</span>
            <Select
              style={{ width: '150px' }}
              placeholder="OCR Language"
              value={config.ocrLanguage}
              disabled={
                // engine 2 and the AI provider auto-detect the language;
                // the local readers work with no OCR.Space account
                config.ocrEngine === 2 || engineReader === 'aiProvider' ||
                (config.ocrMode === 'disabled' && engineReader !== 'local')
              }
              onChange={(val) => onConfigChange('ocrLanguage', val)}
            >
              {this.state.ocrLanguageOptions.map((item) => (
                <Select.Option value={item.value} key={item.value}>
                  {item.text}
                </Select.Option>
              ))}
            </Select>
          </div>

          <div>
            You can overwrite the default OCR settings in the macro with{' '}
            <a href="https://go.ui.vision/?help=ocrlanguage" target="_blank">!OCRLanguage</a>{' '}
            and{' '}
            <a href="https://go.ui.vision/?help=ocrengine" target="_blank">!OCREngine</a>.
          </div>
        </div>
        <div className="row">
          <p>
            <Button
              type="primary"
              loading={this.state.testingOcrAPI}
              disabled={
                // every engine but the local readers and the AI provider,
                // an unlisted number included, needs the account/key
                config.ocrMode === 'disabled' &&
                engineReader !== 'local' && engineReader !== 'aiProvider'
              }
              onClick={() => {
                this.setState({ testingOcrAPI: true })

                const isDesktopMode = isCVTypeForDesktop(config.cvScope)
                if (isDesktopMode) store.dispatch(Actions.setOcrInDesktopMode(true))

                ocrViewport({
                  store: (window as any)['store'],
                  isDesktop: isDesktopMode
                })
                  .catch((e: Error) => {
                    // #150/#160/#170: in Browser Vision mode the overlay
                    // draws into the last-used WEBSITE tab — being on this
                    // settings tab (or any extension/chrome:// page) when
                    // clicking the test leaves it no page to draw on
                    message.error(/#1[567]0/.test(e.message)
                      ? 'The overlay test needs a normal website tab: open one (and play any macro once so Ui.Vision targets it), then click the test again. ' + e.message
                      : e.message)
                  })
                  .then(() => {
                    this.setState({ testingOcrAPI: false })
                    store.dispatch(Actions.setOcrInDesktopMode(false))
                  })
              }}
            >
              Show OCR Overlay
            </Button>
            <span style={{ marginLeft: '10px' }}>
              currently in <b>{isCVTypeForDesktop(config.cvScope) ? 'Desktop' : 'Browser'} Vision</b> mode —{' '}
              <a
                href="#vision"
                onClick={e => { e.preventDefault(); window.location.hash = 'vision' }}
              >
                change in Vision settings
              </a>
            </span>
          </p>

          <p>
            {isCVTypeForDesktop(config.cvScope)
              ? 'The test runs OCR on a desktop screenshot and displays the result as overlay.'
              : 'The test runs OCR on the currently active browser tab and displays the result as overlay.'}
          </p>
        </div>

      </div>
    )
  }
}

export default connect(
  (state: State) => ({
    config: (state as any).config
  }),
  (dispatch: Dispatch) => bindActionCreators({ ...actions, ...simpleActions } as any, dispatch)
)(OcrTab as any)
