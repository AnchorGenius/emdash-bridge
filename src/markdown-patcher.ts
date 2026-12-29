import { isValidTargetUrl, normalizeComparableHref, normalizeVisibleText } from './portable-text.ts';
import type { ExtractedBlock, ExtractedLink, PatchEngineOutcome } from './types.ts';

const MAX_MARKDOWN_BYTES = 512 * 1024;

interface MarkdownBlockSpan {
  blockIndex: number;
  blockType: string;
  editable: boolean;
  start: number;
  end: number;
  raw: string;
}

/**
 * Splits Markdown into top-level blocks (fenced code, headings, blockquotes, HTML blocks, paragraphs, list items)
 * while preserving exact raw byte offsets and CRLF/LF line endings.
 */
function scanMarkdownBlocks(content: string): MarkdownBlockSpan[] {
  const blocks: MarkdownBlockSpan[] = [];
  const lineRegex = /[^\r\n]*(?:\r?\n|$)/g;
  const lines: Array<{ text: string; start: number; end: number }> = [];
  let m: RegExpExecArray | null;

  while ((m = lineRegex.exec(content)) !== null) {
    if (m[0] === '' && m.index >= content.length) {
      break;
    }
    lines.push({ text: m[0], start: m.index, end: m.index + m[0].length });
  }

  let i = 0;
  let blockIndex = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.text.trim();

    if (trimmed === '') {
      i++;
      continue;
    }

    // Fenced code block (``` or ~~~)
    const fence = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fence) {
      const marker = fence[1]!;
      const start = line.start;
      i++;
      while (i < lines.length && !new RegExp(`^${marker[0]}{${marker.length},}\\s*$`).test(lines[i]!.text.trim())) {
        i++;
      }
      const end = i < lines.length ? lines[i]!.end : content.length;
      if (i < lines.length) i++;
      blocks.push({ blockIndex: blockIndex++, blockType: 'code_block', editable: false, start, end, raw: content.slice(start, end) });
      continue;
    }

    // ATX heading (# .. ######)
    if (/^#{1,6}\s/.test(trimmed)) {
      blocks.push({ blockIndex: blockIndex++, blockType: 'heading', editable: false, start: line.start, end: line.end, raw: line.text });
      i++;
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const start = line.start;
      while (i < lines.length && lines[i]!.text.trim().startsWith('>')) {
        i++;
      }
      const end = lines[i - 1]!.end;
      blocks.push({ blockIndex: blockIndex++, blockType: 'blockquote', editable: false, start, end, raw: content.slice(start, end) });
      continue;
    }

    // Indented code block (4 spaces or tab)
    if (/^(?: {4}|\t)/.test(line.text)) {
      const start = line.start;
      while (i < lines.length && (/^(?: {4}|\t)/.test(lines[i]!.text) || lines[i]!.text.trim() === '')) {
        i++;
      }
      const end = lines[i - 1]!.end;
      blocks.push({ blockIndex: blockIndex++, blockType: 'code_block', editable: false, start, end, raw: content.slice(start, end) });
      continue;
    }

    // HTML / JSX / MDX import-export / expression block
    if (/^<[A-Za-z!/]/.test(trimmed) || /^(?:import|export)\s+/.test(trimmed) || trimmed.startsWith('{')) {
      const start = line.start;
      let braceDepth = 0;
      if (trimmed.startsWith('{')) {
        for (const ch of line.text) {
          if (ch === '{') braceDepth++;
          else if (ch === '}') braceDepth--;
        }
        i++;
        while (i < lines.length && braceDepth > 0) {
          for (const ch of lines[i]!.text) {
            if (ch === '{') braceDepth++;
            else if (ch === '}') braceDepth--;
          }
          i++;
        }
      } else {
        while (i < lines.length && lines[i]!.text.trim() !== '') {
          i++;
        }
      }
      const end = lines[i - 1]!.end;
      blocks.push({ blockIndex: blockIndex++, blockType: 'html_block', editable: false, start, end, raw: content.slice(start, end) });
      continue;
    }

    // List item (single line or continuation lines)
    if (/^(?:[-*+]|\d+[.)])\s+/.test(trimmed)) {
      const start = line.start;
      i++;
      while (
        i < lines.length &&
        lines[i]!.text.trim() !== '' &&
        !/^(?:[-*+]|\d+[.)])\s+/.test(lines[i]!.text.trim()) &&
        !/^(`{3,}|~{3,}|#{1,6}\s|>)/.test(lines[i]!.text.trim())
      ) {
        i++;
      }
      const end = lines[i - 1]!.end;
      blocks.push({ blockIndex: blockIndex++, blockType: 'list_item', editable: true, start, end, raw: content.slice(start, end) });
      continue;
    }

    // Plain paragraph (check for Setext heading underline `===` or `---` on following line!)
    const start = line.start;
    i++;
    let isSetextHeading = false;
    while (
      i < lines.length &&
      lines[i]!.text.trim() !== '' &&
      !/^(`{3,}|~{3,}|#{1,6}\s|>|(?:[-*+]|\d+[.)])\s+|<[A-Za-z!/]|(?:import|export)\s+|\{)/.test(lines[i]!.text.trim())
    ) {
      if (/^(?:={2,}|-{2,})\s*$/.test(lines[i]!.text.trim())) {
        isSetextHeading = true;
        i++;
        break;
      }
      i++;
    }
    const end = lines[i - 1]!.end;
    blocks.push({
      blockIndex: blockIndex++,
      blockType: isSetextHeading ? 'heading' : 'paragraph',
      editable: !isSetextHeading,
      start,
      end,
      raw: content.slice(start, end),
    });
  }

  return blocks;
}

