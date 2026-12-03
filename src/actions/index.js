/* global PREINSTALL_CSV_LIST PREINSTALL_VISION_LIST */

import { Modal, message } from 'antd'
import { type3, types as T } from './action_types'
import { pick, until, on, map, compose, uid, delay, loadCsv, loadImage, validateStandardName, ensureExtName } from '../common/utils'
import csIpc from '../common/ipc/ipc_cs'
import storage from '../common/storage'
import { getStorageManager, StorageTarget, StorageStrategyType } from '../services/storage'
import { normalizeCommand, normalizeTestCase } from '../models/test_case_model'
import { getPlayer } from '../common/player'
import { backup } from '../services/backup/backup'
import log from '../common/log'
import FileSaver from '../common/lib/file_saver'
import { fromJSONString } from '../common/convert_utils'
import config from '../config'
import { CLASSIC_PREINSTALL, JS_PREINSTALL, PREINSTALL_CLASSIC_ROOT_FOLDER, PREINSTALL_ROOT_FOLDER } from '../config/preinstall_macros'
import { WELCOME_SCRIPT, STAR_SCRIPT, CAT_SCRIPT } from '../config/preinstall_js_scripts'
import Ext from '../common/web_extension'
import { getMacroExtraKeyValueData } from '../services/kv_data/macro_extra_data'
import { editorSelectedCommand, getBreakpoints, getCommandIndicesByMacroId, getCurrentMacroId, getMacrosExtra, getMacroExtraByMacroId, getMacroFileNodeList, hasUnsavedMacro } from '../recomputed'
import { prompt } from '../components/prompt'
import { isValidCmd } from '../common/command'
import { isCVTypeForDesktop } from '../common/cv_utils'
import { getMacroCallStack } from '../services/player/call_stack/call_stack'
import { MacroStatus } from '../services/player/macro'
import getSaveTestCase from '../components/save_test_case'
import { posix as path } from '../common/lib/path'
import { uniqueStrings, flow, withFileExtension } from '../common/ts_utils'
import { renderLog } from '../common/macro_log'
import { getLogService } from '../services/log'
import { getMiscData, MiscKey } from '../services/kv_data/misc_data'
import { INCREMENT } from '../reducers'

let recordedCount = 0

// list action refreshing the panel list of each resource storage area;
// macro storage events reload the macro tree themselves
const LIST_ACTION_BY_STORAGE_TARGET = {
  [StorageTarget.CSV]: listCSV,
  [StorageTarget.Screenshot]: listScreenshots,
  [StorageTarget.Vision]: listVisions
}

// storage area behind each side panel Data sub-tab and dashboard bottom panel
// tab that lists files; both panels key their tabs alike
const STORAGE_TARGET_BY_RESOURCE_TAB = {
  Screenshots: StorageTarget.Screenshot,
  CSV: StorageTarget.CSV,
  Vision: StorageTarget.Vision
}

const saveEditing = ({ dispatch, getState }) => {
  const state  = getState()
  const { editing, isDraggingCommand } = state.editor

  if (isDraggingCommand) {
    return
  }

  storage.set('editing', editing)
}

const saveMacroExtra = (id) => ({ dispatch, getState }) => {
  const state   = getState()

  if (state.editor.isDraggingCommand) {
    return
  }

  const macroId = id || getCurrentMacroId(state)
  const updated = getMacroExtraByMacroId(state.editor.macrosExtra, macroId)

  return getMacroExtraKeyValueData().update(macroId, (data) => {
    return {
      ...data,
      ...updated
    }
  })
}

const saveWholeMacrosExtra = ({ dispatch, getState }) => {
  const state       = getState()
  const macrosExtra = getMacrosExtra(state)

  return getMacroExtraKeyValueData().set('', macrosExtra)
}

const saveConfig = (function () {
  let lastSize = {}

  return ({dispatch, getState}) => {
    let { config } = getState()
    config = config || {}

    const savedSize = config.size ? config.size[config.showSidebar ? 'with_sidebar' : 'standard'] : null
    const finalSize = savedSize || (
      config.showSidebar
        ? {
          width: 860,
          height: 775
        } : {
          width: 520,
          height: 775
        }
    )

    if (finalSize.width !== lastSize.width ||
      finalSize.height !== lastSize.height) {
      storage.get('config')
      .then(oldConfig => {
        if ((oldConfig && oldConfig.showSidebar) === config.showSidebar) return

        if (finalSize.width !== window.outerWidth || finalSize.height !== window.outerHeight) {
          csIpc.ask('PANEL_RESIZE_WINDOW', { size: finalSize })
        }
      })
    }

    storage.set('config', config)
    lastSize = finalSize
    // OPEN-ISSUES 38: mirror the shareable subset into <home>/settings.json +
    // keys.json when the Desktop Automation module answers (debounced,
    // content-checked; the sharedSettingsWrittenAt write-back stops here)
    // (lazy import: the service reaches the XModule layer, which must not be
    // pulled into the actions module at load time)
    import('@/services/shared_settings').then(m => m.scheduleSharedSettingsPush(config, ts => dispatch({ type: T.UPDATE_CONFIG, data: { sharedSettingsWrittenAt: ts } }))).catch(() => {})
  }
})()

const toLower = (str) => (str || '').toLowerCase()

export function findSameNameMacro (name, macros) {
  return macros.find(tc => toLower(tc.name) === toLower(name))
}

export function findSamePathMacro (path, macroNodes) {
  const converPath = (str) => toLower(str).replace(/.json$/, '')
  return macroNodes.find(node => converPath(node.relativePath) === converPath(path))
}

export function findMacrosInFolder (folderPath, macroNodes) {
  const lowerFolderPath = toLower(folderPath)

  return macroNodes.filter(macroNode => {
    const lowerMacroFullPath = toLower(macroNode.fullPath)

    if (lowerMacroFullPath.indexOf(lowerFolderPath) !== 0) {
      return false
    }

    const parts = lowerMacroFullPath.substr(lowerFolderPath.length).split(/\/|\\/g)

    if (parts.length !== 2 || parts[0] !== '') {
      return false
    }

    return true
  })
}

export function setRoute (data) {
  return {
    type: T.SET_ROUTE,
    data
  }
}

export function startRecording () {
  recordedCount = 0

  return {
    types: type3('START_RECORDING'),
    promise: () => {
      return csIpc.ask('PANEL_START_RECORDING', {}).then(() => {
        return csIpc.ask('PANEL_TRY_TO_RECORD_OPEN_COMMAND')
      })
    }
  }
}

export function stopRecording () {
  return {
    types: type3('STOP_RECORDING'),
    promise: () => {
      return csIpc.ask('PANEL_STOP_RECORDING', {})
    }
  }
}

export function startInspecting () {
  return {
    types: type3('START_INSPECTING'),
    promise: () => {
      return csIpc.ask('PANEL_START_INSPECTING', {})
    }
  }
}

