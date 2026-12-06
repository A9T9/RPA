import { StorageTarget } from '@/services/storage'
import { StandardStorage } from '@/services/storage/std/standard_storage'
import { getMacroExtraByMacroId } from '@/recomputed'
import { macroDisplayPath } from '@/common/macro_path'
import { store } from '@/redux'
import * as act from '@/actions'
import { MACRO_TEXT_CODEC, PLAIN_TEXT_CODEC, VirtualTextCodec } from './macro_agent_file_codecs'

// The record an area keeps beside each file's content, keyed by the file's
// storage id, e.g. a macro's breakpoints and its last run's results
export interface VirtualFileExtra {
  // Lists the file's record as "name: value" lines
  describe: (id: string) => string[]
  // Replaces the 0-based command indices where playback pauses, refusing an
  // index past the stored macro's commands, and returns the stored list
  setBreakpoints: (storage: StandardStorage, relativePath: string, indices: number[]) => Promise<number[]>
  // Moves the file's record from its old storage id to the id a rename gave it
  move: (storage: StandardStorage, relativePath: string, newRelativePath: string) => void
}

// One top-level folder of the agent's virtual file tree. An area without a
// text codec holds images, which the agent reads as pictures and never writes;
// an area without an extra record keeps nothing beside its files' storage stat.
export interface VirtualFileArea {
  area: string
  target: StorageTarget
  description: string
  textCodec?: VirtualTextCodec
  extra?: VirtualFileExtra
}

interface VirtualFilePath {
  row: VirtualFileArea
  relativePath: string
}

/**
 * Renders command indices as a comma list, or "none" for an absent or empty list.
 */
export function formatCommandIndices (indices: number[] | undefined): string {
  return indices === undefined || indices.length === 0 ? 'none' : indices.join(', ')
}

// A macro's record lives in the editor's macrosExtra state, which persists
// itself on each update, so reading and writing it there shows a change in the
// open editor at once. A play status the macro tree reset reads as null.
const MACRO_FILE_EXTRA: VirtualFileExtra = {
  describe: (id) => {
    const extra = getMacroExtraByMacroId(store.getState().editor.macrosExtra, id)
    return [
      `last run: ${extra.status === undefined || extra.status === null ? 'none recorded' : extra.status}`,
      `breakpoints: ${formatCommandIndices(extra.breakpointIndices)}`,
      `done commands: ${formatCommandIndices(extra.doneCommandIndices)}`,
      `failed commands: ${formatCommandIndices(extra.errorCommandIndices)}`,
      `warned commands: ${formatCommandIndices(extra.warningCommandIndices)}`
    ]
  },
  setBreakpoints: async (storage, relativePath, indices) => {
    const macro = await storage.read(relativePath, 'Text') as unknown as { data: { commands: unknown[] } }
    const commandCount = macro.data.commands.length
    const outside = indices.filter(index => index >= commandCount)
    if (outside.length > 0) {
      throw new Error(`breakpoints ${outside.join(', ')} lie past the macro's ${commandCount} commands: use 0-based indices into its Commands array`)
    }

    // Store each index once in ascending order, so the stored list reads the
    // same whatever order or repeats the agent sent
    const stored = Array.from(new Set(indices)).sort((a, b) => a - b)
    await store.dispatch(act.updateMacroExtra(storage.filePath(relativePath), { breakpointIndices: stored }))
    return stored
  },
  move: (storage, relativePath, newRelativePath) => {
    store.dispatch(act.moveMacroExtra(storage.filePath(relativePath), storage.filePath(newRelativePath)))
  }
}

// The hard-drive folder names serve both storage strategies, so a path reads
// the same whichever strategy the user selected
export const VIRTUAL_FILE_AREAS: VirtualFileArea[] = [
  {
    area: 'macros',
    target: StorageTarget.Macro,
    description: 'macros: a name ending in .js is a JS script macro (its program), any other a Ui.Vision JSON command table',
    textCodec: MACRO_TEXT_CODEC,
    extra: MACRO_FILE_EXTRA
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
export const ROOT_PATH_PATTERN = /^[/\\]*$/
const PARENT_SEGMENT_PATTERN = /(^|[/\\])\.\.([/\\]|$)/

// The area folders as one list, e.g. "/macros, /datasources", for tool
// descriptions and error messages
export const VIRTUAL_FILE_AREA_LIST = VIRTUAL_FILE_AREAS.map(row => `/${row.area}`).join(', ')

/**
 * Splits a virtual path, e.g. "/datasources/data/users.csv", into its area row
 * and the path inside that area's storage ("/" for the area itself).
 */
export function resolveVirtualPath (virtualPath: string): VirtualFilePath {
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
export function resolveVirtualFilePath (virtualPath: string): VirtualFilePath {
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
export function displayVirtualPath (row: VirtualFileArea, relativePath: string): string {
  return `/${row.area}/${macroDisplayPath(relativePath)}`
}
