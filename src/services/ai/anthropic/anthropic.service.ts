import { captureExecutionCloudCall } from '@/common/execution_locality'
import Anthropic from '@anthropic-ai/sdk'
import { MessageParam } from '@anthropic-ai/sdk/resources'
import { parseCoordinates, scaleImageIfNeeded } from './anthropic_image_geometry'
import { scaleForVision } from '../vision_image_scale'
// import sharp, { Metadata } from 'sharp'

import { ANTHROPIC } from '@/common/constant'

type ProcessImageResult = {
  coords: Array<{ x: number; y: number }>
  isSinglePoint?: boolean
  aiResponse: string
}

export const NO_ANTHROPIC_API_KEY_ERROR = `E351: No Anthropic API key entered.`

class AnthropicService {
  private apiKey: string
  private anthropic: Anthropic
  // AI_MODEL = 'claude-3-5-sonnet-20241022'
  MAX_TOKENS = 1024

  /**
   * Create an Anthropic API client.
   * @param apiKey Anthropic API key; empty throws NO_ANTHROPIC_API_KEY_ERROR
   * @param baseURL Anthropic API endpoint, ANTHROPIC.DEFAULT_BASE_URL or an Anthropic-compatible proxy
   */
  constructor(apiKey: string, baseURL: string) {
    if (!apiKey) {
      throw new Error(NO_ANTHROPIC_API_KEY_ERROR)
    }

    this.apiKey = apiKey
    this.anthropic = new Anthropic({
      apiKey: this.apiKey,
      baseURL,
      dangerouslyAllowBrowser: true
    })
  }

  uivError = (error: any) => {
    if (error instanceof Error) {
      if (error.message.includes('Expected either apiKey or authToken to be set')) {
        return new Error(NO_ANTHROPIC_API_KEY_ERROR)
      } else if (error.message.includes('invalid x-api-key')) {
        return new Error('Invalid API key. Please re-enter and save it.')
      }
      return new Error(`E352: Anthropic API returned error: ${error.message}`)
    }
    return new Error(`E352: Anthropic API returned error: ${error.message}`)
  }

  async getPromptResponse(promptText: string): Promise<string> {
    const recordCloudCall = captureExecutionCloudCall('anthropic')
    try {
      recordCloudCall()
      const message = await this.anthropic.messages.create({
        model: ANTHROPIC.COMPUTER_USE_MODEL,
        max_tokens: this.MAX_TOKENS,
        messages: [{ role: 'user', content: promptText }]
      })

      const responseText = message.content[0].type === 'text' ? message.content[0].text : ''
      console.log("Claude's response:", responseText)

      const promptResponseText = responseText.replace("Claude's response: ", '')

      return promptResponseText
    } catch (error) {
      console.error('Error getting response from Anthropic:', error)
      throw this.uivError(error)
    }
  }