export function stopInspecting () {
  return {
    types: type3('STOP_INSPECTING'),
    promise: () => {
      return csIpc.ask('PANEL_STOP_INSPECTING', {})
    }
  }
}

export function startPlaying () {
  return {
    type: T.START_PLAYING,
    data: null
  }
}

export function stopPlaying () {
  return {
    type: T.STOP_PLAYING,
    data: null
  }
}

export function doneInspecting () {
  return {
    type: T.DONE_INSPECTING,
    data: {}
  }
}

export function increaseRecordedCount () {
  recordedCount += 1
  // Note: show in badge the recorded count
  csIpc.ask('PANEL_UPDATE_BADGE', {
    type: 'record',
    text: '' + recordedCount
  })
}

export function appendCommand (cmdObj, fromRecord = false) {
  if (fromRecord) {
    increaseRecordedCount()
  }

  return {
    type: T.APPEND_COMMAND,
    data: { command: normalizeCommand(cmdObj) },
    post: [
      saveEditing,
      saveMacroExtra()
    ]
  }
}

export function duplicateCommand (index) {
  return {
    type: T.DUPLICATE_COMMAND,
    data: { index },
    post: [
      saveEditing,
      saveMacroExtra()
    ]
  }
}

export function insertCommand (cmdObj, index, fromRecord = false) {
  if (fromRecord) {
    increaseRecordedCount()
  }

  return {
    type: T.INSERT_COMMAND,
    data: {
      index,
      command: normalizeCommand(cmdObj)
    },
    post: [
      saveEditing,
      saveMacroExtra()
    ]
  }
}

export function updateCommand (cmdObj, index) {
  return {
    type: T.UPDATE_COMMAND,
    data: {
      command: normalizeCommand(cmdObj),
      index: index
    },
    post: saveEditing
  }
}

// JS script macros: replace the program text of the macro being edited
// (the script's counterpart of updateCommand — same unsaved tracking and
// editing persistence)
export function updateEditingScript (script) {
  return {
    type: T.UPDATE_SCRIPT,
    data: { script },
    post: saveEditing
  }
}

export function removeCommand (index) {
  return {
    type: T.REMOVE_COMMAND,
    data: { index },
    post: [
      saveEditing,
      saveMacroExtra()
    ]
  }
}

export function selectCommand (index, forceClick) {
  return {
    type: T.SELECT_COMMAND,
    data: { index, forceClick },
    post: saveEditing
  }
}

// Note: consider this action as patch for updating commands in redux state only
export function updateEditing (editing) {
  return {
    type: T.UPDATE_EDITING,
    data: { editing },
    post: []
  }
}

export function cutCommand (index) {
  return {
    type: T.CUT_COMMAND,
    data: { indices: [index] },
    post: [
      saveEditing,
      saveMacroExtra()
    ]
  }
}

export function copyCommand (index) {
  return {
    type: T.COPY_COMMAND,
    data: { indices: [index] }
  }
}

export function pasteCommand (index) {
  return {
    type: T.PASTE_COMMAND,
    data: { index },
    post: [
      saveEditing,
      saveMacroExtra()
    ]
  }
}

export function normalizeCommands () {
  return {
    type: T.NORMALIZE_COMMANDS,
    data: {},
    post: saveEditing
  }
}

export function updateSelectedCommand (obj) {
  return {
    type: T.UPDATE_SELECTED_COMMAND,
    data: obj,
    post: saveEditing
  }
}

export function toggleComment (commandIndex) {
  return (dispatch, getState) => {
    const state    = getState()
    const commands = state.editor.editing.commands
    const command  = commands[commandIndex]

    if (!command || !command.cmd || !command.cmd.length)  {
      return
    }

    // Note: for commented out command, its data looks like:
    // {
    //   cmd:     'comment',
    //   target:  'originalCmd // originalTarget
    //   value:   not touched
    // }
    if (command.cmd === 'comment') {
      const separator = ' // '
      const index     = command.target.indexOf(separator)
      if (index === -1) return

      const cmd = command.target.substr(0, index)
      if (!isValidCmd(cmd)) return

      const target = command.target.substr(index + separator.length)

      return dispatch(updateCommand({
        ...command,
        cmd,
        target
      }, commandIndex))
    } else {
      return dispatch(updateCommand({
        ...command,
        cmd:    'comment',
        target: `${command.cmd} // ${command.target || ''}`
      }, commandIndex))
    }
  }
}

export function toggleCommentOnSelectedCommand () {
  return (dispatch, getState) => {
    const state    = getState()
    const index    = state.editor.editing.meta.selectedIndex

    dispatch(toggleComment(index))
  }
}

export function setSourceError (error) {
  return {
    type: T.SET_SOURCE_ERROR,
    data: error
  }
}

export function setSourceCurrent (str) {
  return {
    type: T.SET_SOURCE_CURRENT,
    data: str
  }
}

export function saveSourceCodeToEditing (str) {
  return (dispatch, getState) => {
    const { editing, editingSource } = getState().editor
    if (editingSource.pure === editing.current) return

    // log('ACTION, saveSourceCodeToEditing', str)

    try {
      const obj = fromJSONString(str, 'untitled')

      dispatch(setEditing({
        ...obj.data,
        meta: editing.meta
      }))

      dispatch(setSourceError(null))
    } catch (e) {
      message.error('There are errors in the source')
      dispatch(setSourceError(e.message))
    }
  }
}

// In the form of redux-thunnk, it saves current editing test case to local storage
export function saveEditingAsExisted () {
  return (dispatch, getState) => {
    
    const state   = getState()
    const src     = state.editor.editing.meta.src
    const macroId = src.id
    // 'script': JS script macros carry their program here (V11 prototype)
    const data    = pick(['commands', 'script'], state.editor.editing)
    const macroStorage = getStorageManager().getMacroStorage()

    if (!macroId) {
      throw new Error(`Can't find macro with path '${macroId}'`)
    }

    // Make sure, only 'cmd', 'value', 'target' are saved in storage
    data.commands = data.commands.map(normalizeCommand)

    if (hasUnsavedMacro(state)) {
      // Reset test case status
      dispatch(
        updateMacroExtra(macroId, { status: null })
      )
    }

    return macroStorage.read(macroId, 'Text')
    .then(macro => {
      const updatedMacro = { ...macro, data }

      dispatch({
        type: 'setCurrentMacro',
        data: updatedMacro
      })

      return macroStorage.write(macroId, updatedMacro)
    })
    .then(() => {
      dispatch({
        type: T.SAVE_EDITING_AS_EXISTED,
        data: null,
        post: saveEditing
      })
    })
  }
}

