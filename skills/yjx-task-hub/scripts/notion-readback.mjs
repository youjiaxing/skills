import { mcpJson } from './sync-input.mjs';

// Parse the external response, never manufacture a readback from the write intent.
export function pageReadback(response, location, kind) {
  const body = mcpJson(response);
  if (body.metadata?.type !== 'page' || typeof body.text !== 'string' || body.truncated || body.unknown_block_count > 0 || body.unknown_block_ids?.length) throw new Error('页面回读不完整');
  const match = body.text.match(/<page url="https:\/\/(?:app\.notion\.com|www\.notion\.so|notion\.so)\/(?:p\/)?([a-f0-9-]{32,36})"/i);
  const parent = body.text.match(/<parent-(?:data-source|page) url="([^"]+)"/);
  if (!match || !parent) throw new Error('回读缺少页面身份或父节点');
  const parentId = parent[1].startsWith('collection://') ? parent[1] : parent[1].match(/([a-f0-9-]{32,36})$/i)?.[1];
  const content = body.text.match(/<content>\n([\s\S]*?)\n<\/content>/)?.[1];
  if (content === undefined && !body.text.includes('<blank-page>')) throw new Error('缺少完整正文');
  let properties;
  try { properties = JSON.parse(body.text.match(/<properties>\s*([\s\S]*?)\s*<\/properties>/)?.[1]); } catch { throw new Error('属性回读不可解析'); }
  delete properties.url;
  const state = kind === 'content' ? content ?? '' : kind === 'properties' ? properties : { title: body.title, properties, content: content ?? '' };
  return { ...location, id: match[1], parentId, state };
}
