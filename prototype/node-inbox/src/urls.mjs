const TRACKING = new Set(['fbclid', 'gclid', 'dclid', 'msclkid']);

/** Identity intentionally preserves query order/encoding, fragments, path and scheme. */
export function canonicalize(raw) {
  try {
    if (typeof raw !== 'string' || raw.length > 16000 || /[\s\u0000-\u001f]/u.test(raw)) return null;
    const parsed = new URL(raw);
    if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password) return null;
    // Only remove well-known ad parameters. Signed URLs must remain byte-for-byte intact.
    const signed = [...parsed.searchParams.keys()].some(k => /signature|^sig$|^token$|^x-amz-|^x-goog-|^expires$/i.test(k));
    if (!signed && parsed.search) {
      const kept = parsed.search.slice(1).split('&').filter(pair => {
        let key;
        try { key = decodeURIComponent(pair.split('=')[0].replaceAll('+', ' ')).toLowerCase(); }
        catch { return true; }
        return !key.startsWith('utm_') && !TRACKING.has(key);
      });
      parsed.search = kept.length ? `?${kept.join('&')}` : '';
    }
    return parsed.href;
  } catch { return null; }
}

function trimProse(value) {
  let result = value.replace(/[。。，、；！？）》」』】〉,;!?'"<>]+$/gu, '');
  for (const [open, close] of [['(', ')'], ['[', ']'], ['{', '}']]) {
    while (result.endsWith(close) && result.split(close).length > result.split(open).length) result = result.slice(0, -1);
  }
  return result;
}

export function extractUrls(message) {
  const text = message.text ?? message.caption ?? '';
  const entities = message.entities ?? message.caption_entities ?? [];
  const candidates = [];
  const spans = [];
  for (const entity of entities) {
    if (entity.type === 'text_link') candidates.push(entity.url);
    if (entity.type === 'url' && Number.isInteger(entity.offset) && Number.isInteger(entity.length)) {
      spans.push([entity.offset, entity.offset + entity.length]);
      // JS slices, like Telegram offsets, use UTF-16 code units.
      candidates.push(text.slice(entity.offset, entity.offset + entity.length));
    }
  }
  for (const match of text.matchAll(/https?:\/\/[^\s<>"「」『』【】]+/giu)) {
    if (!spans.some(([start, end]) => match.index >= start && match.index < end)) candidates.push(trimProse(match[0]));
  }
  return [...new Set(candidates.filter(url => canonicalize(url)))];
}