// In the form of redux-thunnk, it saves the current editing test case as a new named test case
export function saveEditingAsNew (name, dir = '/') {
  return (dispatch, getState) => {
    const state = getState()
    // 'script': JS script macros carry their program here (V11 prototype)
    const data  = pick(['commands', 'script'], state.editor.editing)

    // script macros always get the .js name suffix — it marks the macro type
    // in the tree (JS badge); users typing a plain name in "Save as.." should
    // not lose it
    if (typeof data.script === 'string' && !/\.js$/i.test(name)) {
      name = `${name}.js`
    }

    const sameName = findSameNameMacro(name, state.editor.testCases)

    if (sameName) {
      return Promise.reject(new Error('The macro name already exists!'))
    }

    // optional target folder (e.g. '/AI' for macros created by the AI agent).
    const dirPath = dir === '/' ? '' : '/' + dir.replace(/^\/+|\/+$/g, '')
    // No explicit extension: the storage's filePath() picks the file format
    // from the name — *.js script macros become plain .js files in file mode,
    // everything else gets .json appended (both modes)
    const relativePath = dirPath + '/' + name
    const macroStorage = getStorageManager().getMacroStorage()
    const id = macroStorage.filePath(relativePath)
    const newMacro = { id, name, data }

    return (dirPath ? macroStorage.ensureDirectory(dirPath) : Promise.resolve())
    .then(() => macroStorage.write(relativePath, newMacro))
    .then(() => {
      dispatch({
        type: 'setCurrentMacro',
        data: newMacro
      })

      return dispatch({
        type: T.SAVE_EDITING_AS_NEW,
        data: {
          id,
          name
        },
        post: saveEditing
      })
    })
  }
}

export function setTestCases (testCases) {
  const tcs = testCases.slice()

  tcs.sort((a, b) => {
    const nameA = a.name.toLowerCase()
    const nameB = b.name.toLowerCase()

    if (nameA < nameB) return -1
    if (nameA === nameB)  return 0
    return 1
  })

  return {
    type: T.SET_TEST_CASES,
    data: tcs,
    post: ({dispatch, getState}) => {
      const state = getState()
      const macroNodes = getMacroFileNodeList(state)
      const shouldSelectDefault = macroNodes.length > 0 &&
                                  !state.editor.editing.meta.src &&
                                  state.editor.editing.commands.length === 0

      if (shouldSelectDefault) {
        dispatch(editTestCase(macroNodes[0].fullPath))
        return
      }

      // The macro open in the editor may just have been deleted (e.g. its
      // folder removed in the IDE window while the side panel shows it).
      // Reset to the default selection instead of keeping a ghost editor —
      // but only on a DOUBLE signal (missing from the fresh list AND the
      // storage read fails) so a transient read hiccup never wipes the editor.
      const src = state.editor.editing.meta.src
      if (src && src.id && !macroNodes.some(node =>
        node.fullPath && node.fullPath.toLowerCase() === String(src.id).toLowerCase()
      )) {
        getStorageManager().getMacroStorage().read(src.id, 'Text')
        .catch(() => dispatch(resetEditing()))
      }
    }
  }
}

export function resetEditing () {
  return (dispatch, getState) => {
    const state = getState()
    const { editing } = state.editor
    const macroNodes = getMacroFileNodeList(state)

    // Leave it if it's a new macro
    if (editing.meta && !editing.meta.src)  return
    if (macroNodes.length === 0) {
      dispatch(editNewTestCase())
    } else {
      dispatch(editTestCase(macroNodes[0].fullPath))
    }
  }
}

export function resetEditingIfNeeded () {
  return (dispatch, getState) => {
    const state = getState()
    const { editing } = state.editor
    const lastTcId = editing.meta.src && editing.meta.src.id

    if (!lastTcId)  return resetEditing()(dispatch, getState)
    // The last edited macro may be gone (deleted or renamed outside this
    // panel, e.g. its folder removed in the IDE window). Without the catch
    // the failed read leaves the restored editing snapshot on screen as a
    // ghost macro with a dead Play button.
    return Promise.resolve(dispatch(editTestCase(lastTcId)))
    .catch(() => resetEditing()(dispatch, getState))
  }
}

export function setEditing (editing) {
  return {
    type: T.SET_EDITING,
    data: editing
  }
}

export function editTestCase (id) {
  return (dispatch, getState) => {
    return getStorageManager().getMacroStorage().read(id, 'Text')
    .then(rawMacro => {
      const macro = normalizeTestCase(rawMacro)

      dispatch({
        type: 'setCurrentMacro',
        data: macro
      })

      dispatch({
        type: T.EDIT_TEST_CASE,
        data: {
          id,
          macro
        },
        post: saveEditing
      })

      // Save last edited macro id for each mode,
      // so that we can recover to it after switching mode
      const mode = getStorageManager().getCurrentStrategyType()
      const key = (() => {
        switch (mode) {
          case StorageStrategyType.Browser:
            return MiscKey.BrowserModeLastMacroId

          case StorageStrategyType.XFile:
            return MiscKey.XFileModeLastMacroId

          default:
            throw new Error(`Invalid mode: ${mode}`)
        }
      })()

      getMiscData().set(key, id)

      return macro
    })
  }
}

export function editNewTestCase () {
  return {
    type: T.EDIT_NEW_TEST_CASE,
    data: null,
    post: saveEditing
  }
}

export function upsertTestCase (tc) {
  return (dispatch, getState) => {
    return getStorageManager()
    .getMacroStorage()
    .write(tc.name, {
      id: uid(),
      ...tc
    })
  }
}

export function addTestCases ({ macros, folder = '/', overwrite = false, storageStrategyType = null }) {
  return (dispatch, getState) => {
    const storage = getStorageManager()
                    .getStorageForTarget(
                      StorageTarget.Macro,
                      storageStrategyType || getStorageManager().getCurrentStrategyType()
                    )
    const state        = getState()
    const dirToCompare = folder === '/' ? '' : storage.relativePath(folder, true)
    const allMacros    = getMacroFileNodeList(state)
    const macroNodes   = allMacros.filter(node => {
      const rawDir = storage.getPathLib().dirname(node.fullPath)
      const dir    = storage.relativePath(rawDir, true)

      return dirToCompare === dir
    })
    const failTcs    = []
    const validTcs   = []

    macros.forEach(macro => {
      const isValid = overwrite || !macroNodes.find(node => node.name === macro.name)

      if (isValid) {
        validTcs.push(macro)
      } else {
        failTcs.push(macro)
      }
    })

    const passCount = validTcs.length
    const failCount = macros.length - passCount

    if (passCount === 0) {
      return Promise.resolve({ passCount, failCount, failTcs })
    }

    const macrosToWrite = validTcs.map(tc => ({
      // no explicit extension — storage.filePath() derives the file format
      // from the name (*.js script macros save as plain .js in file mode)
      filePath: path.join(folder, tc.name),
      content: {
        ...tc,
        id: uid(),
        udpateTime: new Date() * 1
      }
    }))

    return storage.ensureDirectory(folder)
    .then(() => storage.bulkWrite(macrosToWrite))
    .then(() => ({ passCount, failCount, failTcs }))
  }
}