interface MarkdownInlineRange {
  kind: 'plain' | 'code' | 'link' | 'image' | 'html';
  start: number;
  end: number;
  raw: string;
  href?: string;
  anchor?: string;
}

/**
 * Tokenizes inline Markdown into plain text, inline code spans, images, links, and raw HTML tags.
 */
function tokenizeMarkdownInline(raw: string): MarkdownInlineRange[] {
  const ranges: MarkdownInlineRange[] = [];
  const len = raw.length;
  let i = 0;
  let plainStart = 0;

  const flushPlain = (end: number) => {
    if (end > plainStart) {
      ranges.push({ kind: 'plain', start: plainStart, end, raw: raw.slice(plainStart, end) });
    }
  };

  while (i < len) {
    // Inline code (`...` or ``...``)
    if (raw[i] === '`') {
      let ticks = 0;
      while (i + ticks < len && raw[i + ticks] === '`') ticks++;
      const close = raw.indexOf('`'.repeat(ticks), i + ticks);
      if (close !== -1) {
        flushPlain(i);
        const end = close + ticks;
        ranges.push({ kind: 'code', start: i, end, raw: raw.slice(i, end) });
        i = end;
        plainStart = i;
        continue;
      }
    }

    // Image ![alt](url)
    if (raw[i] === '!' && raw[i + 1] === '[') {
      const parsed = matchMarkdownBracketLink(raw, i + 1);
      if (parsed) {
        flushPlain(i);
        ranges.push({ kind: 'image', start: i, end: parsed.end, raw: raw.slice(i, parsed.end) });
        i = parsed.end;
        plainStart = i;
        continue;
      }
    }

    // Link [text](href)
    if (raw[i] === '[') {
      const parsed = matchMarkdownBracketLink(raw, i);
      if (parsed) {
        flushPlain(i);
        ranges.push({
          kind: 'link',
          start: i,
          end: parsed.end,
          raw: raw.slice(i, parsed.end),
          href: parsed.href,
          anchor: parsed.anchor,
        });
        i = parsed.end;
        plainStart = i;
        continue;
      }
    }

    // Bare URL (https://... or http://...) must never be linked inside!
    if ((raw[i] === 'h' || raw[i] === 'H') && /^https?:\/\/[^\s<>()]+/i.test(raw.slice(i))) {
      const urlMatch = /^https?:\/\/[^\s<>()]+/i.exec(raw.slice(i))!;
      flushPlain(i);
      const end = i + urlMatch[0].length;
      ranges.push({ kind: 'code', start: i, end, raw: urlMatch[0] });
      i = end;
      plainStart = i;
      continue;
    }

    // Inline HTML tag
    if (raw[i] === '<' && /^<\/?[A-Za-z][^>]*>/.test(raw.slice(i))) {
      const tagMatch = /^<\/?[A-Za-z][^>]*>/.exec(raw.slice(i))!;
      flushPlain(i);
      const end = i + tagMatch[0].length;
      ranges.push({ kind: 'html', start: i, end, raw: tagMatch[0] });
      i = end;
      plainStart = i;
      continue;
    }

    i++;
  }

  flushPlain(len);
  return ranges;
}

