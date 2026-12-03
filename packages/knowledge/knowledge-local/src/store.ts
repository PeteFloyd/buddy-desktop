/**
 * On-disk state of one employee's personal knowledge libraries.
 *
 * The manifest is the fast path the page reads: creating a library, listing
 * documents, or renaming one never waits for the 1.14 GB vector runtime. The
 * index itself belongs to the pinned server; this module only owns the files
 * the employee added and the metadata around them.
 *
 * @module @deepseek-ai/dsh-knowledge-local/store
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import type {
  KnowledgeDocumentRecord, KnowledgeDocType, KnowledgeLibraryRecord,
} from './types.ts'

/** The manifest file name inside one account's library root. */
export const MANIFEST_NAME = 'manifest.json'

/** Derived Markdown directory inside one library. */
export const EXTRACTED_DIR = '.extracted'

/** One account's stored libraries and documents. */
export interface KnowledgeManifest {
  libraries: KnowledgeLibraryRecord[]
  documents: KnowledgeDocumentRecord[]
}

/** Absolute locations of one account's data. */
export interface AccountLayout {
  /** `~/.shanqiao/data/knowledge-local/libraries/<accountKey>`. */
  readonly librariesRoot: string
  /** `~/.shanqiao/state/knowledge-local/index/<accountKey>-libraries`. */
  readonly indexRoot: string
}

/** Supported document types, in the order the page lists them. */
export const DOC_TYPES: readonly KnowledgeDocType[] = ['PDF', 'DOCX', 'XLSX', 'MD', 'TXT']

/**
 * Derive the account key. The digest prefix is stable across processes, and the
 * raw employee id never becomes a directory name.
 * @param userId - signed-in employee id.
 * @returns 32 hexadecimal characters.
 */
export function accountKey(userId: string): string {
  return createHash('sha256').update(userId).digest('hex').slice(0, 32)
}

/**
 * Absolute locations for one account, fixed under Shanqiao's home. The same
 * paths serve a blank home session, so no workspace has to be open first.
 * @param userId - signed-in employee id.
 * @returns the account's roots.
 */
export function accountLayout(userId: string): AccountLayout {
  const key = accountKey(userId)
  return {
    librariesRoot: dshPath('data', 'knowledge-local', 'libraries', key),
    indexRoot: dshPath('state', 'knowledge-local', 'index', `${key}-libraries`),
  }
}

/**
 * The document type of one file name.
 * @param fileName - original file name.
 * @returns the supported type, or undefined for anything else.
 */
export function docTypeOf(fileName: string): KnowledgeDocType | undefined {
  const dot = fileName.lastIndexOf('.')
  if (dot <= 0) return undefined
  const extension = fileName.slice(dot + 1).toLowerCase()
  if (extension === 'pdf') return 'PDF'
  if (extension === 'docx') return 'DOCX'
  if (extension === 'xlsx') return 'XLSX'
  if (extension === 'md') return 'MD'
  if (extension === 'txt') return 'TXT'
  return undefined
}

/**
 * Reject a name that would escape its library directory.
 * @param name - candidate file name.
 * @returns whether the name is a single, non-empty path segment.
 */
export function safeFileName(name: string): boolean {
  return name !== '' && name !== '.' && name !== '..'
    && !name.includes('/') && !name.includes('\\') && !name.includes('\0')
}

/** One account's manifest file. */
export function manifestPath(layout: AccountLayout): string {
  return join(layout.librariesRoot, MANIFEST_NAME)
}

/**
 * Read one account's manifest, tolerating absence and unreadable content.
 *
 * A damaged manifest is reported as empty rather than throwing: the employee's
 * files are still on disk, and refusing to open the page would hide them.
 * @param layout - account roots.
 * @returns the parsed manifest.
 */
export async function readManifest(layout: AccountLayout): Promise<KnowledgeManifest> {
  let source: string
  try {
    source = await readFile(manifestPath(layout), 'utf8')
  } catch {
    return { libraries: [], documents: [] }
  }
  try {
    const parsed: unknown = JSON.parse(source)
    if (typeof parsed !== 'object' || parsed === null) return { libraries: [], documents: [] }
    const value = parsed as Partial<KnowledgeManifest>
    return {
      libraries: Array.isArray(value.libraries) ? value.libraries : [],
      documents: Array.isArray(value.documents) ? value.documents : [],
    }
  } catch {
    return { libraries: [], documents: [] }
  }
}

/**
 * Write one account's manifest atomically.
 * @param layout - account roots.
 * @param manifest - complete state to persist.
 */
export async function writeManifest(layout: AccountLayout, manifest: KnowledgeManifest): Promise<void> {
  await mkdir(layout.librariesRoot, { recursive: true })
  const target = manifestPath(layout)
  const staging = `${target}.tmp`
  await writeFile(staging, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  await rename(staging, target)
}

/** Absolute directory of one library. */
export function libraryDir(layout: AccountLayout, libraryId: string): string {
  return join(layout.librariesRoot, libraryId)
}

/** Absolute path of one stored original file. */
export function documentPath(layout: AccountLayout, libraryId: string, fileName: string): string {
  return join(libraryDir(layout, libraryId), fileName)
}

/**
 * Absolute path of one workbook's derived Markdown.
 *
 * The original file name rides along so a citation can be mapped back to the
 * workbook without a manifest lookup in the renderer.
 * @param layout - account roots.
 * @param libraryId - owning library.
 * @param documentId - document record id.
 * @param fileName - original stored file name.
 * @returns the derived Markdown path.
 */
export function extractedPath(
  layout: AccountLayout,
  libraryId: string,
  documentId: string,
  fileName: string,
): string {
  return join(libraryDir(layout, libraryId), EXTRACTED_DIR, `${documentId}__${fileName}.md`)
}

/**
 * Remove one library's whole directory.
 * @param layout - account roots.
 * @param libraryId - library to remove.
 */
export async function removeLibraryDir(layout: AccountLayout, libraryId: string): Promise<void> {
  await rm(libraryDir(layout, libraryId), { recursive: true, force: true })
}

/**
 * Remove one original file and, when present, its derived Markdown.
 * @param document - record naming the files.
 */
export async function removeDocumentFiles(
  document: KnowledgeDocumentRecord,
): Promise<void> {
  await rm(document.filePath, { force: true })
  if (document.extractedPath !== undefined) await rm(document.extractedPath, { force: true })
}