export function removeTestCase (macroId) {
  return (dispatch, getState) => {
    const state = getState()
    const curId = state.editor.editing.meta.src && state.editor.editing.meta.src.id

    // Id formats drift for the SAME file (tree fullPath vs stored macro id:
    // case, back/forward slashes, .json suffix) — compare normalized, like
    // findMacroNodeWithCaseInsensitiveField does. A strict === misses the
    // match, isCurrent stays false, and deleting the open macro in the Files
    // tab leaves a ghost editor on the Macro tab.
    const norm = (p) => String(p).toLowerCase().replace(/\\/g, '/').replace(/\.json$/i, '')
    const isCurrent = !!curId && norm(curId) === norm(macroId)

    // Reset test case status
    dispatch(
      updateMacroExtra(macroId, { status: null })
    )

    return getStorageManager()
    .getMacroStorage()
    .remove(macroId)
    .then(() => {
      dispatch(dropMacroExtra(macroId))
      dispatch({
        type: T.REMOVE_TEST_CASE,
        data: {
          isCurrent
        },
        post: saveEditing
      })
    })
    .catch(e => log.error(e.stack))
  }
}

export function removeCurrentTestCase () {
  return (dispatch, getState) => {
    const state = getState()
    const id    = state.editor.editing.meta.src.id

    return removeTestCase(id)(dispatch, getState)
  }
}

export function setPlayerState (obj) {
  return {
    type: T.SET_PLAYER_STATE,
    data: obj
  }
}

export function setTimeoutStatus (args) {
  return (dispatch) => {
    dispatch(setPlayerState({
      timeoutStatus: args
    }))

    // Note: show in badge the timeout left
    csIpc.ask('PANEL_UPDATE_BADGE', {
      type: 'play',
      text: (args.total - args.past) / 1000 + 's'
    })
  }
}

/**
 * Adds a command index to one command-index list of the macro open in the editor,
 * keeping the stored list when it already holds the index.
 *
 * @param {import('../recomputed').CommandIndexField} field  per-macro extra field holding the list
 * @param {number} index  command index to add
 */
export function addPlayerCommandIndex (field, index) {
  return (dispatch, getState) => {
    const state   = getState()
    const macroId = getCurrentMacroId(state)
    const indices = getCommandIndicesByMacroId(getMacrosExtra(state), macroId, field)
    dispatch(
      updateMacroExtra(macroId, {
        [field]: indices.indexOf(index) === -1 ? [...indices, index] : indices
      })
    )
  }
}

// test function
export const increment = () => ({ type: INCREMENT, data: 'anything' });

export function addLog (type, text, options = {}) {
  return (dispatch, getState) => {
    const state = getState()
    // The call stack singleton only exists where a player was initialized
    // (the side panel). Logs also fire from the SETTINGS page (e.g. the OCR
    // overlay button's engine notice) — an uninitialized stack must mean
    // "no stack", not a throw that kills the caller's whole flow.
    const callStack = options.noStack ? [] : (() => {
      try { return getMacroCallStack().toArray() } catch (e) { return [] }
    })()
    const logItem = {
      type,
      text,
      options,
      id: uid(),
      createTime: new Date(),
      stack: callStack.map((item, i) => ({
        macroId:      item.resource.id,
        macroName:    item.resource.name,
        commandIndex: i === callStack.length - 1 ? state.player.nextCommandIndex : item.runningStatus.nextIndex,
        isSubroutine: i !== 0
      }))
    }

    if (state.config.logFilter !== 'None') {
      // Also write file to hard drive when it's in xfile mode
      setTimeout(() => {
        if(logItem.type == "report"){
          let report = document.querySelector('.report').textContent;
          logItem.text = report;
        }
        csIpc.ask('PANEL_LOG', { log: renderLog(logItem, true) })
      }, 0)
    }

    return dispatch({
      type: T.ADD_LOGS,
      data: [logItem]
    })
  }
}

export function clearLogs () {
  return {
    type: T.CLEAR_LOGS,
    data: null
  }
}

export function addScreenshot (screenshot) {
  return {
    type: T.ADD_SCREENSHOT,
    data: {
      ...screenshot,
      createTime: new Date()
    }
  }
}

export function clearScreenshots () {
  return {
    type: T.CLEAR_SCREENSHOTS,
    data: null,
    post: ({ dispatch }) => {
      // a rejected clear() used to vanish here — the list emptied, the files
      // stayed, and nothing anywhere said why. Surface the failure and always
      // re-list from storage, so the tab shows what is REALLY stored.
      return getStorageManager().getScreenshotStorage().clear()
      .catch(e => {
        dispatch(addLog('error', `Clear screenshots failed: ${e.message}`))
      })
      .then(() => dispatch(listScreenshots()))
    }
  }
}

export function addVision (vision) {
  return {
    type: T.ADD_VISION,
    data: {
      ...vision,
      createTime: new Date()
    }
  }
}

export function clearVisions () {
  return {
    type: T.CLEAR_VISIONS,
    data: null,
    post: ({ dispatch }) => {
      // same contract as clearScreenshots: failures surfaced, list re-synced
      return getStorageManager()
      .getVisionStorage()
      .clear()
      .catch(e => {
        dispatch(addLog('error', `Clear visual images failed: ${e.message}`))
      })
      .then(() => dispatch(listVisions()))
    }
  }
}

export function updateConfig (data) {
  return {
    type: T.UPDATE_CONFIG,
    data: data,
    post: saveConfig
  }
}

// Apply config that was just READ FROM STORAGE (storage.onChanged sync).
// Deliberately has no post: saveConfig — writing back what we read would
// clobber keys other pages changed (each page writes its FULL config object),
// and the resulting write ping-pong is why settings sometimes stayed stale
// until the side panel was reopened.
export function updateConfigFromStorage (data) {
  return {
    type: T.UPDATE_CONFIG,
    data: data
  }
}

export function setMacrosExtra (data, options = {}) {
  const opts = {
    shouldPersist: false,
    ...options
  }

  return {
    type: T.SET_MACROS_EXTRA,
    data: data || {},
    post: opts.shouldPersist ? saveWholeMacrosExtra : () => {}
  }
}

/**
 * Mirrors the persisted file descriptions into the store, for the file lists
 * and the macro tree.
 *
 * @param {Record<string, Record<string, string>>} descriptions  each storage target's descriptions by file id
 */
export function setFileDescriptions (descriptions) {
  return {
    type: T.SET_FILE_DESCRIPTIONS,
    data: descriptions
  }
}

export function updateMacroExtra (id, extra) {
  // TODO: the key for extra info should be different,
  // something like storage mode + storage path + file name
  return {
    type: T.UPDATE_ONE_MACRO_EXTRA,
    data: { id, extra },
    post: saveMacroExtra(id)
  }
}

