/** Read the version and source actually installed inside app.asar, plus its payload hash. */
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { join } from 'node:path'

const require = createRequire(join(process.env.LIFECYCLE_ROOT, 'tools', 'package.json'))
const { extractFile } = require('@electron/asar')
const archive = process.argv[2]
const { version, dshBuildCommit: source } = JSON.parse(extractFile(archive, 'package.json').toString('utf8'))
if (typeof version !== 'string' || !version) throw new Error('Installed application has no version')
const hash = createHash('sha256')
for await (const chunk of createReadStream(archive)) hash.update(chunk)
process.stdout.write(JSON.stringify({ version, source, archiveSha256: hash.digest('hex') }))
