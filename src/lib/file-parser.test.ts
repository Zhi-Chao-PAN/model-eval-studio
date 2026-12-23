import { test } from 'node:test'
import assert from 'node:assert/strict'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import { buildFilePreview, parseFile, parseZip } from './file-parser'

test('a multi-sheet XLSX retains zeros, order, Unicode and escaped preview text', async () => {
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('初评')
  sheet.addRow(['编号', '评分', '备注'])
  sheet.addRow(['A', 0, '<待复核>'])
  workbook.addWorksheet('修订').addRow(['A', 7.5])
  const bytes = Buffer.from(await workbook.xlsx.writeBuffer())
  const text = await parseFile(bytes, 'scores.xlsx', '')
  assert.equal(text, '## Sheet: 初评\n\n编号 | 评分 | 备注\nA | 0 | <待复核>\n\n## Sheet: 修订\n\nA | 7.5')
  const preview = await buildFilePreview(bytes, 'scores.xlsx', '', text)
  assert.ok(preview?.html)
  assert.equal(preview.renderMode, 'structured-table')
  assert.match(preview.html, /&lt;待复核&gt;/)
})

test('DOCX extraction uses the original paragraphs for text and preview', async () => {
  const doc = new JSZip()
  doc.file('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
  doc.file('word/document.xml', '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>初评 &amp; 修订</w:t></w:r></w:p></w:body></w:document>')
  const bytes = await doc.generateAsync({ type: 'nodebuffer' })
  const preview = await buildFilePreview(bytes, 'review.docx', '')
  assert.ok(preview?.text && preview.html)
  assert.equal(preview.text.trim(), '初评 & 修订')
  assert.match(preview.html, /初评 &amp; 修订/)
})

test('malformed standalone spreadsheets fail, while a ZIP still yields its readable slides', async () => {
  const broken = Buffer.from('incomplete spreadsheet')
  await assert.rejects(parseFile(broken, 'broken.xlsx', ''))
  const slides = new JSZip()
  slides.file('ppt/slides/slide10.xml', '<a:t>检查最终报告</a:t>')
  slides.file('ppt/slides/slide2.xml', '<a:t>读取原始输入</a:t>')
  const zip = new JSZip()
  zip.file('broken.xlsx', broken)
  zip.file('slides.pptx', await slides.generateAsync({ type: 'nodebuffer' }))
  const parsed = await parseZip(await zip.generateAsync({ type: 'nodebuffer' }))
  assert.deepEqual(parsed.files, [{ name: 'slides.pptx', text: '## Slide 2\n读取原始输入\n\n## Slide 10\n检查最终报告' }])
})