/**
 * Tells whether a macro extra record id names a macro storage entry or lies
 * inside the folder that entry names.
 * @param {string} pathSep separator the macro storage path library uses
 * @param {string} rootId full path of the storage entry
 * @param {string} id macro extra record id to test
 * @returns {boolean} true when id equals rootId or starts with rootId and pathSep
 */
function isMacroExtraIdAtOrUnder (pathSep, rootId, id) {
  return id === rootId || id.indexOf(rootId + pathSep) === 0
}

/**
 * Moves the extra record kept at a macro storage entry's old id, and every
 * record under it when the entry is a folder, to the entry's new id, then
 * persists the whole record map. Moved records replace any record already
 * kept at a new id.
 * @param {string} oldId full path the entry had before its storage move
 * @param {string} newId full path the storage move gave the entry
 */
export function moveMacroExtra (oldId, newId) {
  return (dispatch, getState) => {
    const pathSep          = getStorageManager().getMacroStorage().getPathLib().sep
    const macrosExtra      = getMacrosExtra(getState())
    const keptMacrosExtra  = {}
    const movedMacrosExtra = {}

    Object.keys(macrosExtra).forEach((id) => {
      if (isMacroExtraIdAtOrUnder(pathSep, oldId, id)) {
        movedMacrosExtra[newId + id.slice(oldId.length)] = macrosExtra[id]
      } else {
        keptMacrosExtra[id] = macrosExtra[id]
      }
    })

    dispatch(setMacrosExtra({ ...keptMacrosExtra, ...movedMacrosExtra }, { shouldPersist: true }))
  }
}

/**
 * Drops the extra record kept at a removed macro storage entry's id, and every
 * record under it when the entry was a folder, then persists the whole record
 * map, so a file later written at that id starts without the old record.
 * @param {string} removedId full path the entry had before its storage removal
 */
export function dropMacroExtra (removedId) {
  return (dispatch, getState) => {
    const pathSep         = getStorageManager().getMacroStorage().getPathLib().sep
    const macrosExtra     = getMacrosExtra(getState())
    const keptMacrosExtra = {}

    Object.keys(macrosExtra)
    .filter((id) => !isMacroExtraIdAtOrUnder(pathSep, removedId, id))
    .forEach((id) => {
      keptMacrosExtra[id] = macrosExtra[id]
    })

    dispatch(setMacrosExtra(keptMacrosExtra, { shouldPersist: true }))
  }
}

export function updateProxy (proxy) {
  return {
    type: T.UPDATE_PROXY,
    data: proxy
  }
}

export function commonPlayerState (state, options, macroId, macroName) {
  const { config }  = state
  const cfg         = pick(['playHighlightElements', 'playScrollElementsIntoView'], config)
  const finalMacroName = (() => {
    if (macroName) {
      return macroName
    }

    if (!macroId) {
      return state.editor.editing.meta.src ? state.editor.editing.meta.src.name : 'Untitled'
    }

    const macro = getMacroFileNodeList(state).find(node => node.fullPath === macroId)

    if (!macro) {
      throw new Error(`can't find macro with id '${macroId}'`)
    }

    return macro.name
  })()
  const scope       = {
    '!MACRONAME':         finalMacroName,
    '!TIMEOUT_PAGELOAD':  parseFloat(config.timeoutPageLoad),
    '!TIMEOUT_WAIT':      parseFloat(config.timeoutElement),
    '!TIMEOUT_MACRO':     parseFloat(config.timeoutMacro),
    '!TIMEOUT_DOWNLOAD':  parseFloat(config.timeoutDownload),
    '!OCRLANGUAGE':       config.ocrLanguage,
    '!CVSCOPE':           config.cvScope,
    '!REPLAYSPEED': ({
      '0':    'FASTV1',
      '0':    'FAST',
      '0.3':  'MEDIUMV1',
      '0.3':  'MEDIUM',
      '2':    'SLOWV1',
      '2':    'SLOW'
    })[options.postDelay / 1000] || 'MEDIUM',
    ...(options.overrideScope || {})
  }

  const breakpoints = macroId ? getCommandIndicesByMacroId(state.editor.macrosExtra, macroId, 'breakpointIndices') : getBreakpoints(state)

  const opts = compose(
    on('resources'),
    map,
    on('extra')
  )((extra = {}) => ({
    ...extra,
    ...cfg,
    ...(options.commandExtra || {})
  }))(options)

  const playerState = {
    title: finalMacroName,
    ...opts,
    public: {
      ...(opts.public || {}),
      scope
    },
    breakpoints: [...breakpoints, ...(options.breakpoints || [])]
  }

  return playerState
}

export function playerPlay (options) {
  // Filter out empty commands
  const opts = {
    ...options,
    resources: (options.resources || []).filter(res => res.cmd && res.cmd.length > 0)
  }

  return (dispatch, getState) => {
    const savedMacro = opts.skipSave ? Promise.resolve(true) : getSaveTestCase().saveOrNot({
      getContent: (data) => 'You must save macro before replay',
      okText:           'Save',
      cancelText:       'Cancel',
      autoSaveExisting: true
    })
    return savedMacro.then(saved => {
      // `false` tells the caller WHY nothing ran — the script runner turns a
      // silent no-start into a 10s stall and a generic E902 otherwise
      if (!saved) return false

      const state       = getState()
      const playerState = commonPlayerState(state, opts, opts.macroId, opts.title)

      getMacroCallStack().clear()

      return getMacroCallStack().call({
        id:       opts.macroId,
        name:     playerState.title,
        commands: opts.resources
      }, {
        playerState,
        status:           MacroStatus.Running,
        nextIndex:        opts.startIndex,
        commandResults:   []
      }).then(() => true)
    })
  }
}

/**
 * Delete a CSV file from storage, refresh the CSV list, and report the deletion.
 * @param {{name: string}} csv - CSV list entry
 * @returns {Function} thunk starting the deletion; it returns nothing
 */
export function removeCSV (csv) {
  return (dispatch) => {
    const csvStorage  = getStorageManager().getCSVStorage()

    csvStorage.remove(csv.name)
    .then(() => dispatch(listCSV()))
    .then(() => {
      message.success(`successfully deleted`)
      dispatch(addLog('info', `${csv.name} deleted`))
    })
  }
}

/**
 * Open a CSV file in the CSV editor window.
 * @param {{name: string}} csv - CSV list entry
 * @returns {Function} thunk opening the window; it dispatches nothing
 */
export function viewCSV (csv) {
  return () => {
    window.open(`./csv_editor.html?csv=${csv.name}`, '', 'width=600,height=500,scrollbars=true')
  }
}

