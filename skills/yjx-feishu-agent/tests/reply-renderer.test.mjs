import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeReplyMarkdown, renderReply } from '../scripts/reply-renderer.mjs';

test('normalization preserves code spans and comparison operators', () => {
  const normalized = normalizeReplyMarkdown('请使用 `List<T>`，条件 `x < y && y > z`。');
  assert.match(normalized, /List<T>/);
  assert.match(normalized, /x < y && y > z/);
});

test('normalization separates emphasis delimiters where punctuation meets word text', () => {
  const input = [
    '**结论。**我核对了记录。',
    '- **11 月 30 日：表现下降。**一位用户反馈。',
    '**也有相反反馈：**11 月 30 日正常。',
    '这是**「重点」**内容，保留**DP-AI 群**：以及 **`code`** 和 `a**b`。',
  ].join('\n');
  const normalized = normalizeReplyMarkdown(input);
  assert.match(normalized, /\*\*结论。\*\* 我核对了记录。/);
  assert.match(normalized, /- \*\*11 月 30 日：表现下降。\*\* 一位用户反馈。/);
  assert.match(normalized, /\*\*也有相反反馈：\*\* 11 月 30 日正常。/);
  assert.match(normalized, /这是 \*\*「重点」\*\* 内容/);
  assert.match(normalized, /保留\*\*DP-AI 群\*\*：/);
  assert.match(normalized, /`a\*\*b`/);
});

test('simple tables retain every cell when converted to bullets', () => {
  const normalized = normalizeReplyMarkdown('| 项 | 值 |\n| --- | --- |\n| A | B |');
  assert.match(normalized, /项：A/);
  assert.match(normalized, /值：B/);
});

test('long post replies are UTF-8 bounded and explain truncation', () => {
  const rendered = renderReply('中'.repeat(10000));
  const text = rendered.content.zh_cn.content[0][0].text;
  assert.ok(Buffer.byteLength(text, 'utf8') <= 12000);
  assert.match(text, /完整内容请在 Codex 查看/);
});

test('ordinary answers use the outbound post protocol shape', () => {
  const rendered = renderReply('普通回复');
  assert.equal(rendered.msgType, 'post');
  assert.equal(rendered.content.zh_cn.content[0][0].tag, 'md');
  assert.equal(typeof rendered.content.zh_cn.content[0][0].text, 'string');
});

test('single-item post bullets convert raw hyphens without disturbing code blocks', () => {
  const rendered = renderReply('补充说明：\n- 仅一项要点');
  assert.equal(rendered.msgType, 'post');
  assert.equal(rendered.content.zh_cn.content[0][0].text, '补充说明：\n• 仅一项要点');
});

test('code and logs can explicitly remain literal text', () => {
  const rendered = renderReply('<!-- feishu:text -->\n```json\n{"ok":true}\n```');
  assert.equal(rendered.msgType, 'text');
  assert.match(rendered.content.text, /```json/);
  assert.doesNotMatch(rendered.content.text, /feishu:text/);
});

test('structured card directive is invisible and produces a bounded card', () => {
  const rendered = renderReply('<!-- feishu:card -->\n评测结论\n\n**结果**\n第二名');
  assert.equal(rendered.msgType, 'interactive');
  assert.equal(rendered.content.schema, '2.0');
  assert.equal(rendered.content.config.update_multi, true);
  assert.equal(rendered.content.body.elements.length, 2);
  assert.doesNotMatch(JSON.stringify(rendered.content), /feishu:card/);
});

test('structured content is promoted by content shape without a length threshold', () => {
  const rendered = renderReply('**结论**\n\n- 关键发现\n- 风险\n\n**建议**\n\n继续核验');
  assert.equal(rendered.msgType,'interactive');
});

test('list-based and inline-lead-in answers promote to Card 2.0 with clean plain title', () => {
  const rendered = renderReply([
    '**有，11 月 30 日晚讨论最集中。**我核对了记录。',
    '',
    '主要讨论在 **DP-AI 群**：',
    '',
    '- **11 月 30 日：表现下降。**一位用户反馈。',
    '- **12 月 1 日：体验变差。**另一位反馈。',
  ].join('\n'));
  assert.equal(rendered.msgType, 'interactive');
  assert.equal(rendered.mode, 'card');
  assert.equal(rendered.content.header.title.content, '有，11 月 30 日晚讨论最集中。 我核对了记录。');
  assert.match(rendered.content.body.elements[2].content, /- \*\*11 月 30 日：表现下降。\*\* 一位用户反馈。/);
});

test('multi-paragraph lead-in explanations promote to Card 2.0 while short two-paragraph replies stay post', () => {
  const leadInReply = renderReply('**第一点：**先查日志。\n\n**第二点：**再改渲染。\n\n改完重启生效。');
  assert.equal(leadInReply.msgType, 'interactive');
  const shortReply = renderReply('**已完成。**我刚核对过状态。\n\n使用 Skill：`yjx-feishu-agent`。');
  assert.equal(shortReply.msgType, 'post');
});

test('oversized or empty card safely falls back to post', () => {
  const rendered = renderReply(`<!-- feishu:card -->\n${'段落 '.repeat(12000)}`);
  assert.equal(rendered.msgType, 'post');
});

test('card paragraph overflow preserves the full outbound body within capacity', () => {
  const paragraphs = Array.from({length: 21}, (_, index) => `Evidence ${index + 1}: ${'x'.repeat(640)}`);
  const body = paragraphs.join('\n\n');
  const rendered = renderReply(`<!-- feishu:card -->\n${body}`);
  assert.equal(rendered.msgType, 'interactive');
  assert.equal(rendered.content.body.elements.map(element => element.content).join('\n\n'), body);
  assert.ok(Buffer.byteLength(JSON.stringify(rendered.content), 'utf8') <= 30000);
});
