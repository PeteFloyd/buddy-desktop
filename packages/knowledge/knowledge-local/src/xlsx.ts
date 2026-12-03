/**
 * Offline `.xlsx` → Markdown extraction.
 *
 * The pinned vector server indexes text formats only, so a spreadsheet becomes
 * one Markdown document per workbook: a heading per sheet and one tab-separated
 * line per non-empty row. The derived file lives under the library it came
 * from, which keeps the server's native `scope` filtering meaningful.
 *
 * @module @deepseek-ai/dsh-knowledge-local/xlsx
 */
import ExcelJS from 'exceljs'

/** One workbook converted to Markdown. */
export interface XlsxExtraction {
  readonly markdown: string
  readonly sheetCount: number
  readonly rowCount: number
}

/**
 * Convert workbook bytes into Markdown.
 *
 * Empty rows and empty cells are dropped, and a sheet with no content is named
 * but not emitted, so a mostly-blank workbook still yields a readable document
 * instead of thousands of tab characters.
 * @param bytes - the workbook file's exact bytes.
 * @returns the Markdown document and its size counters.
 * @throws when the bytes are not a readable workbook.
 */
export async function extractWorkbook(bytes: Uint8Array): Promise<XlsxExtraction> {
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(bytes as unknown as ArrayBuffer)
  const sections: string[] = []
  let rowCount = 0
  for (const sheet of workbook.worksheets) {
    const rows: string[] = []
    sheet.eachRow((row) => {
      // Position by column number: a gap in the middle is meaningful, because
      // the header above it names what the value in that column belongs to.
      const cells: string[] = []
      row.eachCell({ includeEmpty: false }, (cell, columnIndex) => {
        while (cells.length < columnIndex - 1) cells.push('')
        cells[columnIndex - 1] = cellText(cell)
      })
      // Only trailing empties carry no information.
      while (cells.length > 0 && cells[cells.length - 1] === '') cells.pop()
      if (cells.some(cell => cell !== '')) {
        rows.push(cells.join('\t'))
        rowCount++
      }
    })
    if (rows.length > 0) sections.push(`# ${sheet.name}\n${rows.join('\n')}`)
  }
  return {
    markdown: sections.length === 0 ? '' : `${sections.join('\n\n')}\n`,
    sheetCount: workbook.worksheets.length,
    rowCount,
  }
}

/**
 * One cell's display text.
 *
 * Formulas contribute their cached result, never the formula string: a formula
 * the file never calculated would give the index nothing to search.
 * @param cell - the workbook cell.
 * @returns trimmed display text.
 */
function cellText(cell: ExcelJS.Cell): string {
  const value = cell.value
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'object') {
    if ('result' in value && value.result !== undefined && value.result !== null) return String(value.result)
    if ('text' in value && typeof value.text === 'string') return value.text.trim()
    if ('richText' in value && Array.isArray(value.richText)) {
      return value.richText.map(part => part.text).join('').trim()
    }
    if ('hyperlink' in value && typeof value.hyperlink === 'string') return value.hyperlink
  }
  return String(value).trim()
}
