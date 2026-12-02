import { posix, win32 } from '../../../../node_modules/path'
import { isWindows } from '../../ts_utils'

const path = isWindows() ? win32 : posix

export default path

export { win32, posix }
