import { createHash } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function classifyUrgency(text = '', { isApproval = false } = {}) {
  if (isApproval === true) return { urgent: true, reason: 'approval' };
  if (/\[(?:URGENT|急|紧急|P0|ALERT)\]/i.test(text)) return { urgent: true, reason: 'marker' };
  if (/(?:紧急|告警|故障|宕机|异常中断|立刻处理|立即处理|余额不足|过期提醒|urgent|critical|action required)/i.test(text)) {
    return { urgent: true, reason: 'keyword' };
  }
  return { urgent: false, reason: 'normal' };
}

export function resolveChoiceReply(text = '', choiceState = null, { now = Date.now, ttlMs = 15 * 60 * 1000 } = {}) {
  const { options, at, messageId = null } = choiceState ?? {};
  if (!Array.isArray(options) || !options.length || !Number.isFinite(at) || now() - at >= ttlMs) {
    return { matched: false };
  }
  const match = /^\s*(?:#|选\s*|选择\s*|第\s*)?([1-9]\d?)\s*(?:个|项|号)?\s*$/.exec(text);
  if (!match) return { matched: false };
  const index = Number(match[1]);
  if (index > options.length || typeof options[index - 1] !== 'string') return { matched: false };
  return { matched: true, index, optionText: options[index - 1], messageId };
}

export function extractReplyQuote(text = '') {
  const original = { quote: null, body: text };
  if (typeof text !== 'string' || !/^ {0,3}>/.test(text)) return original;
  const lines = text.split(/\r\n?|\n/);
  const quoted = [];
  for (const line of lines) {
    const match = /^ {0,3}>[ \t]?(.*)$/.exec(line);
    if (!match) break;
    quoted.push(match[1]);
  }
  const quote = quoted.join('\n').trim();
  const body = lines.slice(quoted.length).join('\n').trim();
  if (!body || [...quote].length < 2) return original;
  return { quote, body };
}

function singleLine(value) {
  return typeof value === 'string' ? value.replace(/[\r\n]+/g, ' ').trim() : '';
}

const HATCH_WIDGET_RE = /[ \t]*\[\[?hatch_widget:[^\]\s]+\]\]?/g;
const HATCH_WIDGET_OPEN_PREFIXES = ['[[hatch_widget:', '[hatch_widget:'];

export function hasHatchWidgetMarker(text) {
  if (typeof text !== 'string' || !text) return false;
  return /\[\[?hatch_widget:[^\]\s]+\]\]?/.test(text);
}

function trimTrailingIncompleteWidget(text) {
  const lastOpen = text.lastIndexOf('[');
  if (lastOpen === -1) return text;
  const start = lastOpen > 0 && text[lastOpen - 1] === '[' ? lastOpen - 1 : lastOpen;
  const tail = text.slice(start);
  const isPartialPrefix = HATCH_WIDGET_OPEN_PREFIXES.some(prefix => prefix.startsWith(tail));
  const isPartialBody = /^\[\[?hatch_widget:[^\]\s]*\]?$/.test(tail);
  if (!isPartialPrefix && !isPartialBody) return text;
  // Also hold back whitespace/newlines immediately preceding a trailing widget marker.
  return text.slice(0, start).replace(/[ \t\r\n]+$/, '');
}

export function stripHatchWidgetMarkers(text, { streaming = false } = {}) {
  if (typeof text !== 'string' || !text) return '';
  let cleaned = text.replace(HATCH_WIDGET_RE, '');
  if (streaming) cleaned = trimTrailingIncompleteWidget(cleaned);
  if (cleaned !== text) cleaned = cleaned.replace(/\n{3,}/g, '\n\n');
  return streaming ? cleaned.replace(/[ \t\r\n]+$/, '') : cleaned.trimEnd();
}