function matchMarkdownBracketLink(raw: string, openBracket: number): { end: number; anchor: string; href: string } | null {
  let depth = 0;
  let closeBracket = -1;

  for (let j = openBracket; j < raw.length; j++) {
    if (raw[j] === '\\') {
      j++;
      continue;
    }
    if (raw[j] === '[') depth++;
    else if (raw[j] === ']') {
      depth--;
      if (depth === 0) {
        closeBracket = j;
        break;
      }
    }
  }

  if (closeBracket === -1 || raw[closeBracket + 1] !== '(') {
    return null;
  }

  let parenDepth = 0;
  let closeParen = -1;

  for (let j = closeBracket + 1; j < raw.length; j++) {
    if (raw[j] === '\\') {
      j++;
      continue;
    }
    if (raw[j] === '(') parenDepth++;
    else if (raw[j] === ')') {
      parenDepth--;
      if (parenDepth === 0) {
        closeParen = j;
        break;
      }
    }
  }

  if (closeParen === -1) {
    return null;
  }

  const anchor = raw.slice(openBracket + 1, closeBracket);
  const destRaw = raw.slice(closeBracket + 2, closeParen).trim();
  const href = destRaw.split(/\s+/)[0]!.replace(/^<|>$/g, '');

  return { end: closeParen + 1, anchor, href };
}

interface MarkdownProjection {
  norm: string;
  starts: number[];
  ends: number[];
  linked: boolean[];
  protectedFlags: boolean[];
}

function projectMarkdownBlock(raw: string): MarkdownProjection {
  const ranges = tokenizeMarkdownInline(raw);
  let norm = '';
  const starts: number[] = [];
  const ends: number[] = [];
  const linked: boolean[] = [];
  const protectedFlags: boolean[] = [];
  let prevSpace = true;

  const pushText = (text: string, baseOffset: number, isLink: boolean, isProtected: boolean) => {
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;
      let out = ch;
      if (ch === '\u2018' || ch === '\u2019' || ch === '\u2032') out = "'";
      else if (ch === '\u201C' || ch === '\u201D' || ch === '\u2033') out = '"';
      else if (/[\s\u00A0]/.test(ch)) out = ' ';

      if (out === ' ') {
        if (prevSpace) continue;
        norm += ' ';
        starts.push(baseOffset + i);
        ends.push(baseOffset + i + 1);
        linked.push(isLink);
        protectedFlags.push(isProtected);
        prevSpace = true;
      } else {
        norm += out;
        starts.push(baseOffset + i);
        ends.push(baseOffset + i + 1);
        linked.push(isLink);
        protectedFlags.push(isProtected);
        prevSpace = false;
      }
    }
  };

  for (const r of ranges) {
    if (r.kind === 'plain') {
      pushText(r.raw, r.start, false, false);
    } else if (r.kind === 'link') {
      pushText(r.anchor ?? '', r.start + 1, true, false);
    } else if (r.kind === 'code' || r.kind === 'image' || r.kind === 'html') {
      pushText(r.raw, r.start, false, true);
    }
  }

  while (norm.endsWith(' ')) {
    norm = norm.slice(0, -1);
    starts.pop();
    ends.pop();
    linked.pop();
    protectedFlags.pop();
  }

  return { norm, starts, ends, linked, protectedFlags };
}

