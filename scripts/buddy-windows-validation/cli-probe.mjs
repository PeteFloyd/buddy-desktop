/** Execute the installed, unmodified CLI: real argument/cwd and exit-code checks. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export async function probeInstalledCli(executable, root, evidence) {
  assert.equal(process.platform, 'win32')
  const cwd = join(root, 'CLI working directory 中文 with spaces!')
  await mkdir(cwd, { recursive: true })
  const overlay = 'overlay with spaces.yml'
  await writeFile(join(cwd, overlay), '- id: locale\n  config:\n    preference: ja\n')
  const launcher = join(dirname(executable), 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd')
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/TOKEN|SECRET|PASSWORD|KEY|NODE_OPTIONS|NODE_PATH|ELECTRON_RUN_AS_NODE|GATEWAY_BUNDLE/i.test(key)))
  const run = async args => {
    // Every argument below is a fixed fixture, with no cmd expansion syntax.
    assert.ok(args.every(arg => !/["%&|<>^\r\n]/u.test(arg)))
    return await new Promise((resolve, reject) => {
      const child = spawn(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `""${launcher}" ${args.map(arg => `"${arg}"`).join(' ')}"`], {
        cwd, env: environment, windowsVerbatimArguments: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stdout = '', stderr = '', timedOut = false
      child.stdout.on('data', bytes => { stdout += bytes })
      child.stderr.on('data', bytes => { stderr += bytes })
      let cleanupTimer
      const timer = setTimeout(() => {
        timedOut = true
        // cmd owns the installed Electron child; kill the whole tree so its
        // inherited output pipes cannot keep this promise pending forever.
        const cleanup = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
        cleanup.once('error', () => { child.kill() })
        cleanupTimer = setTimeout(() => { reject(new Error('Installed CLI process tree did not close after its deadline')) }, 5_000)
      }, 60_000)
      child.once('error', error => { clearTimeout(timer); clearTimeout(cleanupTimer); reject(error) })
      child.once('close', code => { clearTimeout(timer); clearTimeout(cleanupTimer); resolve({ args, cwd, code, timedOut, stdout, stderr }) })
    })
  }
  const version = await run(['--version'])
  const overlayRead = await run(['--profile', 'web', '--dump-config', '--patch', overlay])
  const invalid = await run(['--profile', 'web', '--dump-config', '--dump-config-schema'])
  const result = { launcher, executable, version, overlayRead, invalid, scope: 'Actual bundled CLI; relative overlay proves invoking cwd and spaced argv; no replacement runtime or fake CLI entry' }
  await writeFile(join(evidence, 'installed-cli.json'), JSON.stringify(result, null, 2))
  assert.ok([version, overlayRead, invalid].every(row => !row.timedOut), 'Installed CLI timed out')
  assert.equal(version.code, 0, version.stderr)
  assert.match(version.stdout.trim(), /^0\.2\.3/u)
  assert.equal(overlayRead.code, 0, overlayRead.stderr)
  assert.ok(overlayRead.stdout.includes(overlay) && /preference:\s*ja/u.test(overlayRead.stdout), 'CLI did not read the spaced relative overlay from its invoking directory')
  assert.equal(invalid.code, 1, invalid.stderr)
  assert.match(invalid.stderr, /mutually exclusive/u)
  return { launcher, version: version.stdout.trim(), cwd, overlay, successExit: 0, invalidExit: 1 }
}
