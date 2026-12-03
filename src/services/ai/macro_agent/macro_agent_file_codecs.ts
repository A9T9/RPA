import { StandardStorage } from '@/services/storage/std/standard_storage'
import { fromJSONString, toJSONString, fromJsFileText, toJsFileText } from '@/common/convert_utils'

// Converts one area's stored content to the text the agent reads and edits,
// and that text back to the content the area's storage writes
export interface VirtualTextCodec {
  decode: (content: any) => string
  encode: (storage: StandardStorage, relativePath: string, text: string) => unknown
}

// A script macro reads as its program file, any other macro as Ui.Vision
// JSON; both parse back through the converters the macro storage itself uses,
// and the name's .js suffix picks the format, as it does for the stored file
export const MACRO_TEXT_CODEC: VirtualTextCodec = {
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
export const PLAIN_TEXT_CODEC: VirtualTextCodec = {
  decode: (text) => text,
  encode: (_storage, _relativePath, text) => new Blob([text])
}
