import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildAskUserQuestionArgs, buildUploadedAttachmentPrompt, defaultAttachmentRoots, extractInboundAttachments,
  extractPendingChoiceGroups, formatByteSize, formatExternalUserMessage, formatMuseExtras,
  hasHatchWidgetMarker, stripHatchWidgetMarkers,
  classifyUrgency, resolveChoiceReply, extractReplyQuote,
} from '../core/media-format.mjs'

test('urgency priority: approvals, explicit markers, fallback keywords, normal', () => {
  assert.deepEqual(classifyUrgency('[URGENT] 故障', { isApproval: true }), { urgent: true, reason: 'approval' })
  assert.deepEqual(classifyUrgency('', { isApproval: true }), { urgent: true, reason: 'approval' })
  for (const marker of ['[uRgEnT]', '[急]', '[紧急]', '[p0]', '[ALERT]']) {
    assert.deepEqual(classifyUrgency('正文 ' + marker + ' 告警'), { urgent: true, reason: 'marker' })
  }
  for (const word of ['紧急', '告警', '故障', '宕机', '异常中断', '立刻处理', '立即处理', '余额不足', '过期提醒',
    'URGENT', 'Critical', 'Action Required']) {
    assert.deepEqual(classifyUrgency('注意：' + word), { urgent: true, reason: 'keyword' })
  }
  for (const text of [undefined, '', '[P1] 不急', 'ALERT', '今天记得拿快递']) {
    assert.deepEqual(classifyUrgency(text, { isApproval: 1 }), { urgent: false, reason: 'normal' })
  }
})

test('number-only choice replies map to one-based options and carry the original message ID', () => {
  const clock = { now: () => 500 }
  const state = { options: ['确定', '取消'], messageId: 'msg-1', at: 100 }
  for (const [index, strings] of [[1, ['1', '#1', '选1', '选择 1 项', '  1号  ']], [2, ['2', '选 2', '第2个', ' 第 2 项\n']]]) {
    for (const text of strings) {
      assert.deepEqual(resolveChoiceReply(text, state, clock), {
        matched: true, index, optionText: state.options[index - 1], messageId: 'msg-1',
      })
    }
  }
  const options = Array.from({ length: 100 }, (_, i) => String(i + 1))
  assert.deepEqual(resolveChoiceReply('99', { options, at: 0 }, clock), {
    matched: true, index: 99, optionText: '99', messageId: null,
  })
  assert.deepEqual(resolveChoiceReply('100', { options, at: 0 }, clock), { matched: false })
})

test('choice mapping rejects stale, absent, out-of-range and non-numeric replies', () => {
  const state = { options: ['甲', '乙'], at: 1000 }
  const clock = { now: () => 1010 }
  for (const text of ['', '0', '01', '3', '-1', '1.0', '# 1', '选1吧', '我选2', '1\n2', '甲', '二']) {
    assert.deepEqual(resolveChoiceReply(text, state, clock), { matched: false }, text)
  }
  for (const invalid of [null, {}, { options: [], at: 1000 }, { options: ['甲'] }, { options: '甲', at: 1000 }]) {
    assert.deepEqual(resolveChoiceReply('1', invalid, clock), { matched: false })
  }
  assert.equal(resolveChoiceReply('1', state, { ...clock, ttlMs: 11 }).matched, true)
  assert.deepEqual(resolveChoiceReply('1', state, { ...clock, ttlMs: 10 }), { matched: false })
  assert.equal(resolveChoiceReply('1', state, { now: () => state.at + 899999 }).matched, true)
  assert.deepEqual(resolveChoiceReply('1', state, { now: () => state.at + 900001 }), { matched: false })
})

test('only strip a leading contiguous Markdown quote with at least two characters and a reply', () => {
  assert.deepEqual(extractReplyQuote('> 早安\n收到'), { quote: '早安', body: '收到' })
  assert.deepEqual(extractReplyQuote('> 第一行\r\n>第二行\r\n\r\n回复\r\n下一行'), {
    quote: '第一行\n第二行', body: '回复\n下一行',
  })
  assert.deepEqual(extractReplyQuote('> 上文\n>\n> 下文\n\n正文\n> 更多'), {
    quote: '上文\n\n下文', body: '正文\n> 更多',
  })
  for (const body of ['', '不是引用\n> 示例', '> 一\n正文', '> 🐟\n回复', '> \n回复', '> 只有引用', '> 只有引用\r\n\r\n  ']) {
    assert.deepEqual(extractReplyQuote(body), { quote: null, body })
  }
})

