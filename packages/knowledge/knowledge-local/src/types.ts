/**
 * Frozen cross-module contract for the Shanqiao Personal Knowledge Base plugin
 * (`@deepseek-ai/dsh-knowledge-local`, backed by `mcp-local-rag@0.23.3`).
 */

/** Supported personal knowledge base document types. */
export type KnowledgeDocType = 'PDF' | 'DOCX' | 'XLSX' | 'MD' | 'TXT'

/** Icon key for one personal knowledge library card. */
export type KnowledgeLibraryIcon = 'knowledge' | 'file' | 'folder'

/** Indexing lifecycle status for one stored personal document. */
export type KnowledgeIndexStatus = 'ready' | 'indexing' | 'pending_runtime' | 'failed'

/** One user-managed personal knowledge library (mapped to a subdirectory under the account root). */
export interface KnowledgeLibraryRecord {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly icon: KnowledgeLibraryIcon
  readonly createdAt: string
  readonly updatedAt: string
  readonly documentCount: number
}

/** One stored document inside a personal knowledge library. */
export interface KnowledgeDocumentRecord {
  readonly id: string
  readonly libraryId: string
  readonly name: string
  readonly fileName: string
  readonly filePath: string
  /** Optional derived Markdown file indexed for `.xlsx` spreadsheets. */
  readonly extractedPath?: string
  readonly type: KnowledgeDocType
  readonly sizeBytes: number
  readonly description: string
  readonly tags: readonly string[]
  readonly indexStatus: KnowledgeIndexStatus
  readonly indexError?: string
  readonly createdAt: string
  readonly updatedAt: string
}

/** Snapshot rendered by the Personal Knowledge Base panel for the active account. */
export interface KnowledgeWorkspaceSnapshot {
  readonly signedIn: boolean
  readonly libraries: readonly KnowledgeLibraryRecord[]
  readonly documents: readonly KnowledgeDocumentRecord[]
  readonly runtimePrepared: boolean
}

/** Input to create a new personal knowledge library. */
export interface CreateKnowledgeLibraryInput {
  readonly name: string
  readonly description?: string
  readonly icon?: KnowledgeLibraryIcon
}

/** Input to ingest a local file by filesystem path. */
export interface AddKnowledgeDocumentByPathInput {
  readonly libraryId: string
  readonly sourcePath: string
  readonly name?: string
  readonly description?: string
  readonly tags?: readonly string[]
}

/** Input to ingest a local file uploaded from the client file picker (`<input type="file">`). */
export interface AddKnowledgeDocumentUploadInput {
  readonly libraryId: string
  readonly fileName: string
  readonly contentBase64: string
  readonly name?: string
  readonly description?: string
  readonly tags?: readonly string[]
}

/** Structured error codes returned by Personal Knowledge Base mutations. */
export type KnowledgeMutationErrorCode =
  | 'NOT_SIGNED_IN'
  | 'STALE_ACCOUNT'
  | 'INVALID_INPUT'
  | 'UNSUPPORTED_TYPE'
  | 'FILE_NOT_FOUND'
  | 'FILE_TOO_LARGE'
  | 'LIBRARY_NOT_FOUND'
  | 'DOCUMENT_NOT_FOUND'
  | 'IO_ERROR'

/** Result of creating a personal knowledge library. */
export type KnowledgeLibraryResult =
  | { readonly ok: true; readonly library: KnowledgeLibraryRecord }
  | { readonly ok: false; readonly code: KnowledgeMutationErrorCode; readonly message: string }

/** Result of adding a document to a personal knowledge library. */
export type KnowledgeDocumentResult =
  | { readonly ok: true; readonly document: KnowledgeDocumentRecord }
  | { readonly ok: false; readonly code: KnowledgeMutationErrorCode; readonly message: string }

/** Result of deleting a document or library. */
export type KnowledgeDeleteResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: KnowledgeMutationErrorCode; readonly message: string }
