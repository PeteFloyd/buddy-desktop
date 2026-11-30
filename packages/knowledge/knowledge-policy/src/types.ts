export interface PolicySourceView {
  readonly ok: boolean
  /** Verbatim original text, present only for a real passage. */
  readonly content?: string
  /** Pages the library reported; empty when it reported none. */
  readonly pages?: readonly number[]
  /** Message for a refusal or an outage; the ticket fixes the refusal wording. */
  readonly message?: string
  readonly denied?: boolean
}