const fixture = fileURLToPath(import.meta.url)
const root = path.dirname(fixture)
const local = { allowedRoots: [root] }
const marker = (file, mime = 'text/plain', name = '报告 A.txt') =>
  `[Attachment saved: "${name}" (${mime}, 0.1 MB) from the user is at ${file}. Read this file if needed.]`
const inline = (bytes, mime = 'image/png') => `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`

test('cards are quoted; only valid HTTPS links and safe fallbacks are rendered', () => {
  assert.equal(formatMuseExtras({}), '')
  assert.equal(formatMuseExtras({ choices: [] }), '')
  const card = { kind: 'report', title: '结果', subtitle: '共两项', status: '完成', url: 'https://example.org/result' }
  const block = formatMuseExtras({ card })
  assert.ok(block.split('\n').every(line => line.startsWith('> ')))
  for (const text of ['结果', '共两项', '完成', '[打开链接](https://example.org/result)']) assert.ok(block.includes(text))
  for (const url of ['javascript:alert(1)', 'https://', 'http://example.org', 'https://bad host', 'file:///etc']) {
    const fallback = formatMuseExtras({ card: { ...card, url } })
    assert.ok(fallback.includes('[在 Muse 中查看](https://muse.ai)'))
    assert.ok(!fallback.includes('[打开链接]'))
  }
  assert.equal(formatMuseExtras({ card: { kind: '提醒' } }, { museWebUrl: 'http://example.org' }), '> **提醒**')
  assert.match(formatMuseExtras({ card: { title: '标题' } }, { museWebUrl: 'https://example.org/muse' }), /在 Muse 中查看\]\(https:\/\/example.org\/muse\)/)
})

test('all choice groups keep their own numbering and selection alongside the card', () => {
  const text = formatMuseExtras({ card: { title: '请确认' }, choices: [
    { id: 'a', options: ['蓝色', '绿色'] }, { id: 'b', options: ['是', '否'], selected: '否' },
    { id: 'c', options: [], selected: '已完成' }, { id: 'd', options: [] },
  ] })
  assert.ok(text.includes('**可选操作**（直接回复数字序号或选项内容即可）：\n1. 蓝色\n2. 绿色'))
  assert.ok(text.includes('（已选：否）：\n1. 是\n2. 否'))
  assert.ok(text.includes('（已选：已完成）'))
  assert.ok(text.indexOf('请确认') < text.indexOf('蓝色'))
  const cardOnly = formatMuseExtras({ card: { title: '请确认' }, choices: [
    { id: 'a', options: ['蓝色', '绿色'] }, { id: 'b', options: ['是', '否'], selected: '否' },
  ] }, { includePendingChoices: false })
  assert.ok(cardOnly.includes('请确认') && cardOnly.includes('（已选：否）'))
  assert.doesNotMatch(cardOnly, /直接回复数字序号|1\. 蓝色/)
})

test('extractPendingChoiceGroups and buildAskUserQuestionArgs honor schema bounds and dedupe options', () => {
  const groups = extractPendingChoiceGroups([
    { id: 'done', options: ['甲'], selected: '甲' },
    { id: 'g1', options: ['  第一项\n', '第一项', '', '第二项'] },
  ])
  assert.deepEqual(groups, [{ id: 'g1', options: ['第一项', '第二项'] }])
  assert.deepEqual(buildAskUserQuestionArgs(groups), {
    questions: [{
      header: 'Muse 选项',
      question: '请选择下一步操作',
      multiSelect: false,
      options: [{ label: '第一项' }, { label: '第二项' }],
    }],
  })
  const two = buildAskUserQuestionArgs([{ options: ['A'] }, { options: ['B'] }])
  assert.deepEqual(two.questions.map(q => q.header), ['选项 1', '选项 2'])
  assert.equal(buildAskUserQuestionArgs([]), null)
  assert.equal(buildAskUserQuestionArgs(Array.from({ length: 5 }, (_, i) => ({ options: [`选项${i}`] }))), null)
})

