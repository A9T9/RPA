// Defect tests for src/common/filesystem.js writeFile, run with
// `node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test test/common_filesystem_write.test.mjs`;
// the flag silences Node's notice that it reparses the typeless filesystem.js
// as an ES module, since a package.json "type" would turn the CommonJS
// webpack configs into ES modules. An in-memory stub of
// the FileSystem API stands in for the browser; its FileWriter follows
// idb.filesystem.js: write() lands at the writer position and keeps every
// byte past the written data, truncate() cuts the file to a size.
import { test } from 'node:test'
import assert from 'node:assert/strict'

const UNWRITABLE_NAME = 'unwritable.json'

// Hold each stored file's content by its base name.
const storedBlobByName = new Map()

/**
 * Emulate an idb.filesystem.js FileWriter over one stored file.
 */
class StubFileWriter {
  /**
   * @param {string} name base name of the stored file this writer changes
   */
  constructor (name) {
    this.name     = name
    this.position = 0
  }

  /** @returns {number} size in bytes of the stored file */
  get length () {
    return storedBlobByName.get(this.name).size
  }

  /**
   * Write DATA at the writer position, keeping the bytes past it.
   * @param {Blob} data content to write
   */
  write (data) {
    const old  = storedBlobByName.get(this.name)
    const head = old.slice(0, this.position)
    const tail = old.slice(this.position + data.size)

    storedBlobByName.set(this.name, new Blob([head, data, tail]))
    this.position += data.size
    queueMicrotask(() => this.onwriteend())
  }

  /**
   * Cut the stored file to SIZE bytes.
   * @param {number} size length in bytes to keep
   */
  truncate (size) {
    storedBlobByName.set(this.name, storedBlobByName.get(this.name).slice(0, size))
    this.position = Math.min(this.position, size)
    queueMicrotask(() => this.onwriteend())
  }
}

/**
 * Build the file entry for NAME; UNWRITABLE_NAME refuses a writer.
 * @param {string} name base name of the stored file
 */
const createFileEntry = (name) => ({
  createWriter (onWriter, onError) {
    if (name !== UNWRITABLE_NAME) {
      onWriter(new StubFileWriter(name))
    } else if (onError !== undefined) {
      onError(new Error(`stub refuses a writer for '${name}'`))
    } else {
      // The FileSystem API reports a failure only through an error callback,
      // so a call passing none never learns of it.
      console.warn(`stub dropped the writer failure for '${name}': no error callback`)
    }
  },
  toURL () {
    return `filesystem:${name}`
  }
})

// One flat directory stands for every directory level of a path.
const rootDirectory = {
  getDirectory (_name, _options, onDirectory) {
    onDirectory(rootDirectory)
  },
  getFile (name, options, onFile, onError) {
    if (storedBlobByName.has(name)) {
      onFile(createFileEntry(name))
    } else if (options.create) {
      storedBlobByName.set(name, new Blob([]))
      onFile(createFileEntry(name))
    } else {
      onError(new Error(`no stored file '${name}'`))
    }
  }
}

// filesystem.js reads requestFileSystem once at import, and idb.filesystem.js
// returns early when it exists, so the stub goes in before the import.
globalThis.self              = globalThis
globalThis.window            = globalThis
globalThis.TEMPORARY         = 0
globalThis.requestFileSystem = (_type, _size, onFileSystem) => onFileSystem({ root: rootDirectory })

const { default: fs } = await import('../src/common/filesystem.js')

// Each case rewrites an existing file; the stored file must equal the second
// write whichever of the two contents is longer.
const rewriteCases = [
  { label: 'shorter', name: 'shrink.json', first: '{"Name":"long","Commands":[]}', second: '{"Name":"x"}' },
  { label: 'longer',  name: 'grow.json',   first: '{}',                            second: '{"Name":"grown"}' }
]

for (const { label, name, first, second } of rewriteCases) {
  test(`a ${label} rewrite of an existing file reads back exactly`, async () => {
    await fs.writeFile(`/macros/${name}`, new Blob([first]))
    await fs.writeFile(`/macros/${name}`, new Blob([second]))

    assert.equal(await storedBlobByName.get(name).text(), second)
  })
}

test('a refused writer rejects writeFile instead of leaving it pending', async () => {
  await assert.rejects(
    fs.writeFile(`/macros/${UNWRITABLE_NAME}`, new Blob(['{}'])),
    /stub refuses a writer/
  )
})
