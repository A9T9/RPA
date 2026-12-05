import { StandardStorage } from '@/services/storage/std/standard_storage'
import { fromJSONString, toJSONString, fromJsFileText, toJsFileText } from '@/common/convert_utils'

// Converts one area's stored content to the text the agent reads and edits,
// and that text back to the content the area's storage writes
export interface VirtualTextCodec {
  decode: (content: any) => string
  encode: (storage: StandardStorage, relativePath: string, text: string) => unknown
  // Names the stored format a file path selects, e.g. "JS script macro"; a
  // rename keeps a file readable only while its new path selects the same one
  formatOf: (relativePath: string) => string
}

const SCRIPT_MACRO_NAME_PATTERN = /\.js$/i

// A script macro reads as its program file, any other macro as Ui.Vision
// JSON; both parse back through the converters the macro storage itself uses,
// and the name's .js suffix picks the format, as it does for the stored file
export const MACRO_TEXT_CODEC: VirtualTextCodec = {
  decode: (macro) => typeof macro.data.script === 'string'
    ? toJsFileText({ ...macro, script: macro.data.script })
    : toJSONString({ ...macro, commands: macro.data.commands }),
  encode: (storage, relativePath, text) => {
    const name = storage.getPathLib().basename(relativePath)
    const macro = SCRIPT_MACRO_NAME_PATTERN.test(name) ? fromJsFileText(text, name) : fromJSONString(text, name)
    return { id: storage.filePath(relativePath), name, data: macro.data }
  },
  formatOf: (relativePath) => SCRIPT_MACRO_NAME_PATTERN.test(relativePath) ? 'JS script macro' : 'Ui.Vision JSON macro'
}

// CSV and TXT files read as their raw text; both storage strategies write a
// Blob. The storage and path go unused: a text file's bytes are its content.
export const PLAIN_TEXT_CODEC: VirtualTextCodec = {
  decode: (text) => text,
  encode: (_storage, _relativePath, text) => new Blob([text]),
  // Both .csv and .txt files hold raw text, so every path selects one format
  formatOf: (_relativePath) => 'text file'
}
