import { getStorageManager, StorageTarget } from '@/services/storage'
import { StandardStorage } from '@/services/storage/std/standard_storage'
import { flatternTree } from '@/common/ts_utils'
import type { MacroAgentToolResult } from './tools'
import { VIRTUAL_FILE_AREAS, ROOT_PATH_PATTERN, VirtualFileArea, resolveVirtualPath, resolveVirtualFilePath, displayVirtualPath } from './macro_agent_file_areas'
import type { VirtualTextCodec } from './macro_agent_file_codecs'

// The JSON types a file tool argument takes, keyed by their typeof name
interface FileToolArgTypes {
  string: string
  number: number
  boolean: boolean
}

const DATA_URL_PATTERN = /^data:[^;,]*;base64,(.*)$/s

/**
 * Reads an optional tool call argument, refusing a value of another JSON type.
 */
function optionalArg<K extends keyof FileToolArgTypes> (args: Record<string, unknown>, key: string, type: K): FileToolArgTypes[K] | undefined {
  const value = args[key]
  if (value !== undefined && typeof value !== type) {
    throw new Error(`argument ${key} is a ${typeof value}: expected a ${type}`)
  }
  return value as FileToolArgTypes[K] | undefined
}

/**
 * Reads a required tool call argument, refusing an absent value.
 */
function requireArg<K extends keyof FileToolArgTypes> (args: Record<string, unknown>, key: string, type: K): FileToolArgTypes[K] {
  const value = optionalArg(args, key, type)
  if (value === undefined) {
    throw new Error(`argument ${key} is missing: expected a ${type}`)
  }
  return value
}

/**
 * Returns the area's text codec, refusing an image area.
 */
function requireTextCodec (row: VirtualFileArea, shownPath: string): VirtualTextCodec {
  if (row.textCodec === undefined) {
    throw new Error(`${shownPath} is an image: write_file and edit_file change text files only (save_element_image saves images)`)
  }
  return row.textCodec
}

/**
 * Formats lines offset..offset+limit-1 of a text with right-aligned line
 * numbers and a tab, under a header naming the span and the line total.
 */
function numberTextLines (shownPath: string, text: string, offset: number | undefined, limit: number | undefined): string {
  if (offset !== undefined && (!Number.isInteger(offset) || offset < 1)) {
    throw new Error(`offset ${offset} for ${shownPath}: expected a line number of 1 or more`)
  }
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
    throw new Error(`limit ${limit} for ${shownPath}: expected a line count of 1 or more`)
  }

  const lines = text.split('\n')
  const first = offset === undefined ? 1 : offset
  if (first > lines.length) {
    throw new Error(`offset ${first} for ${shownPath}: the file holds ${lines.length} lines`)
  }

  const last = limit === undefined ? lines.length : Math.min(lines.length, first + limit - 1)
  const body = lines.slice(first - 1, last).map((line, index) => `${String(first + index).padStart(6)}\t${line}`)
  return [`${shownPath}: lines ${first}-${last} of ${lines.length}`, ...body].join('\n')
}

/**
 * Takes the base64 body out of an image data URL.
 */
function extractDataUrlBase64 (shownPath: string, dataUrl: unknown): string {
  const match = typeof dataUrl === 'string' ? DATA_URL_PATTERN.exec(dataUrl) : null
  if (match === null) {
    throw new Error(`${shownPath} did not read as a base64 image data URL`)
  }
  return match[1]
}

/**
 * Writes text into an area's storage through its codec, creating the parent
 * folder when the path names one.
 */
async function storeVirtualText (storage: StandardStorage, codec: VirtualTextCodec, relativePath: string, text: string): Promise<void> {
  const parentDir = storage.getPathLib().dirname(relativePath)
  await (parentDir === '/' ? Promise.resolve() : storage.ensureDirectory(parentDir))
  await storage.write(relativePath, codec.encode(storage, relativePath, text))
}

/**
 * Lists the areas when the path is absent or the root, else every folder and
 * file below the named area folder.
 */
