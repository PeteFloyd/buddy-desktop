/** The Skill Plaza page: search, category filters, and per-account enablement. */
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import { Button, Input, Modal, Pill, Toast } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { RemoteResult } from '@deepseek-ai/dsh-api-remotes/client'
import { TextSearchIndex } from '@deepseek-ai/dsh-util-text-search'
import { SkillGlyph } from './Glyph.tsx'
import css from './SkillPlazaPage.module.css'
import type { SkillPlazaKey } from './locales.ts'
import type { SkillPlazaCatalog, SkillPlazaItem, SkillPlazaToggleResult } from '../types.ts'
import type { AccountKeySource } from './account-source.ts'

/** What the mount hands the page; tests supply the same face directly. */
export interface SkillPlazaPageInjected {
  /** Account identity; a change clears the page and reloads it. */
  readonly accounts: AccountKeySource
  readonly loadSkills: () => Promise<RemoteResult<SkillPlazaCatalog>>
  readonly setSkillEnabled: (id: string, enabled: boolean) => Promise<RemoteResult<SkillPlazaToggleResult>>
}

/** Full page props: the locale seat and the Host face. */
export type SkillPlazaPageProps = PropsLocale<'skillPlaza'> & InjectFace<SkillPlazaPageInjected>

type Filter = 'all' | 'enabled' | string

/** Subscribe to the account identity so a change re-renders the page. */
function useAccount(accounts: AccountKeySource): string {
  return useSyncExternalStore(accounts.subscribe, () => accounts.getSnapshot().key)
}

function interpolate(text: string, values: Readonly<Record<string, string | number>>): string {
  return text.replace(/\{(\w+)\}/gu, (match, key: string) => String(values[key] ?? match))
}

/**
 * Render the plaza.
 * @param props - locale translator and Host calls.
 * @returns the full-page catalog.
 */
