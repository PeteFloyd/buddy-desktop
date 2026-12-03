/** Personal Knowledge Base page: libraries, real local files, and index status. */
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { ChangeEvent, ReactNode } from 'react'
import { Button, Input, Modal, Pill, Toast } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { RemoteResult } from '@deepseek-ai/dsh-api-remotes/client'
import { TextSearchIndex } from '@deepseek-ai/dsh-util-text-search'
import css from './KnowledgePage.module.css'
import type { KnowledgeLocalKey } from './locales.ts'
import type {
  KnowledgeDeleteResult, KnowledgeDocumentRecord, KnowledgeDocumentResult, KnowledgeDocType,
  KnowledgeLibraryRecord, KnowledgeLibraryResult, KnowledgeWorkspaceSnapshot,
} from '../types.ts'
import type { AccountKeySource } from './account-source.ts'

/** What the mount hands the page; tests supply the same face directly. */
export interface KnowledgePageInjected {
  /** Account identity; a change clears the page and reloads it. */
  readonly accounts: AccountKeySource
  readonly load: () => Promise<RemoteResult<KnowledgeWorkspaceSnapshot>>
  readonly createLibrary: (name: string, description: string) => Promise<RemoteResult<KnowledgeLibraryResult>>
  readonly deleteLibrary: (id: string) => Promise<RemoteResult<KnowledgeDeleteResult>>
  readonly addUpload: (
    libraryId: string, fileName: string, contentBase64: string, description: string,
  ) => Promise<RemoteResult<KnowledgeDocumentResult>>
  readonly deleteDocument: (id: string) => Promise<RemoteResult<KnowledgeDeleteResult>>
}

/** Full page props: locale seat and Host calls. */
export type KnowledgePageProps = PropsLocale<'knowledgeLocal'> & InjectFace<KnowledgePageInjected>

const TYPES: readonly KnowledgeDocType[] = ['PDF', 'DOCX', 'XLSX', 'MD', 'TXT']

/** Subscribe to the account identity so a change re-renders the page. */
function useAccount(accounts: AccountKeySource): string {
  return useSyncExternalStore(accounts.subscribe, () => accounts.getSnapshot().key)
}

function interpolate(text: string, values: Readonly<Record<string, string | number>>): string {
  return text.replace(/\{(\w+)\}/gu, (match, key: string) => String(values[key] ?? match))
}

function sizeLabel(t: PropsLocale<'knowledgeLocal'>['t'], bytes: number): string {
  if (bytes >= 1024 * 1024) return interpolate(t('sizeMb'), { size: (bytes / 1024 / 1024).toFixed(1) })
  if (bytes >= 1024) return interpolate(t('sizeKb'), { size: Math.max(1, Math.round(bytes / 1024)) })
  return interpolate(t('sizeBytes'), { size: bytes })
}

function statusLabel(t: PropsLocale<'knowledgeLocal'>['t'], status: KnowledgeDocumentRecord['indexStatus']): string {
  if (status === 'ready') return t('statusReady')
  if (status === 'indexing') return t('statusIndexing')
  if (status === 'pending_runtime') return t('statusPending')
  return t('statusFailed')
}

/** Read one chosen file as base64. */
function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => { reject(reader.error ?? new Error('unreadable file')) }
    reader.onload = () => {
      const result = reader.result
      if (typeof result !== 'string') { reject(new Error('unreadable file')); return }
      resolve(result.slice(result.indexOf(',') + 1))
    }
    reader.readAsDataURL(file)
  })
}

/**
 * Render the personal knowledge base.
 * @param props - locale translator and Host calls.
 * @returns the full-page library manager.
 */
