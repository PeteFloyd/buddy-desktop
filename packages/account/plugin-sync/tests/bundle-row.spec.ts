/**
 * The web-app patch decides which profiles load platform sync.
 *
 * The row is read from the shipped `cordis.patch.yml` exactly as the launcher
 * reads it, and its `disabled` expression is evaluated by a real Loader against
 * a provided `profileContext` — the same mechanism that decides whether a
 * non-desktop profile ever talks to the company gateway.
 */
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { onTestFinished, describe, expect, it } from 'vitest'

/** Path of the shipped web-app patch, read from this package's location. */
const WEB_APP_PATCH = fileURLToPath(new URL('../../../bundle/web-app/cordis.patch.yml', import.meta.url))

/** Every insert row of the shipped web-app patch, as the launcher reads it. */
function webAppRows(): { id: string; name: string; disabled?: unknown }[] {
  return loadOverlayPatches('plugin-sync', WEB_APP_PATCH)
    .flatMap(patch => patch.insert ?? []) as { id: string; name: string; disabled?: unknown }[]
}

/**
 * Evaluate the row's `disabled` expression for one profile.
 * @param profile - profile name the launcher would provide.
 */
async function disabledFor(profile: string): Promise<boolean> {
  const row = webAppRows().find(entry => entry.id === 'plugin-sync')
  expect(row).toBeDefined()
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  ctx.provide('profileContext', {
    name: profile, dir: '/profile', patchPath: '/profile/cordis.patch.yml', installAnchor: '/profile/package.json',
    cwd: '/workspace', home: '/home', startedBundles: [], overlayPaths: [], telemetryDisabledEnv: undefined,
  })
  ctx.baseUrl = 'file:///'
  await ctx.plugin(Loader).await()
  await ctx.loader.root.update([{ ...row! } as never])
  return ctx.loader.resolve('plugin-sync').disabled
}

describe('plugin-sync bundle row', () => {
  it('registers the platform package under the web-app bundle', () => {
    const row = webAppRows().find(entry => entry.id === 'plugin-sync')
    expect(row).toBeDefined()
    expect(row?.name).toBe('@deepseek-ai/dsh-plugin-sync')
  })

  it('loads on the desktop profile and stays disabled everywhere else', async () => {
    expect(await disabledFor('desktop')).toBe(false)
    expect(await disabledFor('web')).toBe(true)
    expect(await disabledFor('headless')).toBe(true)
  })
})