export function SkillPlazaPage(props: SkillPlazaPageProps): ReactNode {
  const { t, accounts, loadSkills, setSkillEnabled } = props
  const [catalog, setCatalog] = useState<SkillPlazaCatalog | undefined>(undefined)
  const [failure, setFailure] = useState(false)
  const [saving, setSaving] = useState<string | undefined>(undefined)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [selected, setSelected] = useState<SkillPlazaItem | undefined>(undefined)
  const [toast, setToast] = useState<string | undefined>(undefined)

  const account = useAccount(accounts)
  const load = async (): Promise<void> => {
    const accepted = account
    setFailure(false)
    try {
      const result = await loadSkills()
      // An answer for the previous account must not refill the page.
      if (accounts.getSnapshot().key !== accepted) return
      if (result.ok) setCatalog(result.value)
      else setFailure(true)
    } catch {
      if (accounts.getSnapshot().key === accepted) setFailure(true)
    }
  }

  // A new identity starts from scratch: no rows, filters, or open dialog from
  // the previous employee survive the switch.
  useEffect(() => {
    setCatalog(undefined)
    setFailure(false)
    setSelected(undefined)
    setQuery('')
    setFilter('all')
    setSaving(undefined)
    void load()
  }, [account])

  const items = catalog?.items ?? []
  const index = useMemo(() => new TextSearchIndex(items, item => ({
    fuzzy: [item.name],
    substring: [item.category, item.description, ...item.scenes],
  })), [items])
  const searched = query.trim() === '' ? items : index.search(query)
  const filtered = searched.filter(item => filter === 'all'
    ? true
    : filter === 'enabled'
      ? item.enabled
      : item.category === filter)
  const enabledCount = items.filter(item => item.enabled).length
  const categories = catalog?.categories ?? []

  const toggle = async (item: SkillPlazaItem): Promise<void> => {
    const accepted = accounts.getSnapshot().key
    setSaving(item.id)
    try {
      const result = await setSkillEnabled(item.id, !item.enabled)
      if (accounts.getSnapshot().key !== accepted) return
      if (!result.ok) {
        setToast(t('toggleError'))
        return
      }
      const outcome = result.value
      if (!outcome.ok) {
        if (outcome.code === 'STALE_ACCOUNT') {
          setToast(t('staleAccount'))
          void load()
        } else {
          setToast(t('toggleError'))
        }
        return
      }
      setCatalog(current => current === undefined
        ? current
        : { ...current, items: current.items.map(entry => entry.id === outcome.item.id ? outcome.item : entry) })
      setSelected(current => current?.id === outcome.item.id ? outcome.item : current)
      setToast(interpolate(outcome.item.enabled ? t('toastEnabled') : t('toastDisabled'), { name: outcome.item.name }))
    } catch {
      setToast(t('toggleError'))
    } finally {
      setSaving(undefined)
    }
  }

  if (catalog === undefined && failure) {
    return (
      <section className={css.page}>
        <p className={css.error}>{t('loadError')}</p>
        <div><Button variant="outline" onClick={() => { void load() }}>{t('retry')}</Button></div>
      </section>
    )
  }
  if (catalog === undefined) return <section className={css.page}><p className={css.summary}>{t('loading')}</p></section>

  return (
    <section className={css.page} aria-label={t('title')}>
      <header className={css.header}>
        <p className={css.eyebrow}>{t('panel')}</p>
        <h1 className={css.title}>{t('title')}</h1>
        <p className={css.intro}>{t('intro')}</p>
        <p className={css.summary}>{interpolate(t('summary'), { total: items.length, enabled: enabledCount })}</p>
        {!catalog.signedIn && <p className={css.error}>{t('signedOut')}</p>}
      </header>

      <div className={css.controls}>
        <Input
          className={css.search ?? ''}
          type="search"
          aria-label={t('searchLabel')}
          placeholder={t('searchPlaceholder')}
          value={query}
          onChange={(event) => { setQuery(event.target.value) }}
        />
        <div className={css.filters} role="group" aria-label={t('filterLabel')}>
          <Pill active={filter === 'all'} onClick={() => { setFilter('all') }}>{t('filterAll')}</Pill>
          {categories.map(category => (
            <Pill key={category} active={filter === category} onClick={() => { setFilter(category) }}>{category}</Pill>
          ))}
          <Pill active={filter === 'enabled'} onClick={() => { setFilter('enabled') }}>{t('filterEnabled')}</Pill>
        </div>
      </div>

      <div className={css.sectionTitle}>
        <h2>{t('title')}</h2>
        <span className={css.sectionCount}>{interpolate(t('resultCount'), { count: filtered.length })}</span>
      </div>

      {filtered.length === 0
        ? (
          <div className={css.empty}>
            <p className={css.emptyTitle}>{t('emptyTitle')}</p>
            <p className={css.emptyHint}>{t('emptyHint')}</p>
            <Button variant="outline" onClick={() => { setQuery(''); setFilter('all') }}>{t('clearFilters')}</Button>
          </div>
        )
        : (
          <div className={css.grid}>
            {filtered.map(item => (
              <button key={item.id} type="button" className={css.card} onClick={() => { setSelected(item) }}>
                <span className={css.cardTop}>
                  <span className={css.iconBox}><SkillGlyph icon={item.icon} size={20} /></span>
                  <span className={item.enabled ? `${css.state} ${css.stateOn}` : css.state}>
                    {item.enabled ? t('stateEnabled') : t('stateDisabled')}
                  </span>
                </span>
                <h3 className={css.cardTitle}>{item.name}</h3>
                <p className={css.cardDescription}>{item.description}</p>
                <span className={css.cardFooter}>
                  <span className={css.category}>{item.category}</span>
                </span>
              </button>
            ))}
          </div>
        )}

      <Modal
        open={selected !== undefined}
        onClose={() => { setSelected(undefined) }}
        title={selected?.name ?? ''}
        closeLabel={t('closeLabel')}
        footer={selected === undefined ? undefined : (
          <div className={css.detailActions}>
            <Button
              variant="primary"
              disabled={saving === selected.id}
              onClick={() => { void toggle(selected) }}
            >
              {saving === selected.id ? t('saving') : selected.enabled ? t('detailDisable') : t('detailEnable')}
            </Button>
          </div>
        )}
      >
        {selected !== undefined && (
          <>
            <p className={css.cardDescription}>{selected.description}</p>
            <h3 className={css.cardTitle}>{t('detailScenes')}</h3>
            <ul className={css.scenes}>
              {selected.scenes.map(scene => <li key={scene}>{scene}</li>)}
            </ul>
          </>
        )}
      </Modal>

      {toast !== undefined && <Toast text={toast} onDone={() => { setToast(undefined) }} />}
    </section>
  )
}

/** Re-export the dictionary key type so the mount and tests share one namespace name. */
export type { SkillPlazaKey }
