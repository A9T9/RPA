import { getStorageManager, StorageTarget } from '@/services/storage'
import { StandardStorage } from '@/services/storage/std/standard_storage'
import { flatternTree } from '@/common/ts_utils'
import type { MacroAgentToolResult } from './tools'
import { VIRTUAL_FILE_AREAS, ROOT_PATH_PATTERN, VirtualFileArea, VirtualFileExtra, resolveVirtualPath, resolveVirtualFilePath, displayVirtualPath, formatCommandIndices } from './macro_agent_file_areas'
import type { VirtualTextCodec } from './macro_agent_file_codecs'
import { readFileDescription, writeFileDescription } from '@/services/kv_data/file_description_data'

// The JSON types a file tool argument takes, keyed by their typeof name
interface FileToolArgTypes {
  string: string
  number: number
  boolean: boolean
}

// The area and storage ids a file tool call changes: the file it read from,
// and the file it left, which differ only for a rename
export interface VirtualFileChange {
  storageTarget: StorageTarget
  fromId: string
  toId: string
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
 * Reads a required tool call argument holding a list of 0-based indices.
 */
function requireIndexList (args: Record<string, unknown>, key: string): number[] {
  const value = args[key]
  if (!Array.isArray(value) || value.some(item => typeof item !== 'number' || !Number.isInteger(item) || item < 0)) {
    throw new Error(`argument ${key} is ${JSON.stringify(value)}: expected a list of whole numbers of 0 or more`)
  }
  return value as number[]
}

/**
 * Returns the area's text codec, refusing an image area.
 */
function requireTextCodec (row: VirtualFileArea, shownPath: string): VirtualTextCodec {
  if (row.textCodec === undefined) {
    throw new Error(`${shownPath} is an image: write_file and Edit change text files only (save_element_image saves images)`)
  }
  return row.textCodec
}

/**
 * Returns the area's per-file extra record, refusing an area keeping none.
 */
function requireFileExtra (row: VirtualFileArea, shownPath: string): VirtualFileExtra {
  if (row.extra === undefined) {
    throw new Error(`${shownPath} keeps no breakpoints: only macros take breakpoints, while a description works in every area`)
  }
  return row.extra
}

/**
 * Refuses a new path selecting another stored format than the old one, e.g.
 * a JS script macro renamed without its .js suffix.
 */
function requireKeptFormat (row: VirtualFileArea, relativePath: string, newRelativePath: string, shownNewPath: string): void {
  if (row.textCodec === undefined) {
    // An area without a text codec holds images, whose storage takes the png extension alone
    return
  }
  const oldFormat = row.textCodec.formatOf(relativePath)
  const newFormat = row.textCodec.formatOf(newRelativePath)
  if (newFormat !== oldFormat) {
    throw new Error(`renaming to ${shownNewPath} turns a ${oldFormat} into a ${newFormat}: keep the format the old name selects, or write_file a new file`)
  }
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
 * Renders a storage modification time, which both storage strategies report
 * as time 0 when the file system recorded none.
 */
function formatModifiedTime (lastModified: Date): string {
  return lastModified.getTime() === 0 ? 'not recorded' : lastModified.toISOString()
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
 * Creates the folder holding a file path when the path names one.
 */
async function ensureParentFolder (storage: StandardStorage, relativePath: string): Promise<void> {
  const parentDir = storage.getPathLib().dirname(relativePath)
  await (parentDir === '/' ? Promise.resolve() : storage.ensureDirectory(parentDir))
}

/**
 * Refuses a file path naming no stored file.
 */
async function requireExistingFile (storage: StandardStorage, relativePath: string, shownPath: string): Promise<void> {
  if (!(await storage.fileExists(relativePath))) {
    throw new Error(`${shownPath} does not exist: list_files shows the area's files`)
  }
}

/**
 * Writes text into an area's storage through its codec, creating the parent
 * folder when the path names one.
 */
async function storeVirtualText (storage: StandardStorage, codec: VirtualTextCodec, relativePath: string, text: string): Promise<void> {
  await ensureParentFolder(storage, relativePath)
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
  const { row, relativePath } = resolveVirtualFilePath(requireArg(args, 'file_path', 'string'))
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
  const { row, relativePath } = resolveVirtualFilePath(requireArg(args, 'file_path', 'string'))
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
  const virtualPath = requireArg(args, 'file_path', 'string')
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
 * Renames a file, or moves it to another folder of its area, refusing a
 * missing file, an occupied new path, and a new path selecting another
 * stored format.
 */
export async function renameVirtualFile (args: Record<string, unknown>): Promise<MacroAgentToolResult> {
  const source = resolveVirtualFilePath(requireArg(args, 'file_path', 'string'))
  const destination = resolveVirtualFilePath(requireArg(args, 'new_path', 'string'))
  const shownSource = displayVirtualPath(source.row, source.relativePath)
  const shownDestination = displayVirtualPath(destination.row, destination.relativePath)
  if (destination.row !== source.row) {
    throw new Error(`${shownDestination} lies outside /${source.row.area}: rename_file keeps a file in its area`)
  }
  if (destination.relativePath === source.relativePath) {
    throw new Error(`new_path ${shownDestination} names ${shownSource} itself: the rename changes nothing`)
  }
  requireKeptFormat(source.row, source.relativePath, destination.relativePath, shownDestination)

  const storage = getStorageManager().getStorageForTarget(source.row.target)
  await requireExistingFile(storage, source.relativePath, shownSource)
  if (await storage.fileExists(destination.relativePath)) {
    throw new Error(`${shownDestination} already exists: pick a free new_path`)
  }

  await ensureParentFolder(storage, destination.relativePath)
  await storage.rename(source.relativePath, destination.relativePath)
  moveFileExtra(source.row, storage, source.relativePath, destination.relativePath)
  return { text: `Renamed ${shownSource} to ${shownDestination}` }
}

/**
 * Moves a renamed file's extra record to the file's new path, in an area
 * keeping one.
 */
function moveFileExtra (row: VirtualFileArea, storage: StandardStorage, relativePath: string, newRelativePath: string): void {
  // An area keeping no record beside its files has nothing to move
  if (row.extra === undefined) {
    return
  }
  row.extra.move(storage, relativePath, newRelativePath)
}

/**
 * Applies a set_file_meta breakpoint list, when the call passes one, and
 * returns the result line it adds.
 */
async function storeFileBreakpoints (row: VirtualFileArea, storage: StandardStorage, relativePath: string, shownPath: string, breakpoints: number[] | undefined): Promise<string[]> {
  if (breakpoints === undefined) {
    return []
  }
  const stored = await requireFileExtra(row, shownPath).setBreakpoints(storage, relativePath, breakpoints)
  return [`Set the breakpoints of ${shownPath}: ${formatCommandIndices(stored)}`]
}

/**
 * Applies a set_file_meta description, when the call passes one, and returns
 * the result line it adds; an empty description removes the stored one.
 */
async function storeFileDescription (row: VirtualFileArea, storage: StandardStorage, relativePath: string, shownPath: string, description: string | undefined): Promise<string[]> {
  if (description === undefined) {
    return []
  }
  await writeFileDescription(row.target, storage.filePath(relativePath), description)
  return [description === '' ? `Removed the description of ${shownPath}` : `Set the description of ${shownPath}`]
}

/**
 * Shows a file's stored format, size, last modified time, description, and
 * the extra record its area keeps beside it.
 */
export async function statVirtualFile (args: Record<string, unknown>): Promise<MacroAgentToolResult> {
  const { row, relativePath } = resolveVirtualFilePath(requireArg(args, 'file_path', 'string'))
  const storage = getStorageManager().getStorageForTarget(row.target)
  const shownPath = displayVirtualPath(row, relativePath)
  await requireExistingFile(storage, relativePath, shownPath)

  const entry = await storage.stat(relativePath)
  const description = await readFileDescription(row.target, storage.filePath(relativePath))
  const lines = [
    shownPath,
    // An area without a text codec holds png images
    `format: ${row.textCodec === undefined ? 'png image' : row.textCodec.formatOf(relativePath)}`,
    `size: ${entry.size} bytes`,
    `modified: ${formatModifiedTime(entry.lastModified)}`,
    `description: ${description === undefined ? 'none' : description}`,
    ...(row.extra === undefined ? [] : row.extra.describe(storage.filePath(relativePath)))
  ]
  return { text: lines.join('\n') }
}

/**
 * Sets any file's description, a macro's breakpoints (the 0-based command
 * indices where playback pauses), or both. The breakpoints apply first, so a
 * refused breakpoint list leaves the description unchanged.
 */
export async function setVirtualFileMeta (args: Record<string, unknown>): Promise<MacroAgentToolResult> {
  const { row, relativePath } = resolveVirtualFilePath(requireArg(args, 'file_path', 'string'))
  const shownPath = displayVirtualPath(row, relativePath)
  const description = optionalArg(args, 'description', 'string')
  const breakpoints = args.breakpoints === undefined ? undefined : requireIndexList(args, 'breakpoints')
  if (description === undefined && breakpoints === undefined) {
    throw new Error(`set_file_meta for ${shownPath} names no field: pass description, breakpoints, or both`)
  }
  const storage = getStorageManager().getStorageForTarget(row.target)
  await requireExistingFile(storage, relativePath, shownPath)

  const lines = [
    ...await storeFileBreakpoints(row, storage, relativePath, shownPath, breakpoints),
    ...await storeFileDescription(row, storage, relativePath, shownPath, description)
  ]
  return { text: lines.join('\n') }
}

/**
 * Names the area and storage ids a file tool call changes: the file the file_path
 * argument names, and the file new_path names when the call renames it. The
 * macro ids are the ids the editor records for the macro it holds.
 */
export function virtualFileChange (args: Record<string, unknown>): VirtualFileChange {
  const source = resolveVirtualFilePath(requireArg(args, 'file_path', 'string'))
  const newPath = optionalArg(args, 'new_path', 'string')
  const destination = newPath === undefined ? source : resolveVirtualFilePath(newPath)
  const storage = getStorageManager().getStorageForTarget(source.row.target)
  return {
    storageTarget: source.row.target,
    fromId: storage.filePath(source.relativePath),
    toId: storage.filePath(destination.relativePath)
  }
}