/**
 * Save a CSV file's stored text to the user's downloads under its name.
 * @param {{name: string, fullPath: string}} csv - CSV list entry
 * @returns {Function} thunk starting the download; it dispatches nothing
 */
export function downloadCSV (csv) {
  return () => {
    getStorageManager().getCSVStorage().read(csv.fullPath, 'Text')
    .then(text => {
      const blob = new Blob([text])
      FileSaver.saveAs(blob, csv.name)
    })
  }
}

/**
 * Save a stored screenshot to the user's downloads under its name.
 * @param {string} name - download file name
 * @param {string} fullPath - stored screenshot path
 * @returns {Function} thunk returning the read-and-save promise; it dispatches nothing
 */
export function downloadScreenshot (name, fullPath) {
  return () => {
    return getStorageManager().getScreenshotStorage().read(fullPath, 'ArrayBuffer')
    .then(buffer => {
      FileSaver.saveAs(new Blob([new Uint8Array(buffer)]), name)
    })
  }
}

export function listCSV () {
  return (dispatch, getState) => {
    const csvStorage = getStorageManager().getCSVStorage()

    csvStorage.list()
    .then(list => {
      return Promise.all(list.map(item => {
        return {
          id:         csvStorage.filePath(item.fullPath),
          name:       item.name,
          size:       item.size,
          fullPath:   item.fullPath,
          createTime: new Date(item.lastModified)
        }
      }))
    })
    .then(list => {
      dispatch({
        type: T.SET_CSV_LIST,
        data: list
      })
    })
    .catch(e => {
      log.error('listCSV error', e)
      return Promise.reject(e)
    })
  }
}

export function listScreenshots () {
  return (dispatch, getState) => {
    const man = getStorageManager().getScreenshotStorage()

    return man.list().then(list => {
      // log('listScreenshots', list)

      return list.map(item => ({
        id:         man.filePath(item.fullPath),
        name:       item.name,
        fullPath:   item.fullPath,
        createTime: new Date(item.lastModified)
      }))
    })
    .then(list => {
      dispatch({
        type: T.SET_SCREENSHOT_LIST,
        data: list
      })
    })
    .catch(e => {
      log.error('listScreenshots error', e)
      return Promise.reject(e)
    })
  }
}

export function listVisions () {
  return (dispatch, getState) => {
    const visionStorage = getStorageManager().getVisionStorage()

    return visionStorage.list().then(list => {
      // log('listVisions', list)

      return list.map(item => ({
        id:         visionStorage.filePath(item.fullPath),
        name:       item.name,
        fullPath:   item.fullPath,
        createTime: new Date(item.lastModified)
      }))
    })
    .then(list => {
      dispatch({
        type: T.SET_VISION_LIST,
        data: list
      })
    })
    .catch(e => {
      log.error('listVisions error', e)
      return Promise.reject(e)
    })
  }
}

/**
 * Builds the list action refreshing one resource storage area's panel list.
 *
 * @param {StorageTarget} target  storage area whose list refreshes
 * @returns the area's list thunk
 */
export function listStorageTargetFiles (target) {
  const listAction = LIST_ACTION_BY_STORAGE_TARGET[target]

  if (listAction === undefined) {
    throw new Error(`listStorageTargetFiles: storage target ${StorageTarget[target]} has no panel list; expected CSV, Screenshot, or Vision`)
  }

  return listAction()
}

/**
 * Refreshes the resource file list a side panel Data sub-tab or dashboard
 * bottom panel tab shows as it comes into view.
 *
 * @param {string} tabKey  key of the tab coming into view
 * @returns a thunk dispatching the tab's list refresh
 */
export function listResourceTabFiles (tabKey) {
  return (dispatch) => {
    const storageTarget = STORAGE_TARGET_BY_RESOURCE_TAB[tabKey]

    // tabs listing no storage files, eg Logs and Variables, refresh nothing
    if (storageTarget === undefined) return

    return dispatch(listStorageTargetFiles(storageTarget))
  }
}

/**
 * Rename a Visual tab image to a typed name, giving it .png when it lacks it, and refresh the image list.
 * @param {string} oldName - stored image file name
 * @param {string} newName - name typed in the image list
 * @returns {Function} thunk resolving after the rename; on a storage error it shows the error and rejects with it
 */
export function renameVision (oldName, newName) {
  return (dispatch) => {
    return getStorageManager()
    .getVisionStorage()
    .rename(oldName, ensureExtName('.png', newName))
    .then(() => {
      message.success('Successfully renamed')
      dispatch(listVisions())
    })
    .catch(e => {
      message.error(e.message)
      throw e
    })
  }
}

/**
 * Validate a Visual tab image base name as a standard name, showing the violation before rethrowing it.
 * @param {string} baseName - image file name without its extension
 * @throws {Error} the standard-name violation, after it is shown
 */
function validateVisionBaseName (baseName) {
  try {
    validateStandardName(baseName, true)
  } catch (e) {
    message.error(e.message)
    throw e
  }
}

/**
 * Show a conflict when a stored Visual tab image already holds a file name.
 * @param {string} fullName - image file name with its extension
 * @returns {Promise<Error|undefined>} the conflict error shown, or undefined for a free name
 */
function reportVisionNameConflict (fullName) {
  return getStorageManager()
  .getVisionStorage()
  .exists(fullName)
  .then(exists => {
    if (exists) {
      const conflict = new Error(`'${fullName}' already exists`)
      message.error(conflict.message)
      return conflict
    } else {
      // a name no stored image holds has no conflict
      return undefined
    }
  })
}

/**
 * Check a name typed for a Visual tab image: a valid standard base name no stored image holds.
 * @param {string} name - typed image file name
 * @returns {Function} thunk resolving true for a usable name, else false after showing the conflict; it throws an invalid base name after showing it
 */
export function isVisionNameValid (name) {
  return () => {
    return Promise.resolve(
      withFileExtension(name, (baseName) => {
        validateVisionBaseName(baseName)
        return baseName
      })
    )
    .then(() => reportVisionNameConflict(name))
    .then(conflict => conflict === undefined)
  }
}

/**
 * Open a Visual tab image in the vision editor window.
 * @param {string} filePath - stored image file name
 * @returns {Function} thunk opening the window; it dispatches nothing
 */
export function viewVision (filePath) {
  return () => {
    window.open(`./vision_editor.html?vision=${filePath}`, '', 'width=600,height=500,scrollbars=true')
  }
}

/**
 * Write a Visual tab image name into the selected command's target when that command takes an image target.
 * @param {string} filePath - stored image file name
 * @returns {Function} thunk returning the error notice when the selected command takes no image target
 */
