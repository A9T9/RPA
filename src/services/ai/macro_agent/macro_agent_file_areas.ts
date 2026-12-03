import { StorageTarget } from '@/services/storage'
import { macroDisplayPath } from '@/common/macro_path'
import { MACRO_TEXT_CODEC, PLAIN_TEXT_CODEC, VirtualTextCodec } from './macro_agent_file_codecs'

// One top-level folder of the agent's virtual file tree. An area without a
// text codec holds images, which the agent reads as pictures and never writes.
export interface VirtualFileArea {
  area: string
  target: StorageTarget
  description: string
  textCodec?: VirtualTextCodec
}

interface VirtualFilePath {
  row: VirtualFileArea
  relativePath: string
}

// The hard-drive folder names serve both storage strategies, so a path reads
// the same whichever strategy the user selected
export const VIRTUAL_FILE_AREAS: VirtualFileArea[] = [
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