export async function listVirtualFiles (args: Record<string, unknown>): Promise<MacroAgentToolResult> {
  const virtualPath = optionalArg(args, 'path', 'string')
  let text: string
  if (virtualPath === undefined || ROOT_PATH_PATTERN.test(virtualPath)) {
    text = VIRTUAL_FILE_AREAS.map(row => `/${row.area}/  ${row.description}`).join('\n')
  } else {
    const { row, relativePath } = resolveVirtualPath(virtualPath)
    const nodes = await getStorageManager().getStorageForTarget(row.target).listR(relativePath)
    const lines = nodes.flatMap(node => flatternTree(node)).map(entry => entry.isDirectory
      ? `${displayVirtualPath(row, entry.relativePath)}/`
      : `${displayVirtualPath(row, entry.relativePath)}  ${entry.size} bytes`)
    text = lines.length === 0
      ? `${displayVirtualPath(row, relativePath)} holds no files`
      : lines.join('\n')
  }
  return { text }
}

/**
 * Reads a text file as numbered lines, optionally a span of them, or an image
 * file as a picture.
 */
export async function readVirtualFile (args: Record<string, unknown>): Promise<MacroAgentToolResult> {
  const { row, relativePath } = resolveVirtualFilePath(requireArg(args, 'path', 'string'))
  const storage = getStorageManager().getStorageForTarget(row.target)
  const shownPath = displayVirtualPath(row, relativePath)

  let result: MacroAgentToolResult
  if (row.textCodec !== undefined) {
    const text = row.textCodec.decode(await storage.read(relativePath, 'Text'))
    result = { text: numberTextLines(shownPath, text, optionalArg(args, 'offset', 'number'), optionalArg(args, 'limit', 'number')) }
  } else {
    // An area without a text codec holds images
    result = { text: `${shownPath} (image)`, base64Image: extractDataUrlBase64(shownPath, await storage.read(relativePath, 'DataURL')) }
  }
  return result
}

/**
 * Creates or overwrites a text file with the given content.
 */
export async function writeVirtualFile (args: Record<string, unknown>): Promise<MacroAgentToolResult> {
  const content = requireArg(args, 'content', 'string')
  const { row, relativePath } = resolveVirtualFilePath(requireArg(args, 'path', 'string'))
  const shownPath = displayVirtualPath(row, relativePath)
  const codec = requireTextCodec(row, shownPath)

  await storeVirtualText(getStorageManager().getStorageForTarget(row.target), codec, relativePath, content)
  return { text: `Wrote ${shownPath} (${content.split('\n').length} lines)` }
}

/**
 * Replaces old_string with new_string in a text file: the one occurrence, or
 * every occurrence when replace_all is true.
 */
export async function editVirtualFile (args: Record<string, unknown>): Promise<MacroAgentToolResult> {
  const virtualPath = requireArg(args, 'path', 'string')
  const oldString = requireArg(args, 'old_string', 'string')
  const newString = requireArg(args, 'new_string', 'string')
  const replaceAll = optionalArg(args, 'replace_all', 'boolean') === true
  if (oldString === '') {
    throw new Error(`old_string for ${virtualPath} is empty: quote the text to replace`)
  }
  if (oldString === newString) {
    throw new Error(`old_string and new_string for ${virtualPath} are identical: the edit changes nothing`)
  }

  const { row, relativePath } = resolveVirtualFilePath(virtualPath)
  const shownPath = displayVirtualPath(row, relativePath)
  const codec = requireTextCodec(row, shownPath)
  const storage = getStorageManager().getStorageForTarget(row.target)

  const pieces = codec.decode(await storage.read(relativePath, 'Text')).split(oldString)
  const occurrences = pieces.length - 1
  if (occurrences === 0) {
    throw new Error(`old_string occurs 0 times in ${shownPath}: read_file shows its current text`)
  }
  if (occurrences > 1 && !replaceAll) {
    throw new Error(`old_string occurs ${occurrences} times in ${shownPath}: quote more surrounding text to make it unique, or set replace_all`)
  }

  const edited = replaceAll
    ? pieces.join(newString)
    : pieces[0] + newString + pieces.slice(1).join(oldString)
  await storeVirtualText(storage, codec, relativePath, edited)
  return { text: `Edited ${shownPath}: replaced ${occurrences} occurrence${occurrences === 1 ? '' : 's'}` }
}

/**
 * Names the storage id of the macro file the path argument names, the id the
 * editor records for the macro it holds; undefined outside the macros area.
 */
export function virtualMacroId (args: Record<string, unknown>): string | undefined {
  const { row, relativePath } = resolveVirtualFilePath(requireArg(args, 'path', 'string'))
  return row.target === StorageTarget.Macro
    ? getStorageManager().getStorageForTarget(row.target).filePath(relativePath)
    : undefined
}