function httpsLink(value) {
  if (typeof value !== 'string' || !/^https:\/\//i.test(value) || /[\s\\]/.test(value)) return '';
  try {
    const url = new URL(value);
    if (url.username || url.password || !url.hostname) return '';
    return value.replace(/\(/g, '%28').replace(/\)/g, '%29');
  } catch {
    return '';
  }
}

export function extractPendingChoiceGroups(choices) {
  if (!Array.isArray(choices)) return [];
  const groups = [];
  for (const choice of choices) {
    if (singleLine(choice?.selected)) continue;
    const raw = Array.isArray(choice?.options) ? choice.options.map(singleLine).filter(Boolean) : [];
    const options = [...new Set(raw)];
    if (options.length) groups.push({ id: choice?.id ?? null, options });
  }
  return groups;
}

export function buildAskUserQuestionArgs(choiceGroups) {
  if (!Array.isArray(choiceGroups) || !choiceGroups.length || choiceGroups.length > 4) return null;
  const questions = [];
  for (const [index, group] of choiceGroups.entries()) {
    const options = Array.isArray(group?.options) ? group.options.map(singleLine).filter(Boolean) : [];
    if (!options.length) return null;
    questions.push({
      header: choiceGroups.length === 1 ? 'Muse 选项' : `选项 ${index + 1}`,
      question: choiceGroups.length === 1 ? '请选择下一步操作' : `请选择第 ${index + 1} 组选项`,
      multiSelect: false,
      options: options.map(label => ({ label })),
    });
  }
  return { questions };
}

export function formatMuseExtras(message, { museWebUrl = 'https://muse.ai', includePendingChoices = true } = {}) {
  const sections = [];
  const card = message?.card;
  if (card && typeof card === 'object') {
    const title = singleLine(card.title) || singleLine(card.kind) || 'Muse';
    const status = singleLine(card.status);
    const lines = [`**${title}**${status ? `（${status}）` : ''}`];
    const subtitle = singleLine(card.subtitle);
    if (subtitle) lines.push(subtitle);
    const url = httpsLink(card.url);
    const fallback = httpsLink(museWebUrl);
    if (url) lines.push(`[打开链接](${url})`);
    else if (fallback) lines.push(`[在 Muse 中查看](${fallback})`);
    sections.push(lines.map(line => `> ${line}`).join('  \n'));
  }
  if (Array.isArray(message?.choices)) {
    for (const choice of message.choices) {
      const options = Array.isArray(choice?.options) ? choice.options.map(singleLine).filter(Boolean) : [];
      const selected = singleLine(choice?.selected);
      if (!options.length && !selected) continue;
      if (!selected && !includePendingChoices) continue;
      const label = selected ? `（已选：${selected}）` : '（直接回复数字序号或选项内容即可）';
      sections.push([`**可选操作**${label}：`, ...options.map((text, i) => `${i + 1}. ${text}`)].join('\n'));
    }
  }
  return sections.join('\n\n');
}

export function defaultAttachmentRoots({ env = process.env, platform = process.platform, home = os.homedir() } = {}) {
  if (platform === 'win32') {
    return [...new Set([env.APPDATA, env.LOCALAPPDATA]
      .filter(dir => dir && path.win32.isAbsolute(dir))
      .map(dir => path.win32.join(dir, 'alma', 'attachments')))];
  }
  return [path.posix.join(home, platform === 'darwin' ? 'Library/Application Support' : '.config', 'alma', 'attachments')];
}

const MIME = /^[\w.+-]+\/[\w.+-]+$/;
const EXTENSIONS = new Map([
  ['image/jpeg', 'jpg'], ['image/svg+xml', 'svg'], ['image/x-icon', 'ico'], ['image/tiff', 'tif'],
  ['application/octet-stream', 'bin'], ['text/plain', 'txt'],
]);

function isChild(root, file) {
  const relative = path.relative(root, file);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function readLocalFile(input, roots, maxBytes) {
  const denied = '附件路径不在允许目录内';
  if (!path.isAbsolute(input) || input.split(/[\\/]/).includes('..')) throw new Error(denied);
  if (process.platform === 'win32' && !/^[a-z]:[\\/][^:]+$/i.test(input)) throw new Error(denied);
  const resolved = path.resolve(input);
  const root = roots.find(dir => isChild(dir, resolved));
  if (!root) throw new Error(denied);
  const [realRoot, file] = await Promise.all([fs.realpath(root), fs.realpath(resolved)]);
  if (!isChild(realRoot, file)) throw new Error(denied);
  const stat = await fs.stat(file);
  if (!stat.isFile()) throw new Error('附件不是常规文件');
  if (stat.size > maxBytes) throw new Error('附件超出大小限制');
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || stat.dev !== opened.dev || stat.ino !== opened.ino) throw new Error(denied);
    if (opened.size > maxBytes) throw new Error('附件超出大小限制');
    // Bound the read even if the file grows after stat().
    const buffer = Buffer.alloc(opened.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > maxBytes) throw new Error('附件超出大小限制');
    if (length !== opened.size) throw new Error('读取时附件发生变化');
    return buffer.subarray(0, length);
  } finally {
    await handle.close();
  }
}

