import storage from '../../common/storage'
import { KeyValueData } from './common'
import { singletonGetter } from '../../common/ts_utils'
import type { StorageTarget } from '../storage'
import type { StorageFileFollower } from '../storage/std/standard_storage'

// One storage target's file descriptions, keyed by the file id its storage's
// filePath returns; a target holding none reads as undefined
export type FileDescriptionMap = Record<string, string> | undefined

// Every storage target's file descriptions, keyed by descriptionKeyOf
export type FileDescriptionStore = Record<string, Record<string, string>>

export class FileDescriptionKeyValueData extends KeyValueData<FileDescriptionMap> {
  static STORAGE_KEY = 'file_description'

  // Keeps every target's map under one stored key with the target as the
  // only sub key, so a file id is a whole map key whatever characters it holds
  protected getMainKeyAndSubKeys (key: string): [string, string[]] {
    return [FileDescriptionKeyValueData.STORAGE_KEY, [key]]
  }
}

export const getFileDescriptionKeyValueData = singletonGetter(() => new FileDescriptionKeyValueData())

/**
 * Returns the sub key a storage target's descriptions live under: the
 * target's enum value, which stays fixed while StorageTarget keeps its order.
 */
export function descriptionKeyOf (target: StorageTarget): string {
  return String(target)
}

/**
 * Returns every storage target's stored descriptions, an empty store when
 * none was ever written.
 */
export async function readAllFileDescriptions (): Promise<FileDescriptionStore> {
  const stored = await storage.get(FileDescriptionKeyValueData.STORAGE_KEY) as FileDescriptionStore | undefined
  return stored === undefined ? {} : stored
}

/**
 * Returns a map without the given file id.
 */
function withoutFileId (descriptions: Record<string, string>, id: string): Record<string, string> {
  const { [id]: _removed, ...kept } = descriptions
  return kept
}

/**
 * Returns a file's stored description, or undefined when it has none.
 */
export async function readFileDescription (target: StorageTarget, id: string): Promise<string | undefined> {
  const descriptions = await getFileDescriptionKeyValueData().get(descriptionKeyOf(target))
  return descriptions === undefined ? undefined : descriptions[id]
}

/**
 * Stores a file's description; an empty description removes the stored one.
 */
export async function writeFileDescription (target: StorageTarget, id: string, description: string): Promise<void> {
  await getFileDescriptionKeyValueData().update(descriptionKeyOf(target), (descriptions) => {
    const kept = descriptions === undefined ? {} : descriptions
    return description === '' ? withoutFileId(kept, id) : { ...kept, [id]: description }
  })
}

/**
 * Returns the follower that copies a target's description with a copied file
 * and drops it with a removed one, so a rename, which copies then removes,
 * carries it to the new id. Files without a description cost one read.
 */
export function fileDescriptionFollower (target: StorageTarget): StorageFileFollower {
  return {
    copied: async (fromId, toId) => {
      const description = await readFileDescription(target, fromId)
      if (description === undefined) {
        // A file without a description leaves nothing to copy
        return
      }
      await writeFileDescription(target, toId, description)
    },
    removed: async (id) => {
      const description = await readFileDescription(target, id)
      if (description === undefined) {
        // A file without a description leaves nothing to drop
        return
      }
      await writeFileDescription(target, id, '')
    }
  }
}