  async readTextInImage(imageBuffer: ArrayBuffer): Promise<string> {
    const recordCloudCall = captureExecutionCloudCall('anthropic')
    const mainImageBase64 = Buffer.from(imageBuffer).toString('base64')

    try {
      console.log('mainImageBase64:>> ', imageBuffer)

      // Call Anthropic API
      recordCloudCall()
      const message = await this.anthropic.messages.create({
        model: ANTHROPIC.COMPUTER_USE_MODEL,
        max_tokens: this.MAX_TOKENS,
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: 'Read text in the image'
              },
              {
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: 'image/png',
                  data: mainImageBase64
                }
              }
            ]
          }
        ]
      })

      const responseText = message.content[0].type === 'text' ? message.content[0].text : ''
      console.log("Claude's response:", responseText)

      const promptResponseText = responseText.replace("Claude's response: ", '')

      return promptResponseText
    } catch (error) {
      console.error('Error processing image:', error)
      throw error
    }
  }

  // One prompt + pre-scaled image(s) in, the model's text out. The caller
  // owns any image scaling and coordinate back-conversion (unlike the
  // aiPrompt/aiScreenXY methods below, which scale internally) — used by the
  // aiprovider OCR engine, which needs the exact scale factor it applied.
  async promptWithImages(promptText: string, imageBuffers: ArrayBuffer[]): Promise<string> {
    const recordCloudCall = captureExecutionCloudCall('anthropic')
    const content: any[] = [{ type: 'text', text: promptText }]
    for (const buffer of imageBuffers) {
      content.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: 'image/png',
          data: Buffer.from(buffer).toString('base64')
        }
      })
    }
    try {
      recordCloudCall()
      const message = await this.anthropic.messages.create({
        model: ANTHROPIC.COMPUTER_USE_MODEL,
        max_tokens: 4096, // OCR of a text-heavy screen needs room
        messages: [{ role: 'user', content }]
      })
      return message.content[0].type === 'text' ? message.content[0].text : ''
    } catch (error) {
      throw this.uivError(error)
    }
  }

  /*
   * Process image
   *
   * @param {ArrayBuffer[]} imageBuffers - Array of image buffers
   * @param {string} promptText - Prompt text
   * @param {string} mainImageFileName - Name of the main image file eg. main.png
   * @param {string} searchImageFileName - Name of the search image file eg. search.png
   */
  async aiPromptProcessImage(
    mainImageBuffer: ArrayBuffer | null,
    searchImageBuffer: ArrayBuffer | null,
    promptText: string
    // mainImageFileName: string
  ): Promise<ProcessImageResult> {
    const recordCloudCall = captureExecutionCloudCall('anthropic')
    try {
      // Scale images if needed
      const mainImageData = mainImageBuffer && (await scaleImageIfNeeded(mainImageBuffer))
      const searchImageData = searchImageBuffer && (await scaleImageIfNeeded(searchImageBuffer))

      const mainImageBase64 = mainImageData && Buffer.from(mainImageData.buffer).toString('base64')
      const searchImageBase64 = searchImageData && Buffer.from(searchImageData.buffer).toString('base64')

      const anthropicMessagesContent: MessageParam['content'] = []

      anthropicMessagesContent.push({
        type: 'text',
        text: promptText
      })

      if (mainImageBase64) {
        anthropicMessagesContent.push({
          type: 'image',
          source: {
            type: 'base64',
            media_type: 'image/png',
            data: mainImageBase64
          }
        })
      }

      if (searchImageBase64) {
        anthropicMessagesContent.push({
          type: 'image',
          source: {
            type: 'base64',
            media_type: 'image/png',
            data: searchImageBase64
          }
        })
      }

      // Call Anthropic API
      recordCloudCall()
      const message = await this.anthropic.messages.create({
        model: ANTHROPIC.COMPUTER_USE_MODEL,
        max_tokens: 1024,
        messages: [
          {
            role: 'user',
            content: anthropicMessagesContent
          }
        ]
      })

      const responseText = message.content[0].type === 'text' ? message.content[0].text : ''
      console.log("Claude's response:", responseText)
      const aiResponse = responseText.replace("Claude's response: ", '')

      // Check if image was found
      if (responseText.toLowerCase().includes('not found')) {
        console.log('Reference image could not be found in the main image')
        throw new Error('Reference image could not be found in the main image')
      }

      // Parse coordinates
      const { coords: scaledCoords, isSinglePoint } = parseCoordinates(responseText)

      if (!mainImageData || scaledCoords.length === 0) {
        console.log('Could not parse coordinates')
        return { coords: [{ x: 0, y: 0 }], isSinglePoint: false, aiResponse }
      }

      // Scale coordinates back to original image size
      const originalCoords = scaledCoords.map((coord) => ({
        x: Math.round(coord.x / mainImageData.scaleFactor),
        y: Math.round(coord.y / mainImageData.scaleFactor)
      }))

      // Log coordinates based on mode
      console.log('Found coordinates:')
      if (isSinglePoint) {
        console.log(`Center (scaled): ${scaledCoords[0].x}, ${scaledCoords[0].y}`)
        console.log(`Center (original): ${originalCoords[0].x}, ${originalCoords[0].y}`)
      } else {
        console.log(`Top-left (scaled): ${scaledCoords[0].x}, ${scaledCoords[0].y}`)
        console.log(`Top-left (original): ${originalCoords[0].x}, ${originalCoords[0].y}`)
        console.log(`Bottom-right (scaled): ${scaledCoords[1].x}, ${scaledCoords[1].y}`)
        console.log(`Bottom-right (original): ${originalCoords[1].x}, ${originalCoords[1].y}`)
      }
      console.log(`Scale factor used: ${mainImageData?.scaleFactor}`)

      return { coords: originalCoords, isSinglePoint, aiResponse }
    } catch (error: any) {
      console.error('Error processing image:', error)
      throw new Error('Error processing image:' + error.message || '')
    }
  }

  async aiScreenXYProcessImage(imageBuffer: ArrayBuffer, promptText: string): Promise<ProcessImageResult> {
    const recordCloudCall = captureExecutionCloudCall('anthropic')
    try {
      const scaled = await scaleForVision(imageBuffer)
      const imageBase64 = Buffer.from(scaled.scaledBuffer).toString('base64')

      const prompt_part1 = promptText // `Find the 3 dots Chrome menu icon coordinates` ;
      const prompt_part2 = `. DO NOT take a screenshot - instead, analyze the provided image (${scaled.scaledWidth} x ${scaled.scaledHeight} pixels). Return ONLY the x,y coordinates in this format: x,y|||`
      const prompt = prompt_part1 + prompt_part2

      //const prompt = `Find the 3 dots Chrome menu icon coordinates  DO NOT take a screenshot - instead, analyze the provided image (${scaledWidth} x ${scaledHeight} pixels). Return ONLY the x,y coordinates in this format: x,y|||`

      console.log(`Prompt= ${prompt}`)

      // Call Computer Use API
      recordCloudCall()
      const computerUseResponse = await this.anthropic.beta.messages.create({
        model: ANTHROPIC.COMPUTER_USE_MODEL,
        max_tokens: 1024,
        tools: [
          {
            type: ANTHROPIC.COMPUTER_USE_TOOL_VERSION,
            name: 'computer',
            display_width_px: scaled.scaledWidth,
            display_height_px: scaled.scaledHeight,
            display_number: 1
          }
        ],
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: prompt },
              {
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: 'image/png',
                  data: imageBase64
                }
              }
            ]
          }
        ],
        betas: [ANTHROPIC.COMPUTER_USE_BETA_FLAG]
      })

      // Parse both responses
      const computerUseText = computerUseResponse.content[0].type === 'text' ? computerUseResponse.content[0].text : '' // computerUseResponse.content[0].text

      console.log('Computer Use API response:', computerUseText)

      const computerUseCoords = parseCoordinates(computerUseText)

      // let macScaleFactor =  await getNativeXYAPI().getScalingFactor()

      console.log('scaleFactor', scaled.scaleFactor)
      // console.log('macScaleFactor', macScaleFactor)

      // Scale coordinates back to original size
      const originalComputerUseCoords = computerUseCoords.coords.map((coord) => ({
        x: Math.round(coord.x / scaled.scaleFactor / window.devicePixelRatio),
        y: Math.round(coord.y / scaled.scaleFactor / window.devicePixelRatio)
      }))

      // Log coordinates
      console.log('Computer Use API coordinates:')
      if (computerUseCoords.coords.length > 0) {
        if (scaled.scaleFactor !== 1) {
          console.log(`Scaled position: ${computerUseCoords.coords[0].x}, ${computerUseCoords.coords[0].y}`)
          console.log(`Original position: ${originalComputerUseCoords[0].x}, ${originalComputerUseCoords[0].y}`)
        } else {
          console.log(`Position: ${computerUseCoords.coords[0].x}, ${computerUseCoords.coords[0].y}`)
        }
      }

      return {
        coords: originalComputerUseCoords,
        aiResponse: computerUseText
      }
    } catch (error: any) {
      console.error('Error finding coordinates:', error)
      if (error.response) {
        console.error('API Response:', error.response)
        throw new Error(`API Response: ${error.response}`)
      }
      throw error
    }
  }
}

export default AnthropicService