export function addVisionNameToTargetBox (filePath) {
  return (dispatch, getState) => {
    const state = getState()
    const selectedCmd = editorSelectedCommand(state)
    const selectedCmdIsVisualSearch = (() => {
      if (!selectedCmd) return false
      if (isCVTypeForDesktop(state.config.cvScope) && selectedCmd.cmd === 'visionLimitSearchArea')  return true

      return [
        'visionFind', 'visualSearch',
        'visualAssert', 'visualVerify',
        'XClick', 'XClickText', 'XClickTextRelative', 'XClickRelative', 'XMove', 'XMoveText', 'XMoveTextRelative', 'XMoveRelative',
        'OCRExtract', 'OCRExtractRelative', 'OCRExtractbyTextRelative', 'visionLimitSearchAreaRelative', 'visionLimitSearchAreabyTextRelative'
      ].indexOf(selectedCmd.cmd) !== -1
    })()

    if (!selectedCmdIsVisualSearch) {
      return message.error(`Image names can only be added to the target box if a vision related command is selected`)
    }

    dispatch(updateSelectedCommand({ target: filePath }))
  }
}

/**
 * Ask the user to confirm deleting a Visual tab image; on confirmation delete it and refresh the image list.
 * @param {string} name - stored image file name
 * @returns {Function} thunk returning the confirmation dialog handle
 */
export function deleteVision (name) {
  return (dispatch) => {
    return Modal.confirm({
      title: 'Sure to delete?',
      okText: 'Delete',
      onOk: () => {
        return getStorageManager()
        .getVisionStorage()
        .remove(name)
        .then(() => {
          message.success('Successfully deleted')
          dispatch(listVisions())
        })
        .catch(e => {
          log.error(e)
        })
      },
      onCancel: () => {
        return Promise.resolve(true)
      }
    })
  }
}

export function renameVisionImage (fileName, shouldUpdateCommand = true) {
  return (dispatch, getState) => {
    return withFileExtension(fileName, (baseName, addExtName) => {
      return prompt({
        title:   'Image Name',
        message: `Note: Please keep the '_dpi_xx' postfix`,
        value:   baseName,
        keepOpenOnError: true,
        selectionEnd: (() => {
          const m = baseName.match(/_dpi_\d+/i)
          if (!m) return undefined
          return m.index
        })(),
        onOk: (finalBaseName) => {
          // Note: a small timeout to prevent "select" button from accepting "enter" keypress
          const timeout = delay(() => true, 100)
          if (finalBaseName === baseName) return timeout

          validateVisionBaseName(finalBaseName)

          return reportVisionNameConflict(addExtName(finalBaseName))
          .then(conflict => {
            if (conflict !== undefined) throw conflict

            return getStorageManager()
            .getVisionStorage()
            .rename(fileName, addExtName(finalBaseName))
            .then(() => timeout)
            .catch(e => {
              // Note: If there is error in renaming like duplicate names,
              // it should show error message and let users try again
              message.error(e.message)
              throw e
            })
          })
        }
      })
      .then(finalFullName => {
        // If users click "Cancel" button, we should delete it #479
        // Have to give it private name, since withFileExtenion will try to add '.png'
        if (!finalFullName) {
          return getStorageManager()
          .getVisionStorage()
          .remove(addExtName(baseName))
          .then(() => dispatch(listVisions()))
          .then(() => '__kantu_deleted__')
        }

        return finalFullName
      })
    })
    .then(finalFullName => {
      // It means it's deleted (user clicks "cancel")
      if (/__kantu_deleted__/.test(finalFullName)) return

      if (shouldUpdateCommand) {
        dispatch(updateSelectedCommand({ target: finalFullName }))
      }
      dispatch(listVisions())
      message.success(`Saved vision as ${finalFullName}`)
      return finalFullName
    })
  }
}

export function setPlayerMode (mode) {
  return {
    type: T.SET_PLAYER_STATE,
    data: { mode }
  }
}

export function runBackup () {
  return (dispatch, getState) => {
    const state = getState()
    const { config } = state
    const {
      autoBackupTestCases,
      autoBackupScreenshots,
      autoBackupCSVFiles,
      autoBackupVisionImages
    } = config

    const sm = getStorageManager()

    return Promise.all([
      sm.getCSVStorage().list(),
      sm.getScreenshotStorage().list(),
      sm.getVisionStorage().list()
    ])
    .then(([csvs, screenshots, visions]) => {
      const macroNodes = getMacroFileNodeList(state)

      return backup({
        csvs,
        screenshots,
        visions,
        macroNodes,
        backup: {
          testCase: autoBackupTestCases,
          screenshot: autoBackupScreenshots,
          csv: autoBackupCSVFiles,
          vision: autoBackupVisionImages
        }
      })
      // report what went into the ZIP so callers can tell the user something
      // more useful than "done" — and so an EMPTY backup is visible as such
      .then(() => ({
        macro: macroNodes.length,
        csv: csvs.length,
        screenshot: screenshots.length,
        vision: visions.length
      }))
    })
    // errors must reach the caller: the settings page shows them. Logging and
    // swallowing was why "Run Backup Now" could look like it did nothing.
    .catch(e => {
      log.error(e.stack)
      throw e
    })
  }
}

export function setVariables (variables) {
  variables.sort((a, b) => {
    if (a.key < b.key)  return -1
    if (a.key > b.key)  return 1
    return 0
  })

  return {
    type: T.SET_VARIABLE_LIST,
    data: variables
  }
}

export function updateUI (data) {
  return {
    type: T.UPDATE_UI,
    data
  }
}

export function addBreakpoint (macroId, commandIndex) {
  return (dispatch, getState) => {
    const state      = getState()
    const extra      = getMacroExtraByMacroId(state.editor.macrosExtra, macroId)
    const indices    = extra.breakpointIndices || []
    const newIndices = indices.indexOf(commandIndex) === -1 ? [...indices, commandIndex] : indices

    dispatch(
      updateMacroExtra(macroId, { breakpointIndices: newIndices })
    )
  }
}

export function removeBreakpoint (macroId, commandIndex) {
  return (dispatch, getState) => {
    const state      = getState()
    const extra      = getMacroExtraByMacroId(state.editor.macrosExtra, macroId)
    const indices    = extra.breakpointIndices || []
    const newIndices = indices.filter(index => index !== commandIndex)

    dispatch(
      updateMacroExtra(macroId, { breakpointIndices: newIndices })
    )
  }
}

export function setEditorActiveTab (tab) {
  return {
    type: T.SET_EDITOR_ACTIVE_TAB,
    data: tab
  }
}

