/** Shanqiao must own its data root even when the machine already runs DeepSeek Harness. */
import { homedir, tmpdir } from 'node:os'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { join, normalize } from 'node:path'
import { expect, it } from 'vitest'
import {
  DEFAULT_SHANQIAO_HOME_DISPLAY,
  SHANQIAO_HOME_DIR_NAME,
  SHANQIAO_HOME_ENV,
  protectedHomePaths,
  resolveShanqiaoHome,
  withShanqiaoHome,
} from '../src/data-root.ts'

const home = homedir()

it('defaults to a sibling root that is not the DeepSeek Harness home', () => {
  expect(SHANQIAO_HOME_DIR_NAME).toBe('.shanqiao')
  expect(DEFAULT_SHANQIAO_HOME_DISPLAY).toBe('~/.shanqiao')
  expect(resolveShanqiaoHome({})).toBe(join(home, '.shanqiao'))
  expect(resolveShanqiaoHome({})).not.toBe(join(home, '.dsh'))
})

it('ignores an inherited DSH_HOME', () => {
  // The launch environment of a DSH user names that product's records; adopting
  // it would make Shanqiao open another product's sign-in and history.
  const environment = { DSH_HOME: join(home, 'custom-dsh'), [SHANQIAO_HOME_ENV]: '' }
  expect(resolveShanqiaoHome(environment)).toBe(join(home, '.shanqiao'))
  expect(withShanqiaoHome(environment).DSH_HOME).toBe(join(home, '.shanqiao'))
})

it('honours only its own override, including blank and tilde forms', () => {
  expect(resolveShanqiaoHome({ [SHANQIAO_HOME_ENV]: '  ' })).toBe(join(home, '.shanqiao'))
  expect(resolveShanqiaoHome({ [SHANQIAO_HOME_ENV]: join(home, 'elsewhere') })).toBe(join(home, 'elsewhere'))
  expect(resolveShanqiaoHome({ [SHANQIAO_HOME_ENV]: '~/other' })).toBe(join(home, 'other'))
  expect(resolveShanqiaoHome({ [SHANQIAO_HOME_ENV]: 'relative-root' })).toBe(normalize(join(home, 'relative-root')))
})

it('keeps every unrelated variable when it assigns the Host root', () => {
  const merged = withShanqiaoHome({ DSH_HOME: join(home, 'dsh'), PATH: '/usr/bin', BUDDY_AUTH_ORIGIN: 'http://10.0.0.1:8787' })
  expect(merged).toEqual({
    SHANQIAO_HOME: join(home, '.shanqiao'), DSH_HOME: join(home, '.shanqiao'), PATH: '/usr/bin', BUDDY_AUTH_ORIGIN: 'http://10.0.0.1:8787',
  })
})

it('protects both a launch-only junction and its actual target below Electron storage', () => {
  const dir = mkdtempSync(join(tmpdir(), 'shanqiao-home-'))
  try {
    const storage = join(dir, 'Electron 中文')
    const link = join(dir, 'profile-link')
    mkdirSync(storage)
    symlinkSync(storage, link, 'junction')
    const root = resolveShanqiaoHome({ SHANQIAO_HOME: join(link, 'sessions') })
    expect(protectedHomePaths(root)).toEqual([root, realpathSync.native(join(storage, 'sessions'))])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
