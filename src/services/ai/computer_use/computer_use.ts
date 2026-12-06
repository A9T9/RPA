import { isTupleMember } from '@/common/ts_utils'
import { ComputerUseMessageType } from './model'
import { ProcessedImageResult, scaleForVision, VISION_PIXEL_BUDGET } from '../vision_image_scale'

export interface ComputerUseActionResult {
  success: boolean
  message: string
  coordinates: string[] | number[]
}

// Declare the screenshot, action, and log callbacks ComputerUse runs; both
// sampling engines extend it through ComputerUseSamplingParams and forward
// these fields unchanged
export interface ComputerUseParams {
 captureScreenShotFunction: () => Promise<ArrayBuffer | null>
 handleMouseAction: (action: any, capture: ProcessedImageResult | null) => Promise<ComputerUseActionResult>
 handleKeyboardAction: (action: any) => Promise<ComputerUseActionResult>
 logMessage: (message: string, userOrAi?: ComputerUseMessageType, isActionOrResult?: 'action' | 'result') => void
}

// Declare the model and loop-stop callback both sampling engines read beside
// the ComputerUse callbacks
export interface ComputerUseSamplingParams extends ComputerUseParams {
 model: string
 getTerminationRequest: (loopCompletedCount: number) => 'max_loop_reached' | 'player_stopped' | 'stop_requested' | undefined
}

// List the model actions that click at a coordinate
export const CLICK_COMMANDS = ['left_click', 'right_click', 'double_click'] as const

// List the model actions ComputerUse forwards to handleMouseAction as mouse commands,
// in the order the OpenAI-compatible computer tool schema presents them
export const MOUSE_COMMANDS = [...CLICK_COMMANDS, 'mouse_move'] as const

export type MouseCommand = (typeof MOUSE_COMMANDS)[number]

// List the model actions the OpenAI-compatible computer tool schema offers, in its order
export const COMPUTER_ACTIONS = ['screenshot', ...MOUSE_COMMANDS, 'type', 'key'] as const

// List the model actions ComputerUse converts: the schema's actions and the key_press
// spelling of a key action
const CONVERTED_ACTIONS = [...COMPUTER_ACTIONS, 'key_press'] as const

class ComputerUse {
  screenshotCount: number
  lastCoords: any
  config: any
  keyMap: any
  // The last screenshot as scaled for the model, null before the first one;
  // a mouse action maps the model's point back through it
  capture: ProcessedImageResult | null = null
  // Dimensions of the last screenshot as sent to the model — needed to
  // convert normalized (0-1000) coordinates some models return (e.g. Gemini)
  lastImageSize: { width: number; height: number } | null = null

  constructor( private params: ComputerUseParams  ) {
    this.screenshotCount = 0
    this.lastCoords = null
    this.config = {
      timeoutSeconds: 30,
      closeRPA: false,
      closeBrowser: false
    }

    // Map API key names to Ui.Vision format
    this.keyMap = {
      Return: '${KEY_ENTER}',
      Enter: '${KEY_ENTER}',
      Tab: '${KEY_TAB}',
      Escape: '${KEY_ESC}',
      Backspace: '${KEY_BKSP}',
      Delete: '${KEY_DELETE}',
      ArrowUp: '${KEY_UP}',
      Arrow_Down: '${KEY_DOWN}',
      Arrow_Left: '${KEY_LEFT}',
      Arrow_Right: '${KEY_RIGHT}',
      Home: '${KEY_HOME}',
      End: '${KEY_END}',
      Page_Up: '${KEY_PGUP}',
      Page_Down: '${KEY_PGDN}',
      Space: '${KEY_SPACE}',
      Control: '${KEY_CTRL}',
      Alt: '${KEY_ALT}',
      Shift: '${KEY_SHIFT}',
      F1: '${KEY_F1}',
      F2: '${KEY_F2}',
      F3: '${KEY_F3}',
      F4: '${KEY_F4}',
      F5: '${KEY_F5}',
      F6: '${KEY_F6}',
      F7: '${KEY_F7}',
      F8: '${KEY_F8}',
      F9: '${KEY_F9}',
      F10: '${KEY_F10}',
      F11: '${KEY_F11}',
      F12: '${KEY_F12}'
    }
  }