// write one { relativePath: macroJSON } map below the preinstall folder —
// shared by preinstall() and restoreDemoMacros(); existing files with the
// same path are overwritten, everything else in the tree is left alone
function writePreinstallMacroSet (preTcs) {
  if (!preTcs || !Object.keys(preTcs).length)  return Promise.resolve()

  const macroStorage = getStorageManager().getMacroStorage()
  const path = macroStorage.getPathLib()
  const folders = Object.keys(preTcs).map(relativePath => {
    return path.join(
      config.preinstall.macroFolder,
      path.dirname(relativePath)
    )
  })
  const uniqueFolders = uniqueStrings(...folders)

  return flow(
    ...uniqueFolders.map(dirPath => () => macroStorage.ensureDirectory(dirPath))
  )
  .then(() => {
    return Promise.all(
      Object.keys(preTcs).map(relativePath => {
        const macroName = path.basename(relativePath)
        const filePath  = macroStorage.filePath(
          path.join(
            config.preinstall.macroFolder,
            relativePath
          )
        )
        const str   = JSON.stringify(preTcs[relativePath])
        const macro = fromJSONString(str, macroName)

        // file mode migration: a JS demo now restores as a plain .js file —
        // its pre-existing <name>.js.json envelope would live on next to it
        // as a duplicate tree entry, so remove the legacy twin first.
        // (Browser mode never gets here with a .js filePath: its storage
        // appends .json to the resolved path.)
        const legacyTwin = /\.js$/i.test(filePath) ? `${filePath}.json` : null
        const removeLegacy = () => {
          if (!legacyTwin) return Promise.resolve()
          return macroStorage.fileExists(legacyTwin)
          .then(exists => exists ? macroStorage.removeFile(legacyTwin) : undefined)
        }

        return removeLegacy().then(() => macroStorage.write(filePath, macro))
      })
    )
  })
}

// Demo CSV files — installed into the CURRENT storage mode, same as the
// macros themselves: forcing these into browser storage left file-mode
// installs with demo macros on disk whose csv/vision resources did not
// exist where the commands actually read them
function installPreinstallCsvs (dispatch) {
  const list = PREINSTALL_CSV_LIST
  if (list.length === 0)  return Promise.resolve()

  const csvStorage  = getStorageManager().getCSVStorage()

  return csvStorage.ensureDir()
  .then(() => {
    const ps          = list.map(url => {
      const parts     = url.split('/')
      const fileName  = parts[parts.length - 1]

      return loadCsv(url)
      .then(text => {
        return csvStorage.write(fileName, new Blob([text]))
      })
    })

    return Promise.resolve(ps)
    // Note: delay needed for Firefox and slow Chrome
    .then(() => delay(() => {}, 3000))
    .then(() => {
      dispatch(listCSV())
    })
  })
}

// Demo vision images — current storage mode, see the csv note above
function installPreinstallVisionImages (dispatch) {
  const list = PREINSTALL_VISION_LIST
  if (list.length === 0)  return Promise.resolve()

  const visionStorage   = getStorageManager().getVisionStorage()

  return visionStorage.ensureDir()
  .then(() => {
    const ps              = list.map(url => {
      const parts     = url.split('/')
      const fileName  = parts[parts.length - 1]

      return loadImage(url)
      .then(blob => {
        return visionStorage.write(fileName, blob)
      })
    })

    return Promise.resolve(ps)
    // Note: delay needed for Firefox and slow Chrome
    .then(() => delay(() => {}, 3000))
    .then(() => {
      dispatch(listVisions())
    })
  })
}

// The macros a FRESH INSTALL puts at the tree root, where they cannot
// be missed: the welcome tour, the GitHub star macro and (Chrome/Edge only)
// the cat drawing demo. The install also writes the full JS demo set
// (restoreDemoMacros below, dispatched by tryPreinstall in src/index.js) —
// but that folder starts collapsed, so these root macros are what a new
// user actually sees.
export function installWelcomeMacro () {
  return () => {
    const macros = {
      'A short welcome tour.js': {
        CreationDate: '2026-07-29',
        Commands: [],
        Script: WELCOME_SCRIPT
      },
      // fullwidth ？ on purpose: the ASCII ? is illegal in Windows file
      // names (macros are real files in hard-drive storage mode) and
      // sanitizeFileName strips it
      'Like Ui.Vision？Give us a star 🌟.js': {
        CreationDate: '2026-07-29',
        Commands: [],
        Script: STAR_SCRIPT
      }
    }
    // The cat demo draws with trusted CDP input (uiv.browser.*), which only
    // Chrome/Edge have — on Firefox the script can only show its "needs
    // Chrome or Edge" banner and exit, so Firefox installs don't get it
    if (!Ext.isFirefox()) {
      macros['Draw a cat🐱.js'] = {
        CreationDate: '2026-07-30',
        Commands: [],
        Script: CAT_SCRIPT
      }
    }
    return writePreinstallMacroSet(macros)
  }
}

// Write ONE demo set in its shipped state — as a FACTORY RESET of the demo
// folder: the folder is deleted wholesale first, then the shipped set is
// written fresh. Overwrite-in-place (the old behavior) left every renamed,
// moved or retired demo behind as a stale copy, chased by a hand-maintained
// MOVED_JS_PREINSTALL_PATHS list that had to be updated on every layout
// change — after a delete-first restore the folder matches the build exactly,
// and that list is gone. Anything the user saved INSIDE the demo folder goes
// with it (the Settings button warns before calling this); macros anywhere
// else are untouched. The csv/vision resources the demos use are
// (re)installed along with the macros. The 'js' set goes to "Demo and QA
// Test Scripts" (also written on fresh install, see tryPreinstall in
// src/index.js); the 'classic' set goes to "Demo and QA Test Scripts
// (Classic)" and ONLY arrives via its Settings > General > "For Tech
// Support/QA" restore button.
export function restoreDemoMacros (kind /* 'js' | 'classic' */) {
  // Promise.resolve().then(...): a SYNCHRONOUS throw anywhere below (seen
  // live: the storage manager in XFile mode with no rootDir) must reach the
  // caller's .catch as a rejection — thrown bare, it bypassed the button's
  // error handler and the restore died with no message at all.
  return (dispatch) => Promise.resolve().then(() => {
    log('PREINSTALL_CSV_LIST', PREINSTALL_CSV_LIST)
    log('PREINSTALL_VISION_LIST', PREINSTALL_VISION_LIST)

    const removeDemoFolder = () => {
      const macroStorage = getStorageManager().getMacroStorage()
      const p = macroStorage.getPathLib()
      const root = p.join(
        config.preinstall.macroFolder,
        kind === 'classic' ? PREINSTALL_CLASSIC_ROOT_FOLDER : PREINSTALL_ROOT_FOLDER
      )
      // an absent folder (fresh install) is not an error — nothing to delete;
      // the demo records drop either way, so the rewritten demo macros start
      // without breakpoints, status, or fold state from earlier copies
      return macroStorage.removeDirectory(root).catch(() => undefined)
      .then(() => dispatch(dropMacroExtra(macroStorage.dirPath(root))))
    }

    return removeDemoFolder().then(() => Promise.all([
      writePreinstallMacroSet(kind === 'classic' ? CLASSIC_PREINSTALL : JS_PREINSTALL),
      installPreinstallCsvs(dispatch),
      installPreinstallVisionImages(dispatch)
    ]))
  })
}