test('formatByteSize and formatExternalUserMessage render readable sizes, multi-message merges and placeholders', () => {
  assert.equal(formatByteSize(0), '0 B')
  assert.equal(formatByteSize(512), '512 B')
  assert.equal(formatByteSize(2048), '2.0 KB')
  assert.equal(formatByteSize(1258291), '1.2 MB')
  assert.equal(formatByteSize(-1), '')
  const merged = formatExternalUserMessage([
    { text: '第一条' },
    { text: '第二条', files: [{ label: '[截图].png', mime: 'image/png', byte_len: 1258291 }] },
  ], { museWebUrl: 'https://muse.ai' })
  assert.equal(merged, '第一条\n\n第二条\n[附件：截图.png · image/png · 1.2 MB，在 Muse 端查看](https://muse.ai)')
  assert.equal(formatExternalUserMessage([{ text: '' }]), '[你在 Muse 端发送了一条消息]')
})

test('Alma roots use the requested platform even on a different host', () => {
  const env = { APPDATA: 'C:\\User Name\\Roaming', LOCALAPPDATA: 'D:\\Local' }
  assert.deepEqual(defaultAttachmentRoots({ platform: 'win32', env }), [
    'C:\\User Name\\Roaming\\alma\\attachments', 'D:\\Local\\alma\\attachments',
  ])
  assert.deepEqual(defaultAttachmentRoots({ platform: 'win32', env: {} }), [])
  assert.deepEqual(defaultAttachmentRoots({ platform: 'darwin', home: '/fake' }), ['/fake/Library/Application Support/alma/attachments'])
  assert.deepEqual(defaultAttachmentRoots({ platform: 'linux', home: '/fake' }), ['/fake/.config/alma/attachments'])
})

test('three inline shapes, MIME-based names, byte limits, duplicate bytes and no remote fetch', async () => {
  const content = [
    { type: 'image_url', image_url: { url: inline('ab') } },
    { type: 'image_url', url: inline('cd', 'image/jpeg') },
    { type: 'input_image', image_url: inline('猫', 'image/webp') },
    { type: 'input_image', image_url: inline('ab') },
    { type: 'image_url', url: 'https://example.invalid/image.png' },
    { type: 'text', text: inline('ignored') },
    { type: 'input_image', image_url: inline('abcd') },
    { type: 'image_url', url: 'data:image/png;base64,not_valid!' },
  ]
  const { attachments, warnings } = await extractInboundAttachments({ content }, '', { ...local, maxBytes: 3 })
  assert.deepEqual(attachments, [
    { filename: 'image-1.png', mimeType: 'image/png', dataBase64: 'YWI=', byteLength: 2, kind: 'image', source: 'data_url' },
    { filename: 'image-2.jpg', mimeType: 'image/jpeg', dataBase64: 'Y2Q=', byteLength: 2, kind: 'image', source: 'data_url' },
    { filename: 'image-3.webp', mimeType: 'image/webp', dataBase64: '54yr', byteLength: 3, kind: 'image', source: 'data_url' },
  ])
  assert.equal(warnings.length, 2)
  assert.match(warnings[0], /大小/)
})

test('markers with spaces, punctuation and native separators read only canonical local files', async t => {
  const bytes = await fs.readFile(fixture)
  const alias = path.join(root, 'directory A', '报告 final.v1.txt')
  // Simulate an in-root link without requiring Windows symlink privileges or extra fixtures.
  const realpath = fs.realpath.bind(fs)
  t.mock.method(fs, 'realpath', file => realpath(file === alias ? fixture : file))
  const raw = ['帮我看看', marker(alias), marker(fixture), '其他说明'].join('\r\n')
  const result = await extractInboundAttachments({}, raw, { ...local, maxBytes: bytes.length })
  assert.deepEqual(result.warnings, [])
  assert.deepEqual(result.attachments, [{
    filename: '报告 A.txt', mimeType: 'text/plain', dataBase64: bytes.toString('base64'), byteLength: bytes.length,
    kind: 'file', source: 'local_file',
  }])
})

