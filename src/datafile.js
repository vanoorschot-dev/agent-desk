// JSON files in the data folder (DATA_DIR) that outlive a restart.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// The parsed file; throws when it is missing or not JSON.
export const readJson = async (dataDir, name) => JSON.parse(await readFile(join(dataDir, name), 'utf8'))

let writes = 0

// Write then rename, so a crash never leaves half a file. Each write has its
// own temporary file, so two writes at once never mix; the last rename wins.
export async function writeJson(dataDir, name, value) {
  const file = join(dataDir, name)
  const tmp = `${file}.${process.pid}.${++writes}.tmp`
  await mkdir(dataDir, { recursive: true })
  await writeFile(tmp, JSON.stringify(value))
  await rename(tmp, file)
}
