const DIRECTIVE = /^\s*<!--[ \t]*feishu:(text|post|card)[ \t]*-->\s*/i;

function truncateUtf8(text, maxBytes, suffix = '\n\n（回答过长，完整内容请在 Codex 查看。）') {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  const limit = Math.max(0, maxBytes - suffixBytes);
  let end = Math.min(text.length, limit);
  while (end > 0 && Buffer.byteLength(text.slice(0, end), 'utf8') > limit) end -= 1;
  return `${text.slice(0, end)}${suffix}`;
}

function protectCode(text, protect) {
  const lines = text.split('\n'), output = [];
  let fence = null, code = [];
  for (const line of lines) {
    if (fence) {
      code.push(line);
      const closing = line.match(/^ {0,3}(`+|~+)[ \t]*$/);
      if (closing && closing[1][0] === fence[0] && closing[1].length >= fence.length) {
        output.push(protect(code.join('\n')));
        fence = null;
        code = [];
      }
      continue;
    }
    const opening = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (opening && (opening[1][0] !== '`' || !opening[2].includes('`'))) {
      fence = opening[1];
      code = [line];
    } else output.push(line);
  }
  if (fence) output.push(protect(code.join('\n')));
  return output.join('\n').replace(/(?<!`)(`+)(?!`)([\s\S]*?)(?<!`)\1(?!`)/g, protect);
}

const isPunct = ch => Boolean(ch) && /[\p{P}\p{S}]/u.test(ch);
const isWordLike = ch => Boolean(ch) && !/\s/u.test(ch) && !isPunct(ch);

function padDelimiterSpan(line, pattern, marker) {
  return line.replace(pattern, (full, inner, offset) => {
    const before = offset > 0 ? line[offset - 1] : '';
    if (before === '\\') return full;
    const after = line[offset + full.length] ?? '';
    const prefix = isWordLike(before) && isPunct(inner[0]) ? ' ' : '';
    const suffix = isWordLike(after) && isPunct(inner[inner.length - 1]) ? ' ' : '';
    return `${prefix}${marker}${inner}${marker}${suffix}`;
  });
}

function normalizeEmphasisBoundaries(text) {
  return text.split('\n').map(line => {
    if (/^\s*\*{3,}\s*$/.test(line)) return line;
    let next = padDelimiterSpan(line, /(?<!\*)\*\*(?!\s|\*)([^\n]*?[^\s*])\*\*(?!\*)/g, '**');
    next = padDelimiterSpan(next, /(?<!~)~~(?!\s|~)([^\n]*?[^\s~])~~(?!~)/g, '~~');
    return next;
  }).join('\n');
}

function renderPostListMarkers(text) {
  const protectedParts = [];
  let output = protectCode(text, value => {
    const key = `\u0000FEISHU_POST_CODE_${protectedParts.length}\u0000`;
    protectedParts.push(value);
    return key;
  });
  output = output.replace(/^([ \t]*)[-*][ \t]+/gm, '$1• ');
  return output.replace(/\u0000FEISHU_POST_CODE_(\d+)\u0000/g, (_, index) => protectedParts[Number(index)]);
}

export function normalizeReplyMarkdown(input) {
  let text = String(input ?? '').replaceAll('\r\n','\n').trim();
  // Keep code and inline comparisons literal while normalizing the supported subset.
  const protectedParts = [];
  text = protectCode(text, value => {
    const key = `\u0000FEISHU_CODE_${protectedParts.length}\u0000`;
    protectedParts.push(value);
    return key;
  });
  // Strip only recognizable HTML tags. A bare < or > remains ordinary text.
  text = text.replace(/<\/?(?:br|p|div|span|strong|em|b|i|u)(?:\s[^>]*)?>/gi, match =>
    /^<br\b/i.test(match) ? '\n' : '');
  text = text.replace(/^\s*#{1,6}\s+(.+)$/gm, '**$1**');
  // Feishu can omit blockquotes nested inside lists. Keep the marker
  // literal so quoted evidence remains visible; protected code is untouched.
  text = text.replace(/^([ \t]*)>/gm, '$1\\>');
  // Convert simple tables into labeled bullets without dropping cell values.
  text = text.replace(/((?:^\|[^\n]+\|[ \t]*\n?)+)/gm, block => {
    const rows = block.trim().split('\n').map(row => row.split('|').slice(1, -1).map(cell => cell.trim()));
    if (rows.length < 2 || !rows[1].every(cell => /^:?-{1,}:?$/.test(cell))) return block;
    const headers = rows[0];
    return rows.slice(2).map(row => `- ${row.map((cell, i) => headers[i] ? `${headers[i]}：${cell}` : cell).join('；')}`).join('\n') + '\n';
  });
  text = normalizeEmphasisBoundaries(text);
  text = text.replace(/\n{3,}/g, '\n\n');
  text = text.replace(/\u0000FEISHU_CODE_(\d+)\u0000/g, (_, index) => protectedParts[Number(index)]);
  return text;
}

function cardTitle(text) {
  const first = text.split('\n').find(line => line.trim())?.trim() ?? 'Codex 回复';
  const plain = first
    .replace(/^\s*(?:#{1,6}\s+|[-*]\s+|\d+[.)]\s+)/, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/~~([^~\n]+)~~/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/^\*+|\*+$/g, '')
    .trim();
  return plain.slice(0, 80) || 'Codex 回复';
}

function cardContent(text) {
  const blocks = text.split(/\n{2,}/).map(block => block.trim()).filter(Boolean);
  if (!blocks.length) return null;
  // Keep long answers in one component instead of silently dropping later blocks.
  const sections = blocks.length > 20 ? [text] : blocks;
  const elements = sections.map((content, index) => ({
    tag: 'markdown', content, element_id: `section${index + 1}`,
  }));
  return { schema: '2.0', config: { update_multi: true, width_mode: 'default' },
    header: { title: { tag: 'plain_text', content: cardTitle(text) }, template: 'blue' },
    body: { direction: 'vertical', padding: '12px 12px 20px 12px', elements } };
}

function classify(text) {
  const lines = text.split('\n');
  if (/```[\s\S]*```/.test(text) || lines.some(line => /^(?:Traceback|Error:| at |npm ERR!|\[[A-Z]+\]|日志[:：])/.test(line.trim()))) return 'text';
  const headings = lines.filter(line => /^\s*\*\*[^*\n]{2,50}\*\*[:：]?\s*$/.test(line) || /^\s*#{1,6}\s+/.test(line)).length;
  const leadIns = lines.filter(line => /^\s*(?:(?:[-*]|\d+[.)])\s+)?\*\*[^*\n]{2,50}\*\*/.test(line)).length;
  const bullets = lines.filter(line => /^\s*(?:[-*]|\d+[.)])\s+/.test(line)).length;
  const paragraphs = text.split(/\n{2,}/).filter(Boolean).length;
  if (bullets >= 2) return 'card';
  if (headings >= 1 && (bullets >= 1 || paragraphs >= 2)) return 'card';
  if (leadIns >= 2 && paragraphs >= 3) return 'card';
  return 'post';
}

export function renderReply(answer) {
  const original = String(answer ?? '');
  const match = original.match(DIRECTIVE);
  const requested = match?.[1]?.toLowerCase() ?? null;
  const text = normalizeReplyMarkdown(match ? original.slice(match[0].length) : original);
  const mode = requested ?? classify(text);
  if (mode === 'text') return { msgType: 'text', content: { text: truncateUtf8((match ? original.slice(match[0].length) : original).trim(), 12000) }, mode };
  if (mode === 'card') {
    const card = cardContent(text);
    if (card && Buffer.byteLength(JSON.stringify(card), 'utf8') <= 30000) return { msgType: 'interactive', content: card, mode };
  }
  const bounded = truncateUtf8(renderPostListMarkers(text), 12000);
  return { msgType: 'post', content: { zh_cn: { content: [[{ tag: 'md', text: bounded }]] } }, mode: 'post' };
}