function escapeMarkdownHref(href: string): string {
  return href.replace(/\(/g, '%28').replace(/\)/g, '%29');
}

function validateNewMarkdownAnchor(anchor: string): string | null {
  if (/[\x00-\x1F\x7F\u0085\u2028\u2029]/.test(anchor)) {
    return 'Anchor text must be a single line without control characters.';
  }
  if (/<\/?[A-Za-z][^>]*>/.test(anchor) || /[{}]/.test(anchor)) {
    return 'Anchor text cannot contain raw HTML tags or MDX expressions.';
  }
  if (anchor.length > 300) {
    return 'Anchor text must be 300 characters or fewer.';
  }
  return null;
}

export function extractMarkdownDocument(
  content: string,
  fieldName = 'body',
): {
  ok: true;
  blocks: ExtractedBlock[];
  links: ExtractedLink[];
} | {
  ok: false;
  code: string;
  message: string;
} {
  if (content.length > MAX_MARKDOWN_BYTES) {
    return { ok: false, code: 'document_too_large', message: 'Markdown content exceeds 512 KiB processing limit.' };
  }

  const parsedBlocks = scanMarkdownBlocks(content);
  const outBlocks: ExtractedBlock[] = [];
  const outLinks: ExtractedLink[] = [];

  for (const blk of parsedBlocks) {
    const proj = projectMarkdownBlock(blk.raw);
    const blockId = `md_${blk.blockIndex}`;
    outBlocks.push({
      block_index: blk.blockIndex,
      block_id: blockId,
      block_type: blk.blockType,
      field: fieldName,
      eligible: blk.editable,
      text: proj.norm,
      ineligible_reason: blk.editable ? null : 'unsupported_block',
    });

    if (blk.editable) {
      let ord = 0;
      for (const r of tokenizeMarkdownInline(blk.raw)) {
        if (r.kind === 'link') {
          const occ = ord;
          outLinks.push({
            link_id: `md_${blk.blockIndex}_${ord++}`,
            block_index: blk.blockIndex,
            block_id: blockId,
            field: fieldName,
            href: r.href ?? '',
            anchor_text: normalizeVisibleText(r.anchor ?? ''),
            rel: null,
            context_excerpt: proj.norm.slice(0, 280),
            occurrence: occ,
            editable: !/^!\[/.test((r.anchor ?? '').trim()),
            supports_rel: false,
          });
        }
      }
    }
  }

  return { ok: true, blocks: outBlocks, links: outLinks };
}

export function patchMarkdownInsert(
  content: string,
  params: { before_excerpt: string; anchor_text: string; target_url: string; rel?: string | null },
): PatchEngineOutcome<string> {
  if (content.length > MAX_MARKDOWN_BYTES) {
    return { ok: false, code: 'document_too_large', message: 'Markdown content exceeds processing limit.' };
  }
  if (typeof params.rel === 'string' && params.rel.trim() !== '') {
    return { ok: false, code: 'unsupported_operation', message: 'Markdown links do not support custom rel attributes.' };
  }
  const cleanUrl = params.target_url.trim();
  if (!isValidTargetUrl(cleanUrl)) {
    return { ok: false, code: 'invalid_target_url', message: 'Target URL must be http, https, or root-relative.' };
  }

  const normExcerpt = normalizeVisibleText(params.before_excerpt);
  const normAnchor = normalizeVisibleText(params.anchor_text);
  const relIdx = normExcerpt.indexOf(normAnchor);
  if (normExcerpt === '' || normAnchor === '' || relIdx === -1) {
    return { ok: false, code: 'anchor_not_in_excerpt', message: 'anchor_text must occur inside before_excerpt.' };
  }
  if (normExcerpt.indexOf(normAnchor, relIdx + 1) !== -1) {
    return { ok: false, code: 'anchor_ambiguous', message: 'anchor_text occurs more than once inside before_excerpt.' };
  }

  const parsedBlocks = scanMarkdownBlocks(content);
  const matches: Array<{ blockIndex: number; rawStart: number; rawEnd: number; anchorRawStart: number; anchorRawEnd: number }> = [];
  let sawLinked = false;
  let sawProtected = false;

  for (const blk of parsedBlocks) {
    const proj = projectMarkdownBlock(blk.raw);
    if (!blk.editable) {
      if (proj.norm.includes(normExcerpt)) sawProtected = true;
      continue;
    }

    let from = 0;
    while (true) {
      const pos = proj.norm.indexOf(normExcerpt, from);
      if (pos === -1) break;
      from = pos + 1;

      const endPos = pos + normExcerpt.length - 1;
      const aStart = pos + relIdx;
      const aEnd = aStart + normAnchor.length - 1;
      let hitLinked = false;
      let hitProtected = false;

      for (let k = pos; k <= endPos; k++) {
        if (proj.protectedFlags[k]) hitProtected = true;
        if (proj.linked[k] && k >= aStart && k <= aEnd) hitLinked = true;
      }

      if (hitProtected) {
        sawProtected = true;
        continue;
      }
      if (hitLinked) {
        sawLinked = true;
        continue;
      }

      matches.push({
        blockIndex: blk.blockIndex,
        rawStart: blk.start + proj.starts[pos]!,
        rawEnd: blk.start + proj.ends[endPos]!,
        anchorRawStart: blk.start + proj.starts[aStart]!,
        anchorRawEnd: blk.start + proj.ends[aEnd]!,
      });
    }
  }

  if (matches.length > 1) {
    return { ok: false, code: 'excerpt_ambiguous', message: 'Excerpt matched more than once in eligible prose.' };
  }
  if (matches.length === 0) {
    if (sawLinked) return { ok: false, code: 'anchor_already_linked', message: 'Anchor text is already linked.' };
    if (sawProtected) return { ok: false, code: 'unsupported_block', message: 'Excerpt appeared only in code, heading, HTML, or blockquote.' };
    return { ok: false, code: 'excerpt_not_found', message: 'Excerpt was not found in eligible prose.' };
  }

  const m = matches[0]!;
  const rawAnchor = content.slice(m.anchorRawStart, m.anchorRawEnd);
  const replacementLink = `[${rawAnchor}](${escapeMarkdownHref(cleanUrl)})`;
  const updated = content.slice(0, m.anchorRawStart) + replacementLink + content.slice(m.anchorRawEnd);
  const afterExcerpt =
    content.slice(m.rawStart, m.anchorRawStart) + replacementLink + content.slice(m.anchorRawEnd, m.rawEnd);

  return {
    ok: true,
    content: updated,
    before_excerpt: params.before_excerpt,
    after_excerpt: afterExcerpt,
    block_index: m.blockIndex,
  };
}

export function patchMarkdownUpdateOrRemove(
  content: string,
  operation: 'update' | 'remove',
  params: {
    before_excerpt: string;
    link_id?: string | null;
    existing_href?: string | null;
    existing_anchor?: string | null;
    target_url?: string | null;
    new_anchor_text?: string | null;
    rel?: string | null;
  },
): PatchEngineOutcome<string> {
  if (content.length > MAX_MARKDOWN_BYTES) {
    return { ok: false, code: 'document_too_large', message: 'Markdown content exceeds processing limit.' };
  }
  if (operation === 'update' && params.rel !== undefined && params.rel !== null) {
    return { ok: false, code: 'unsupported_operation', message: 'Markdown links do not support custom rel attributes.' };
  }
  const newHref = typeof params.target_url === 'string' && params.target_url.trim() !== '' ? params.target_url.trim() : null;
  const newAnchor = typeof params.new_anchor_text === 'string' && params.new_anchor_text.trim() !== '' ? params.new_anchor_text.trim() : null;
  if (operation === 'update' && newHref === null && newAnchor === null) {
    return { ok: false, code: 'invalid_input', message: 'Link update requires target_url or new_anchor_text.' };
  }
  if (operation === 'update' && newHref !== null && !isValidTargetUrl(newHref)) {
    return { ok: false, code: 'invalid_target_url', message: 'Target URL must be http, https, or root-relative.' };
  }
  if (operation === 'update' && newAnchor !== null) {
    const anchorErr = validateNewMarkdownAnchor(newAnchor);
    if (anchorErr !== null) {
      return { ok: false, code: 'unsafe_context', message: anchorErr };
    }
  }

  const normExcerpt = normalizeVisibleText(params.before_excerpt);
  const parsedBlocks = scanMarkdownBlocks(content);
  const excerptHits: Array<{ blk: MarkdownBlockSpan; start: number; end: number }> = [];

  for (const blk of parsedBlocks) {
    if (!blk.editable) continue;
    const proj = projectMarkdownBlock(blk.raw);
    let from = 0;
    while (true) {
      const pos = proj.norm.indexOf(normExcerpt, from);
      if (pos === -1) break;
      from = pos + 1;
      excerptHits.push({ blk, start: proj.starts[pos]!, end: proj.ends[pos + normExcerpt.length - 1]! });
    }
  }

  if (excerptHits.length === 0) {
    return { ok: false, code: 'excerpt_not_found', message: 'Excerpt not found in eligible Markdown blocks.' };
  }
  if (excerptHits.length > 1) {
    return { ok: false, code: 'excerpt_ambiguous', message: 'Excerpt matched more than once.' };
  }

  const hit = excerptHits[0]!;
  let ord = 0;
  const links = tokenizeMarkdownInline(hit.blk.raw)
    .filter((r) => r.kind === 'link')
    .map((r) => ({ ...r, linkId: `md_${hit.blk.blockIndex}_${ord++}` }));

  const wantId = typeof params.link_id === 'string' && params.link_id.trim() !== '' ? params.link_id.trim() : null;
  const wantHref = typeof params.existing_href === 'string' && params.existing_href.trim() !== '' ? params.existing_href.trim() : null;
  const wantAnchor = typeof params.existing_anchor === 'string' && params.existing_anchor.trim() !== '' ? normalizeVisibleText(params.existing_anchor) : null;

  const candidates = links.filter((l) => {
    if (!(l.start < hit.end && l.end > hit.start)) return false;
    if (wantId !== null && l.linkId !== wantId) return false;
    if (wantHref !== null && normalizeComparableHref(l.href ?? '') !== normalizeComparableHref(wantHref)) return false;
    if (wantAnchor !== null && normalizeVisibleText(l.anchor ?? '') !== wantAnchor) return false;
    return true;
  });

  if (candidates.length === 0) {
    return { ok: false, code: 'link_not_found', message: 'No matching Markdown link found inside excerpt.' };
  }
  if (candidates.length > 1) {
    return { ok: false, code: 'link_ambiguous', message: 'Multiple matching Markdown links found inside excerpt.' };
  }

  const chosen = candidates[0]!;
  const absStart = hit.blk.start + chosen.start;
  const absEnd = hit.blk.start + chosen.end;
  // L5: when new_anchor_text is omitted, reuse the raw anchor substring verbatim (avoid double-escaping);
  // escape [ ] only for newly supplied anchor text, and escape ( ) in Markdown link destinations.
  const renderedAnchor =
    newAnchor !== null
      ? newAnchor.replace(/\[/g, '\\[').replace(/\]/g, '\\]')
      : (chosen.anchor ?? '');
  const renderedHref = escapeMarkdownHref(newHref ?? chosen.href ?? '');
  const replacement =
    operation === 'remove'
      ? (chosen.anchor ?? '')
      : `[${renderedAnchor}](${renderedHref})`;

  const updated = content.slice(0, absStart) + replacement + content.slice(absEnd);

  return {
    ok: true,
    content: updated,
    before_excerpt: params.before_excerpt,
    after_excerpt: replacement,
    block_index: hit.blk.blockIndex,
  };
}