test('lexical escapes, sibling prefixes, outside realpath, non-files and excessive size fail closed', async t => {
  const outside = path.resolve(root, '../core/media-format.mjs')
  const escape = path.join(root, 'outside link', 'item.txt')
  const realpath = fs.realpath.bind(fs)
  t.mock.method(fs, 'realpath', file => realpath(file === escape ? outside : file))
  const opened = t.mock.method(fs, 'open')
  const paths = [outside, `${root}${path.sep}..${path.sep}core${path.sep}media-format.mjs`,
    `${root}-sibling${path.sep}item.txt`, 'relative.txt', root, escape, path.join(root, 'absent-file'), fixture]
  const { attachments, warnings } = await extractInboundAttachments({}, paths.map(file => marker(file)).join('\n'), { ...local, maxBytes: 1 })
  assert.deepEqual(attachments, [])
  assert.equal(warnings.length, paths.length)
  assert.ok(warnings.slice(0, 6).every(w => w.includes('允许目录')))
  assert.match(warnings.at(-1), /大小/)
  assert.equal(opened.mock.callCount(), 0)
  const directory = await extractInboundAttachments({}, marker(root), { allowedRoots: [path.dirname(root)] })
  assert.match(directory.warnings[0], /常规文件/)
  assert.deepEqual(directory.attachments, [])
})

test('inline images take precedence by MIME and length or matching SHA-256, not length alone', async () => {
  const bytes = await fs.readFile(fixture)
  const other = Buffer.alloc(bytes.length, 1)
  for (const [data, mime, count] of [[other, 'image/png', 1], [bytes, 'image/jpeg', 1], [other, 'image/jpeg', 2]]) {
    const content = [{ type: 'image_url', image_url: { url: inline(data) } }]
    const result = await extractInboundAttachments({ content }, marker(fixture, mime, 'x.jpg'), local)
    assert.equal(result.attachments.length, count)
    assert.equal(result.attachments[0].source, 'data_url')
    assert.deepEqual(result.warnings, [])
  }
})

test('native image and file prompt markers use workspace-relative paths and cloud notes', () => {
  assert.equal(buildUploadedAttachmentPrompt([]), '')
  const root = 'workspace/your_files/alma_uploads/'
  assert.equal(buildUploadedAttachmentPrompt([
    { path: `/${root}a.png`, filename: 'a.png', mimeType: 'image/png', kind: 'image' },
    { path: `${root}b.pdf`, filename: 'b.pdf', mimeType: 'application/pdf', kind: 'file' },
  ]), `[image:image/png ${root}a.png] (已上传至云端工作区: ${root}a.png)\n` +
      `[file:application/pdf ${root}b.pdf] (已上传至云端工作区: ${root}b.pdf)`)
})

test('hatch_widget marker detection and streaming-safe stripping hold back partial tags without harming normal brackets', () => {
  assert.equal(hasHatchWidgetMarker('正文\n\n[[hatch_widget:widget-abc123def456]]'), true)
  assert.equal(stripHatchWidgetMarkers('    code\n\n\n    more'), '    code\n\n\n    more')
  assert.equal(hasHatchWidgetMarker('普通 [括号] 文本'), false)

  // Streaming chunks split across the widget marker remain strictly monotonic and never leak raw syntax.
  const chunks = [
    '你先选方向。',
    '你先选方向。\n\n[',
    '你先选方向。\n\n[[hatch_',
    '你先选方向。\n\n[[hatch_widget:widget-abc',
    '你先选方向。\n\n[[hatch_widget:widget-abc123def456]',
    '你先选方向。\n\n[[hatch_widget:widget-abc123def456]]',
  ]
  for (const chunk of chunks) {
    assert.equal(stripHatchWidgetMarkers(chunk, { streaming: true }), '你先选方向。')
  }
  assert.equal(stripHatchWidgetMarkers('普通 [说明]', { streaming: true }), '普通 [说明]')
  assert.equal(stripHatchWidgetMarkers('正文\n\n[[hatch_widget:widget-1]]\n\n尾注', { streaming: false }), '正文\n\n尾注')
})
