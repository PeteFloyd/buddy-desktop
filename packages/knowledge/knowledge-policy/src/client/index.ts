/** Register the policy citation card only where the owner can open its source. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { PolicyCitationRow } from './policy-citation-row.tsx'

export const inject = ['slots', 'remote', 'remote:policySource']

/** Bind the owner Remote to the search result viewer. */
export function apply(ctx: Context): void {
  ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
    name: 'tool.call.toolview', key: 'search_policy', inject: () => ({ policySource: ctx.remote.policySource }),
  }, PolicyCitationRow))
}
