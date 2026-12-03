import { getStorageManager, StorageTarget } from '@/services/storage'
import { StandardStorage } from '@/services/storage/std/standard_storage'
import { fromJSONString, toJSONString, fromJsFileText, toJsFileText } from '@/common/convert_utils'
import { macroDisplayPath } from '@/common/macro_path'
import { flatternTree } from '@/common/ts_utils'
import type { MacroAgentToolResult } from './tools'

// Converts one area's stored content to the text the agent reads and edits,
// and that text back to the content the area's storage writes
interface VirtualTextCodec {
  decode: (content: any) => string
  encode: (storage: StandardStorage, relativePath: string, text: string) => unknown
}

// One top-level folder of the agent's virtual file tree. An area without a
// text codec holds images, which the agent reads as pictures and never writes.
interface VirtualFileArea {
  area: string
  target: StorageTarget
  description: string
  textCodec?: VirtualTextCodec
}

interface VirtualFilePath {
  row: VirtualFileArea
  relativePath: string
}

// The JSON types a file tool argument takes, keyed by their typeof name
interface FileToolArgTypes {
  string: string
  number: number
  boolean: boolean
}

// A script macro reads as its program file, any other macro as Ui.Vision
// JSON; both parse back through the converters the macro storage itself uses,
// and the name's .js suffix picks the format, as it does for the stored file
const MACRO_TEXT_CODEC: VirtualTextCodec = {
  decode: (macro) => typeof macro.data.script === 'string'
    ? toJsFileText({ ...macro, script: macro.data.script })
    : toJSONString({ ...macro, commands: macro.data.commands }),
  encode: (storage, relativePath, text) => {
    const name = storage.getPathLib().basename(relativePath)
    const macro = /\.js$/i.test(name) ? fromJsFileText(text, name) : fromJSONString(text, name)
    return { id: storage.filePath(relativePath), name, data: macro.data }
  }
}

// CSV and TXT files read as their raw text; both storage strategies write a
// Blob. The storage and path go unused: a text file's bytes are its content.
const PLAIN_TEXT_CODEC: VirtualTextCodec = {
  decode: (text) => text,
  encode: (_storage, _relativePath, text) => new Blob([text])
}

// The hard-drive folder names serve both storage strategies, so a path reads
// the same whichever strategy the user selected
const VIRTUAL_FILE_AREAS: VirtualFileArea[] = [
  {
    area: 'macros',
    target: StorageTarget.Macro,
    description: 'macros: a name ending in .js is a JS script macro (its program), any other a Ui.Vision JSON command table',
    textCodec: MACRO_TEXT_CODEC
  },
  {
    area: 'datasources',
    target: StorageTarget.CSV,
    description: '.csv and .txt files that macros read through uiv.csv.* and uiv.text.*',
    textCodec: PLAIN_TEXT_CODEC
  },
  {
    area: 'images',
    target: StorageTarget.Vision,
    description: '.png images the visual finders match (read only here; save_element_image writes them)'
  },
  {
    area: 'screenshots',
    target: StorageTarget.Screenshot,
    description: '.png screenshots macros saved (read only)'
  }
]

const VIRTUAL_PATH_PATTERN = /^[/\\]*([^/\\]+)(?:[/\\]+(.*))?$/s
const ROOT_PATH_PATTERN = /^[/\\]*$/
const PARENT_SEGMENT_PATTERN = /(^|[/\\])\.\.([/\\]|$)/
const DATA_URL_PATTERN = /^data:[^;,]*;base64,(.*)$/s

// The area folders as one list, e.g. "/macros, /datasources", for tool
// descriptions and error messages
export const VIRTUAL_FILE_AREA_LIST = VIRTUAL_FILE_AREAS.map(row => `/${row.area}`).join(', ')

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
 * Splits a virtual path, e.g. "/datasources/data/users.csv", into its area row
 * and the path inside that area's storage ("/" for the area itself).
 */
function resolveVirtualPath (virtualPath: string): VirtualFilePath {
  const match = VIRTUAL_PATH_PATTERN.exec(virtualPath)
  if (match === null) {
    throw new Error(`'${virtualPath}' names no area: start the path with one of ${VIRTUAL_FILE_AREA_LIST}`)
  }
  if (PARENT_SEGMENT_PATTERN.test(virtualPath)) {
    throw new Error(`'${virtualPath}' holds a '..' segment: a path stays inside its area`)
  }

  const row = VIRTUAL_FILE_AREAS.find(candidate => candidate.area === match[1])
  if (row === undefined) {
    throw new Error(`'${match[1]}' in '${virtualPath}' is no area: start the path with one of ${VIRTUAL_FILE_AREA_LIST}`)
  }

  // Normalize Windows separators and drop trailing slashes, so one file has
  // one relative path whichever separator the model typed
  const inside = match[2] === undefined ? '' : match[2].replace(/\\/g, '/').replace(/\/+$/, '')
  return { row, relativePath: '/' + inside }
}

/**
 * Resolves a virtual path that names a file, rejecting an area by itself.
 */
function resolveVirtualFilePath (virtualPath: string): VirtualFilePath {
  const resolved = resolveVirtualPath(virtualPath)
  if (resolved.relativePath === '/') {
    throw new Error(`'${virtualPath}' names the /${resolved.row.area} area, not a file inside it: list_files shows its files`)
  }
  return resolved
}

/**
 * Renders a storage path back as the virtual path the agent uses; non-macro
 * areas hold no .json files, so the macro display rule leaves their names intact.
 */
function displayVirtualPath (row: VirtualFileArea, relativePath: string): string {
  return `/${row.area}/${macroDisplayPath(relativePath)}`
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