  async processAction(action: any) {
    console.log('Processing action:', action)

    // Convert API action format to Ui.Vision format
    const uiVisionAction = this.convertToUIVisionFormat(action)
    if (!uiVisionAction.success) {
      return uiVisionAction // Return error if conversion failed
    }

    console.log('Converted action:', uiVisionAction.action)

    // Use the converted action
    return await this.executeUIVisionAction(uiVisionAction.action)
  }

  convertToUIVisionFormat(action: any) {
    try {
      // Read the action name only when ComputerUse converts it, so the compiler checks
      // each name a branch compares against CONVERTED_ACTIONS
      const name = isTupleMember(CONVERTED_ACTIONS, action.action) ? action.action : undefined

      // Handle key/text input conversion
      if ((name === 'key' && action.text) || (name === 'key_press' && action.key)) {
        const keyValue = action.text || action.key
        return {
          success: true,
          action: {
            command: 'xtype',
            value: this.keyMap[keyValue] || keyValue,
            type: 'keyboard'
          }
        }
      }

      // Handle text typing
      if (name === 'type' && action.text) {
        return {
          success: true,
          action: {
            command: 'xtype',
            value: action.text,
            type: 'text'
          }
        }
      }

      // Handle mouse actions 
      if (isTupleMember(MOUSE_COMMANDS, action.action)) {
        let coords = action.coordinates || action.coordinate

        if (!coords) {
          return {
            success: false,
            error: 'Coordinates not found'
          }
        }

        if( Array.isArray(coords)) {
          coords = { x: coords[0], y: coords[1] }
        } else if (coords instanceof Object && coords.x && coords.y) {
          coords = { x: coords.x, y: coords.y }
        } else {
          return {
            success: false,
            error: 'Invalid coordinates format' + JSON.stringify(coords)
          }
        }

        // if (action.coordinates) {
        //   coords = action.coordinates
        // } else if (action.coordinate && Array.isArray(action.coordinate)) {
        //   coords = { x: action.coordinate[0], y: action.coordinate[1] }
        // }

        if (coords) {
          return {
            success: true,
            action: {
              command: action.action,
              x: coords.x,
              y: coords.y,
              type: 'mouse'
            }
          }
        }
      }

      // Handle screenshot
      if (name === 'screenshot') {
        return {
          success: true,
          action: {
            command: 'screenshot',
            type: 'capture'
          }
        }
      }

      return {
        success: false,
        error: `Unable to convert action: ${JSON.stringify(action)}`
      }
    } catch (error: any) {
      console.error('Error converting action:', error)
      return {
        success: false,
        error: `Conversion error: ${error.message}`
      }
    }
  }

  async executeUIVisionAction(action: any) {
    try {
      switch (action.type) {
        case 'keyboard':
        case 'text':
          const keyResult = await this.params.handleKeyboardAction(action)
          return {
            success: keyResult.success,
            message: `Typed: ${action.value}`
          }

        case 'mouse':
          this.params.logMessage('Taking screenshot', 'status')
          return await this.params.handleMouseAction(action, this.capture)

        case 'capture':
          return await this.handleScreenshot()

        default:
          return {
            success: false,
            error: `Unknown action type: ${action.type}`
          }
      }
    } catch (error: any) {
      console.error('Error executing action:', error)
      return {
        success: false,
        error: error.message
      }
    }
  }

  async handleScreenshot() {
    this.params.logMessage('Taking screenshot', 'status')
    const imageBuffer = await this.params.captureScreenShotFunction()
    if (!imageBuffer) {
      return {
        success: false,
        message: 'Failed to take screenshot'
      }
    }

    this.params.logMessage('Screenshot taken', 'user', 'result')
    // console.log('imageBuffer:>> ', imageBuffer)

    const processedImage = await scaleForVision(VISION_PIXEL_BUDGET, imageBuffer)
    this.capture = processedImage
    this.lastImageSize = { width: processedImage.scaledWidth, height: processedImage.scaledHeight }

    console.log('processedImage:>> ', processedImage)

    const base64Image = Buffer.from( processedImage.scaledBuffer).toString('base64')
    return {
      success: true,
      message: 'Screenshot taken with Ui.Vision',
      base64Image: base64Image
    }
  }
}

export default ComputerUse
