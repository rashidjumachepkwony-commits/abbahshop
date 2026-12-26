const fs = require('node:fs')
const XLSX = require('xlsx')

function parseCsvRecords(text) {
  const rows = []
  let row = []
  let value = ''
  let quoted = false
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]
    if (character === '"') {
      if (quoted && text[index + 1] === '"') {
        value += '"'
        index += 1
      } else {
        quoted = !quoted
      }
    } else if (character === ',' && !quoted) {
      row.push(value)
      value = ''
    } else if ((character === '\n' || character === '\r') && !quoted) {
      if (character === '\r' && text[index + 1] === '\n') index += 1
      row.push(value)
      if (row.some((cell) => cell.trim())) rows.push(row)
      row = []
      value = ''
    } else {
      value += character
    }
  }
  if (quoted) throw new Error('CSV file contains an unclosed quoted field.')
  if (value.length || row.length) {
    row.push(value)
    if (row.some((cell) => cell.trim())) rows.push(row)
  }
  if (rows.length < 2) throw new Error('CSV file must contain a header and at least one product row.')
  const headers = rows[0].map((header) => header.trim())
  if (headers.some((header) => !header)) throw new Error('CSV file contains an empty column header.')
  return rows.slice(1).map((cells) => Object.fromEntries(headers.map((header, index) => [header, cells[index] ?? ''])))
}

function readProductImportFile(filePath) {
  if (fs.statSync(filePath).size > 25 * 1024 * 1024) throw new Error('Choose an import file smaller than 25 MB.')
  if (/\.csv$/i.test(filePath)) {
    const text = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
    const records = parseCsvRecords(text)
    if (records.length > 10000) throw new Error('Import up to 10,000 rows at a time.')
    return records
  }
  if (!/\.(?:xlsx|xls)$/i.test(filePath)) throw new Error('Choose a CSV or Excel .xls/.xlsx file.')
  const workbook = XLSX.readFile(filePath, { raw: false })
  if (!workbook.SheetNames.length) throw new Error('The Excel file has no worksheets.')
  const sheet = workbook.Sheets[workbook.SheetNames[0]]
  const records = XLSX.utils.sheet_to_json(sheet, { defval: '', raw: false })
  if (records.length > 10000) throw new Error('Import up to 10,000 rows at a time.')
  if (!records.length) throw new Error('Excel worksheet must contain a header and at least one product row.')
  return records
}

module.exports = { readProductImportFile }