export function KnowledgePage(props: KnowledgePageProps): ReactNode {
  const { t, accounts } = props
  const account = useAccount(accounts)
  const [snapshot, setSnapshot] = useState<KnowledgeWorkspaceSnapshot | undefined>(undefined)
  const [failure, setFailure] = useState(false)
  const [libraryId, setLibraryId] = useState<string | undefined>(undefined)
  const [query, setQuery] = useState('')
  const [type, setType] = useState<KnowledgeDocType | 'all'>('all')
  const [createOpen, setCreateOpen] = useState(false)
  const [createName, setCreateName] = useState('')
  const [createDescription, setCreateDescription] = useState('')
  const [addOpen, setAddOpen] = useState(false)
  const [addFile, setAddFile] = useState<File | undefined>(undefined)
  const [addDescription, setAddDescription] = useState('')
  const [busy, setBusy] = useState(false)
  const [detail, setDetail] = useState<KnowledgeDocumentRecord | undefined>(undefined)
  const [confirm, setConfirm] = useState<{ kind: 'library'; library: KnowledgeLibraryRecord } | { kind: 'document'; document: KnowledgeDocumentRecord } | undefined>(undefined)
  const [toast, setToast] = useState<string | undefined>(undefined)

  const load = async (): Promise<void> => {
    const accepted = accounts.getSnapshot().key
    setFailure(false)
    try {
      const result = await props.load()
      // An answer for the previous account must not refill the page.
      if (accounts.getSnapshot().key !== accepted) return
      if (result.ok) setSnapshot(result.value)
      else setFailure(true)
    } catch {
      if (accounts.getSnapshot().key === accepted) setFailure(true)
    }
  }

  // A new identity starts from scratch: no rows, filters, dialogs, or toast
  // from the previous employee survive the switch.
  useEffect(() => {
    setSnapshot(undefined)
    setFailure(false)
    setLibraryId(undefined)
    setQuery('')
    setType('all')
    setDetail(undefined)
    setConfirm(undefined)
    setCreateOpen(false)
    setAddOpen(false)
    // A file chosen under the previous employee must never reach the next
    // account's library, even if the dialog is reopened without a new pick.
    setAddFile(undefined)
    setAddDescription('')
    setCreateName('')
    setCreateDescription('')
    setBusy(false)
    setToast(undefined)
    void load()
  }, [account])

  const libraries = snapshot?.libraries ?? []
  const documents = snapshot?.documents ?? []
  const selectedLibrary = libraries.find(library => library.id === libraryId)
  const visible = useMemo(() => {
    const scoped = documents.filter(document => libraryId === undefined || document.libraryId === libraryId)
    const typed = type === 'all' ? scoped : scoped.filter(document => document.type === type)
    const search = new TextSearchIndex(typed, document => ({
      fuzzy: [document.name],
      substring: [document.description, document.fileName],
    }))
    return search.search(query)
  }, [documents, libraryId, type, query])

  const submitLibrary = async (): Promise<void> => {
    if (createName.trim() === '') { setToast(t('nameRequired')); return }
    setBusy(true)
    try {
      const result = await props.createLibrary(createName.trim(), createDescription.trim())
      if (!result.ok || !result.value.ok) { setToast(t('createFailed')); return }
      setToast(interpolate(t('toastLibraryCreated'), { name: result.value.library.name }))
      setCreateOpen(false); setCreateName(''); setCreateDescription('')
      await load()
    } catch { setToast(t('createFailed')) } finally { setBusy(false) }
  }

  const submitDocument = async (): Promise<void> => {
    if (addFile === undefined) { setToast(t('addFileRequired')); return }
    if (libraryId === undefined) return
    setBusy(true)
    const accepted = account
    try {
      const contentBase64 = await readBase64(addFile)
      // Reading the file is asynchronous; a switch during it must not upload
      // the previous employee's bytes into the new account's library.
      if (accounts.getSnapshot().key !== accepted) return
      const result = await props.addUpload(libraryId, addFile.name, contentBase64, addDescription.trim())
      if (!result.ok || !result.value.ok) { setToast(t('addFailed')); return }
      setToast(interpolate(t('toastDocumentAdded'), { name: result.value.document.name }))
      setAddOpen(false); setAddFile(undefined); setAddDescription('')
      await load()
    } catch { setToast(t('addFailed')) } finally { setBusy(false) }
  }

  const confirmDelete = async (): Promise<void> => {
    if (confirm === undefined) return
    setBusy(true)
    try {
      const result = confirm.kind === 'library'
        ? await props.deleteLibrary(confirm.library.id)
        : await props.deleteDocument(confirm.document.id)
      if (!result.ok || !result.value.ok) { setToast(t('deleteFailed')); return }
      setToast(t('toastDeleted'))
      if (confirm.kind === 'library' && confirm.library.id === libraryId) setLibraryId(undefined)
      setConfirm(undefined)
      await load()
    } catch { setToast(t('deleteFailed')) } finally { setBusy(false) }
  }

  if (snapshot === undefined && failure) {
    return (
      <section className={css.page}>
        <p className={css.error}>{t('loadError')}</p>
        <div><Button variant="outline" onClick={() => { void load() }}>{t('retry')}</Button></div>
      </section>
    )
  }
  if (snapshot === undefined) return <section className={css.page}><p className={css.summary}>{t('loading')}</p></section>

  return (
    <section className={css.page} aria-label={t('title')}>
      <header className={css.header}>
        <p className={css.eyebrow}>{t('panel')}</p>
        <h1 className={css.title}>{t('title')}</h1>
        <p className={css.intro}>{t('intro')}</p>
        <p className={css.summary}>
          {interpolate(t('summary'), { libraries: libraries.length, documents: documents.length })}
        </p>
        {!snapshot.signedIn && <p className={css.error}>{t('signedOut')}</p>}
        {!snapshot.runtimePrepared && snapshot.signedIn && <p className={css.summary}>{t('runtimePreparing')}</p>}
      </header>

      <div className={css.controls}>
        <div className={css.filters} role="group" aria-label={t('librariesHeading')}>
          <Pill active={libraryId === undefined} onClick={() => { setLibraryId(undefined) }}>{t('allLibraries')}</Pill>
        </div>
        <Button variant="outline" size="sm" disabled={!snapshot.signedIn} onClick={() => { setCreateOpen(true) }}>
          {t('createLibrary')}
        </Button>
      </div>

      {libraries.length > 0 && (
        <ul className={css.libraryGrid} aria-label={t('librariesHeading')}>
          {libraries.map(library => (
            <li key={library.id}>
              <button
                type="button"
                className={library.id === libraryId ? `${css.libraryCard} ${css.libraryCardActive}` : css.libraryCard}
                aria-pressed={library.id === libraryId}
                onClick={() => { setLibraryId(library.id) }}
              >
                <span className={css.libraryTop}>
                  <span className={css.libraryIcon} aria-hidden="true">📚</span>
                  <span className={css.libraryName}>{library.name}</span>
                </span>
                <span className={css.libraryDescription}>
                  {library.description === '' ? t('libraryNoDescription') : library.description}
                </span>
                <span className={css.libraryMeta}>
                  {interpolate(t('libraryDocuments'), { count: library.documentCount })}
                  {' · '}
                  {interpolate(t('libraryUpdated'), { time: library.updatedAt.slice(0, 10) })}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}

      <div className={css.controls}>
        <Input
          className={css.search ?? ''}
          type="search"
          aria-label={t('searchLabel')}
          placeholder={t('searchPlaceholder')}
          value={query}
          onChange={(event) => { setQuery(event.target.value) }}
        />
        <div className={css.filters} role="group" aria-label={t('typeFilterLabel')}>
          <Pill active={type === 'all'} onClick={() => { setType('all') }}>{t('typeAll')}</Pill>
          {TYPES.map(candidate => (
            <Pill key={candidate} active={type === candidate} onClick={() => { setType(candidate) }}>{candidate}</Pill>
          ))}
        </div>
        <Button
          variant="primary"
          disabled={libraryId === undefined || !snapshot.signedIn}
          onClick={() => { setAddOpen(true) }}
        >
          {t('addDocument')}
        </Button>
      </div>

      {libraries.length === 0
        ? (
          <div className={css.empty}>
            <p>{t('emptyLibraries')}</p>
            <Button variant="outline" disabled={!snapshot.signedIn} onClick={() => { setCreateOpen(true) }}>{t('createLibrary')}</Button>
          </div>
        )
        : (
          <>
            <div className={css.sectionTitle}>
              <h2>{selectedLibrary?.name ?? t('documentsHeading')}</h2>
              <span className={css.count}>{interpolate(t('libraryDocuments'), { count: visible.length })}</span>
            </div>
            {selectedLibrary !== undefined && (
              <div className={css.libraryMeta}>
                <span>{selectedLibrary.description}</span>
                <Button variant="ghost" size="sm" onClick={() => { setConfirm({ kind: 'library', library: selectedLibrary }) }}>
                  {t('deleteLibrary')}
                </Button>
              </div>
            )}
            {visible.length === 0
              ? (
                <div className={css.empty}>
                  <p>{query === '' && type === 'all' ? t('emptyDocuments') : t('emptyFiltered')}</p>
                  {query !== '' || type !== 'all'
                    ? <Button variant="outline" onClick={() => { setQuery(''); setType('all') }}>{t('clearFilters')}</Button>
                    : undefined}
                </div>
              )
              : (
                <ul className={css.list}>
                  {visible.map(document => (
                    <li key={document.id} className={css.row}>
                      <button type="button" className={css.rowMain} onClick={() => { setDetail(document) }}>
                        <span className={css.typeBadge}>{document.type}</span>
                        <span className={css.rowText}>
                          <span className={css.rowName}>{document.name}</span>
                          <span className={css.rowMeta}>
                            {sizeLabel(t, document.sizeBytes)} · {statusLabel(t, document.indexStatus)}
                            {document.libraryId === libraryId || libraryId !== undefined ? '' : ` · ${libraries.find(library => library.id === document.libraryId)?.name ?? ''}`}
                          </span>
                        </span>
                      </button>
                      <Button variant="ghost" size="sm" onClick={() => { setConfirm({ kind: 'document', document }) }}>
                        {t('deleteDocument')}
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
          </>
        )}

      <Modal
        open={createOpen}
        onClose={() => { setCreateOpen(false) }}
        title={t('createTitle')}
        closeLabel={t('closeLabel')}
        footer={(
          <>
            <Button variant="ghost" onClick={() => { setCreateOpen(false) }}>{t('createCancel')}</Button>
            <Button variant="primary" disabled={busy} onClick={() => { void submitLibrary() }}>{t('createConfirm')}</Button>
          </>
        )}
      >
        <label className={css.field}>
          <span>{t('createNameLabel')}</span>
          <Input value={createName} placeholder={t('createNamePlaceholder')} onChange={(event) => { setCreateName(event.target.value) }} />
        </label>
        <label className={css.field}>
          <span>{t('createDescriptionLabel')}</span>
          <Input value={createDescription} placeholder={t('createDescriptionPlaceholder')} onChange={(event) => { setCreateDescription(event.target.value) }} />
        </label>
      </Modal>

      <Modal
        open={addOpen}
        onClose={() => { setAddOpen(false) }}
        title={t('addTitle')}
        closeLabel={t('closeLabel')}
        footer={(
          <>
            <Button variant="ghost" onClick={() => { setAddOpen(false) }}>{t('addCancel')}</Button>
            <Button variant="primary" disabled={busy} onClick={() => { void submitDocument() }}>
              {busy ? t('adding') : t('addConfirm')}
            </Button>
          </>
        )}
      >
        <label className={css.field}>
          <span>{t('addFileLabel')}</span>
          <input
            type="file"
            accept=".pdf,.docx,.xlsx,.md,.txt"
            onChange={(event: ChangeEvent<HTMLInputElement>) => { setAddFile(event.target.files?.[0]) }}
          />
          <span className={css.hint}>{t('addFileHint')}</span>
        </label>
        <label className={css.field}>
          <span>{t('addDescriptionLabel')}</span>
          <Input value={addDescription} onChange={(event) => { setAddDescription(event.target.value) }} />
        </label>
      </Modal>

      <Modal
        open={detail !== undefined}
        onClose={() => { setDetail(undefined) }}
        title={t('detailTitle')}
        closeLabel={t('closeLabel')}
      >
        {detail !== undefined && (
          <dl className={css.details}>
            <dt>{t('detailName')}</dt><dd>{detail.name}</dd>
            <dt>{t('detailType')}</dt><dd>{detail.type}</dd>
            <dt>{t('detailSize')}</dt><dd>{sizeLabel(t, detail.sizeBytes)}</dd>
            <dt>{t('detailIndex')}</dt><dd>{statusLabel(t, detail.indexStatus)}</dd>
            <dt>{t('detailDescription')}</dt><dd>{detail.description}</dd>
          </dl>
        )}
      </Modal>

      <Modal
        open={confirm !== undefined}
        onClose={() => { setConfirm(undefined) }}
        title={confirm?.kind === 'library' ? t('deleteLibraryTitle') : t('deleteDocumentTitle')}
        closeLabel={t('closeLabel')}
        tone="warning"
        footer={(
          <>
            <Button variant="ghost" onClick={() => { setConfirm(undefined) }}>{t('deleteCancel')}</Button>
            <Button variant="primary" disabled={busy} onClick={() => { void confirmDelete() }}>{t('deleteConfirm')}</Button>
          </>
        )}
      >
        <p>
          {confirm === undefined
            ? ''
            : confirm.kind === 'library'
              ? interpolate(t('deleteLibraryConfirm'), { name: confirm.library.name })
              : interpolate(t('deleteDocumentConfirm'), { name: confirm.document.name })}
        </p>
      </Modal>

      {toast !== undefined && <Toast text={toast} onDone={() => { setToast(undefined) }} />}
    </section>
  )
}

/** Re-export the dictionary key type so the mount and tests share one namespace name. */
export type { KnowledgeLocalKey }