export async function extractInboundAttachments(userMessage, rawText = '', { allowedRoots, maxBytes = 20 * 1024 * 1024 } = {}) {
  const attachments = [];
  const warnings = [];
  const roots = (allowedRoots ?? defaultAttachmentRoots()).filter(dir => typeof dir === 'string' && path.isAbsolute(dir))
    .map(dir => path.resolve(dir));
  const hashes = new Set();
  const inlineImages = new Set();
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError('Invalid maxBytes');

  function add(filename, mimeType, bytes, source) {
    const kind = mimeType.startsWith('image/') ? 'image' : 'file';
    const signature = `${mimeType}:${bytes.length}`;
    if (source === 'local_file' && inlineImages.has(signature)) return;
    const hash = createHash('sha256').update(bytes).digest('hex');
    if (hashes.has(hash)) return;
    hashes.add(hash);
    if (source === 'data_url' && kind === 'image') inlineImages.add(signature);
    attachments.push({ filename, mimeType, dataBase64: bytes.toString('base64'), byteLength: bytes.length, kind, source });
  }

  for (const part of Array.isArray(userMessage?.content) ? userMessage.content : []) {
    if (part?.type !== 'image_url' && part?.type !== 'input_image') continue;
    const url = part.image_url?.url ?? (typeof part.image_url === 'string' ? part.image_url : part.url);
    if (typeof url !== 'string' || !/^data:/i.test(url)) continue;
    const header = /^data:([\w.+-]+\/[\w.+-]+);base64,/i.exec(url);
    const encoded = header && url.slice(header[0].length);
    if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length % 4 === 1 ||
        (encoded.includes('=') && encoded.length % 4 !== 0)) {
      warnings.push('跳过格式无效的 data URL 附件');
      continue;
    }
    if (Buffer.byteLength(encoded, 'base64') > maxBytes) {
      warnings.push('内嵌附件超出大小限制');
      continue;
    }
    const mimeType = header[1].toLowerCase();
    const ext = EXTENSIONS.get(mimeType) ?? mimeType.split('/')[1].replace(/[^a-z0-9]/g, '').slice(0, 12);
    add(`image-${attachments.length + 1}.${ext || 'bin'}`, mimeType, Buffer.from(encoded, 'base64'), 'data_url');
  }

  const marker = /\[Attachment saved: "([^"\r\n]+)" \(([^,\s)]+)[^\r\n)]*\) from the user is at ([^\r\n]+?)\.(?:[ \t][^\r\n]*)?\]/g;
  for (const [, name, type, input] of String(rawText).matchAll(marker)) {
    const filename = path.win32.basename(name);
    const mimeType = MIME.test(type) ? type.toLowerCase() : 'application/octet-stream';
    try {
      const bytes = await readLocalFile(input, roots, maxBytes);
      add(filename, mimeType, bytes, 'local_file');
    } catch (error) {
      warnings.push(`${filename}: ${error.code ? '无法读取本地附件' : error.message}`);
    }
  }
  return { attachments, warnings };
}

export function buildUploadedAttachmentPrompt(uploadedList) {
  return uploadedList.map(({ path: remote, mimeType, kind }) => {
    const file = remote.replace(/^\/+/, '');
    return `[${kind === 'image' ? 'image' : 'file'}:${mimeType} ${file}] (已上传至云端工作区: ${file})`;
  }).join('\n');
}

export function formatByteSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = units[0];
  for (let i = 1; i < units.length && value >= 1024; i++) {
    value /= 1024;
    unit = units[i];
  }
  return `${value >= 10 ? value.toFixed(1).replace(/\.0$/, '') : value.toFixed(1)} ${unit}`;
}

export function formatExternalUserMessage(messages, { museWebUrl = 'https://muse.ai' } = {}) {
  const list = Array.isArray(messages) ? messages : [messages];
  const blocks = [];
  for (const m of list) {
    const parts = [];
    if (m?.reply_to) {
      const source = m.quoteSource;
      const label = source?.role === 'user' ? '自己' : 'Muse';
      parts.push(source ? `> 回复 ${label}：${source.preview}\n` : '> 回复了一条消息（原文暂不可用）\n');
    }
    const text = typeof m?.text === 'string' ? m.text.replaceAll('\r\n', '\n').trim() : '';
    if (text) parts.push(text);
    for (const file of Array.isArray(m?.files) ? m.files : []) {
      const rawName = (singleLine(file?.label) || singleLine(path.posix.basename(String(file?.path ?? ''))) || '未命名文件')
        .replace(/[\[\]]/g, '');
      const mime = singleLine(file?.mime) || singleLine(file?.kind);
      const size = formatByteSize(file?.byte_len ?? file?.byteLength);
      const meta = [rawName || '未命名文件', mime, size].filter(Boolean).join(' · ');
      const link = httpsLink(museWebUrl);
      parts.push(link ? `[附件：${meta}，在 Muse 端查看](${link})` : `[附件：${meta}，在 Muse 端查看]`);
    }
    if (parts.length) blocks.push(parts.join('\n'));
  }
  return blocks.join('\n\n') || '[你在 Muse 端发送了一条消息]';
}
