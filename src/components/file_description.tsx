import React from 'react'
import { connect } from 'react-redux'
import type { State } from '@/reducers/state'
import type { StorageTarget } from '@/services/storage'
import { descriptionKeyOf } from '@/services/kv_data/file_description_data'
import './file_description.scss'

type FileDescriptionOwnProps = {
  target: StorageTarget;
  id:     string;
}

type FileDescriptionProps = FileDescriptionOwnProps & {
  description: string | undefined;
}

/**
 * Returns the stored description of the file a storage target and file id
 * name, or undefined when it has none.
 */
function fileDescriptionOf (state: State, target: StorageTarget, id: string): string | undefined {
  const descriptions = state.fileDescriptions[descriptionKeyOf(target)]
  return descriptions === undefined ? undefined : descriptions[id]
}

/**
 * Shows a file's description after its name, with the full text on hover;
 * renders nothing for a file without one.
 */
function FileDescriptionText (props: FileDescriptionProps) {
  if (props.description === undefined) {
    return null
  }
  return <span className="file-description" title={props.description}>{props.description}</span>
}

// Connects on its own, so a list or tree that skips re-rendering for
// unchanged entries still shows a changed description
export const FileDescription = connect(
  (state: State, ownProps: FileDescriptionOwnProps) => ({
    description: fileDescriptionOf(state, ownProps.target, ownProps.id)
  })
)(FileDescriptionText)
