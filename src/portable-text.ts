import { sha256Hex } from './auth.ts';
import type {
  ExtractedBlock,
  ExtractedLink,
  PatchEngineOutcome,
  PortableTextBlock,
  PortableTextLinkMarkDef,
  PortableTextMarkDef,
  PortableTextSpan,
} from './types.ts';

const MAX_BLOCKS_TO_PARSE = 2000;
const MAX_TOTAL_TEXT_BYTES = 512 * 1024;
const RESERVED_DECORATORS = new Set(['strong', 'em', 'code', 'underline', 'strike-through']);
const ELIGIBLE_STYLES = new Set(['normal', '']);

const HTML_ENTITIES: Record<string, string> = {
  '&nbsp;': ' ',
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&rsquo;': "'",
  '&lsquo;': "'",
  '&rdquo;': '"',
  '&ldquo;': '"',
  '&#8217;': "'",
  '&#8216;': "'",
  '&#8220;': '"',
  '&#8221;': '"',
};

export function normalizeVisibleText(input: string): string {
  const decoded = input.replace(
    /&(?:nbsp|amp|lt|gt|quot|apos|rsquo|lsquo|rdquo|ldquo|#39|#8216|#8217|#8220|#8221);/gi,
    (entity) => HTML_ENTITIES[entity.toLowerCase()] ?? entity,
  );

  return decoded
    .replace(/[\u2018\u2019\u2032]/g, "'")
    .replace(/[\u201C\u201D\u2033]/g, '"')
    .replace(/[\s\u00A0\u2000-\u200B\u202F\u205F\u3000]+/g, ' ')
    .trim();
}

export function normalizeComparableHref(href: string): string {
  const trimmed = href.trim().replace(/%28/gi, '(').replace(/%29/gi, ')');
  if (trimmed === '/') {
    return '/';
  }
  return trimmed.replace(/\/+$/, '');
}

export function isValidTargetUrl(url: string): boolean {
  if (url.length === 0 || url.length > 2048) {
    return false;
  }
  if (/[\x00-\x1F\x7F\s\\]/.test(url) || url.startsWith('/\\')) {
    return false;
  }
  if (url.startsWith('/') && !url.startsWith('//')) {
    return true;
  }
  return /^https?:\/\/\S+$/i.test(url);
}

/**
 * Computes a deterministic content revision hash over a Portable Text block array (or string).
 */
export async function computeFieldRevision(value: unknown): Promise<string> {
  const canonical = typeof value === 'string' ? value : JSON.stringify(value ?? []);
  return `sha256:${await sha256Hex(canonical)}`;
}

function isSpan(node: unknown): node is PortableTextSpan {
  return (
    typeof node === 'object' &&
    node !== null &&
    (node as Record<string, unknown>)._type === 'span' &&
    typeof (node as Record<string, unknown>).text === 'string'
  );
}

function isLinkMarkDef(def: PortableTextMarkDef): def is PortableTextLinkMarkDef {
  return def._type === 'link' && typeof def._key === 'string' && typeof def.href === 'string';
}

function isEligibleTextBlock(block: PortableTextBlock): boolean {
  if (block._type !== 'block') {
    return false;
  }
  const style = typeof block.style === 'string' ? block.style : 'normal';
  return ELIGIBLE_STYLES.has(style);
}

function validateSizeLimits(blocks: PortableTextBlock[]): { ok: true } | { ok: false; code: string; message: string } {
  if (blocks.length > MAX_BLOCKS_TO_PARSE) {
    return {
      ok: false,
      code: 'document_too_large',
      message: `Document has ${blocks.length} Portable Text blocks (limit ${MAX_BLOCKS_TO_PARSE}).`,
    };
  }

  let totalBytes = 0;
  for (const block of blocks) {
    if (Array.isArray(block.children)) {
      for (const child of block.children) {
        if (isSpan(child)) {
          totalBytes += child.text.length;
          if (totalBytes > MAX_TOTAL_TEXT_BYTES) {
            return {
              ok: false,
              code: 'document_too_large',
              message: `Document text exceeds ${MAX_TOTAL_TEXT_BYTES} byte processing limit.`,
            };
          }
        }
      }
    }
  }

  return { ok: true };
}

interface LogicalLink {
  linkId: string;
  blockIndex: number;
  markKey: string;
  markDef: PortableTextLinkMarkDef;
  spanIndexes: number[];
  anchorText: string;
  visStart: number;
  visEnd: number;
}

interface CharProjection {
  norm: string;
  spanIndex: number[];
  charStart: number[];
  charEnd: number[];
  isLinked: boolean[];
  isCode: boolean[];
}

/**
 * Projects a Portable Text block's children into a normalized visible string with exact (spanIndex, charOffset) maps.
 */
function projectBlockText(block: PortableTextBlock, linkKeys: Set<string>): CharProjection {
  const children = Array.isArray(block.children) ? block.children : [];
  let norm = '';
  const spanIndex: number[] = [];
  const charStart: number[] = [];
  const charEnd: number[] = [];
  const isLinked: boolean[] = [];
  const isCode: boolean[] = [];
  let prevSpace = true;

  for (let sIdx = 0; sIdx < children.length; sIdx++) {
    const child = children[sIdx];

    if (!isSpan(child)) {
      // Non-span inline object breaks continuity and is treated as protected.
      if (!prevSpace) {
        norm += ' ';
        spanIndex.push(sIdx);
        charStart.push(0);
        charEnd.push(0);
        isLinked.push(false);
        isCode.push(true);
        prevSpace = true;
      }
      continue;
    }

    const marks = Array.isArray(child.marks) ? child.marks : [];
    const spanLinked = marks.some((m) => linkKeys.has(m));
    const spanCode = marks.includes('code');
    const text = child.text;

    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;
      let out = ch;
      if (ch === '\u2018' || ch === '\u2019' || ch === '\u2032') {
        out = "'";
      } else if (ch === '\u201C' || ch === '\u201D' || ch === '\u2033') {
        out = '"';
      } else if (/[\s\u00A0\u2000-\u200B\u202F\u205F\u3000]/.test(ch)) {
        out = ' ';
      }

      if (out === ' ') {
        if (prevSpace) {
          continue;
        }
        norm += ' ';
        spanIndex.push(sIdx);
        charStart.push(i);
        charEnd.push(i + 1);
        isLinked.push(spanLinked);
        isCode.push(spanCode);
        prevSpace = true;
      } else {
        norm += out;
        spanIndex.push(sIdx);
        charStart.push(i);
        charEnd.push(i + 1);
        isLinked.push(spanLinked);
        isCode.push(spanCode);
        prevSpace = false;
      }
    }
  }

  while (norm.endsWith(' ')) {
    norm = norm.slice(0, -1);
    spanIndex.pop();
    charStart.pop();
    charEnd.pop();
    isLinked.pop();
    isCode.pop();
  }

  return { norm, spanIndex, charStart, charEnd, isLinked, isCode };
}

/**
 * Extracts grouped logical links inside a block: adjacent spans carrying the same link `markDef._key`
 * (even when bold/italic decorators split them into multiple spans) are counted as ONE link (Fable Section C).
 */
function extractLogicalLinks(block: PortableTextBlock, blockIndex: number): LogicalLink[] {
  const markDefs = Array.isArray(block.markDefs) ? block.markDefs : [];
  const linkDefsByKey = new Map<string, PortableTextLinkMarkDef>();

  for (const def of markDefs) {
    if (isLinkMarkDef(def)) {
      linkDefsByKey.set(def._key, def);
    }
  }

  if (linkDefsByKey.size === 0 || !Array.isArray(block.children)) {
    return [];
  }

  const links: LogicalLink[] = [];
  let ord = 0;
  let current: {
    markKey: string;
    markDef: PortableTextLinkMarkDef;
    spanIndexes: number[];
    rawText: string;
  } | null = null;

  const flush = () => {
    if (!current) {
      return;
    }
    links.push({
      linkId: `pt_${blockIndex}_${ord++}`,
      blockIndex,
      markKey: current.markKey,
      markDef: current.markDef,
      spanIndexes: current.spanIndexes,
      anchorText: normalizeVisibleText(current.rawText),
      visStart: -1,
      visEnd: -1,
    });
    current = null;
  };

  for (let i = 0; i < block.children.length; i++) {
    const child = block.children[i];
    if (!isSpan(child)) {
      flush();
      continue;
    }

    const marks = Array.isArray(child.marks) ? child.marks : [];
    const linkKey = marks.find((m) => linkDefsByKey.has(m)) ?? null;

    if (!linkKey) {
      flush();
      continue;
    }

    if (current && current.markKey === linkKey) {
      current.spanIndexes.push(i);
      current.rawText += child.text;
    } else {
      flush();
      current = {
        markKey: linkKey,
        markDef: linkDefsByKey.get(linkKey)!,
        spanIndexes: [i],
        rawText: child.text,
      };
    }
  }

  flush();
  return links;
}

/**
 * Generates a fresh Portable Text `_key` guaranteed never to collide with any existing key or decorator mark.
 */
export function generateFreshKey(existingKeys: Set<string>, prefix = 'k'): string {
  const bytes = new Uint8Array(6);

  for (let attempt = 0; attempt < 64; attempt++) {
    crypto.getRandomValues(bytes);
    let hex = '';
    for (let i = 0; i < bytes.length; i++) {
      hex += bytes[i]!.toString(16).padStart(2, '0');
    }
    const candidate = `${prefix}${hex}`;
    if (!existingKeys.has(candidate) && !RESERVED_DECORATORS.has(candidate)) {
      existingKeys.add(candidate);
      return candidate;
    }
  }

  let seq = existingKeys.size + 1;
  while (existingKeys.has(`${prefix}_${seq}`) || RESERVED_DECORATORS.has(`${prefix}_${seq}`)) {
    seq++;
  }
  const fallback = `${prefix}_${seq}`;
  existingKeys.add(fallback);
  return fallback;
}

function collectBlockKeys(block: PortableTextBlock): Set<string> {
  const keys = new Set<string>(RESERVED_DECORATORS);
  if (typeof block._key === 'string') {
    keys.add(block._key);
  }
  for (const def of block.markDefs ?? []) {
    if (typeof def._key === 'string') {
      keys.add(def._key);
    }
  }
  for (const child of block.children ?? []) {
    if (typeof child === 'object' && child !== null && typeof (child as Record<string, unknown>)._key === 'string') {
      keys.add((child as Record<string, unknown>)._key as string);
    }
  }
  return keys;
}

function cloneBlocks(blocks: PortableTextBlock[]): PortableTextBlock[] {
  return structuredClone(blocks);
}

/**
 * Extracts bounded blocks and logical links from a Portable Text field.
 */
export function extractPortableTextDocument(
  blocks: PortableTextBlock[],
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
  const limitCheck = validateSizeLimits(blocks);
  if (!limitCheck.ok) {
    return limitCheck;
  }

  const outBlocks: ExtractedBlock[] = [];
  const outLinks: ExtractedLink[] = [];

  for (let idx = 0; idx < blocks.length; idx++) {
    const block = blocks[idx]!;
    const eligible = isEligibleTextBlock(block);
    const linkKeys = new Set(
      (block.markDefs ?? []).filter(isLinkMarkDef).map((d) => d._key),
    );
    const proj = block._type === 'block' ? projectBlockText(block, linkKeys) : null;
    const text = proj ? proj.norm : '';
    const blockType =
      block._type === 'block'
        ? `portable_text/${typeof block.style === 'string' && block.style !== '' ? block.style : 'normal'}`
        : `portable_text/${block._type}`;
    const blockId = typeof block._key === 'string' && block._key !== '' ? block._key : `pt_${idx}`;

    outBlocks.push({
      block_index: idx,
      block_id: blockId,
      block_type: blockType,
      field: fieldName,
      eligible,
      text,
      ineligible_reason: eligible ? null : 'unsupported_block',
    });

    if (eligible) {
      let occ = 0;
      for (const lnk of extractLogicalLinks(block, idx)) {
        outLinks.push({
          link_id: lnk.linkId,
          block_index: idx,
          block_id: blockId,
          field: fieldName,
          href: lnk.markDef.href,
          anchor_text: lnk.anchorText,
          rel: null,
          context_excerpt: text.slice(0, 280),
          occurrence: occ++,
          editable: lnk.anchorText !== '',
          supports_rel: false,
        });
      }
    }
  }

  return { ok: true, blocks: outBlocks, links: outLinks };
}

/**
 * Inserts a new Portable Text link markDef around the exact unique anchor inside `before_excerpt`.
 */
export function patchPortableTextInsert(
  blocks: PortableTextBlock[],
  params: {
    before_excerpt: string;
    anchor_text: string;
    target_url: string;
    rel?: string | null;
    blank?: boolean;
  },
): PatchEngineOutcome<PortableTextBlock[]> {
  const limitCheck = validateSizeLimits(blocks);
  if (!limitCheck.ok) {
    return limitCheck;
  }

  if (typeof params.rel === 'string' && params.rel.trim() !== '') {
    return {
      ok: false,
      code: 'unsupported_operation',
      message: 'EmDash Portable Text link markDefs do not support custom rel attributes.',
    };
  }

  const normExcerpt = normalizeVisibleText(params.before_excerpt);
  const normAnchor = normalizeVisibleText(params.anchor_text);

  if (normExcerpt === '' || normAnchor === '' || !isValidTargetUrl(params.target_url.trim())) {
    return {
      ok: false,
      code: 'invalid_input',
      message: 'Valid before_excerpt, anchor_text, and target_url are required.',
    };
  }

  const anchorOccurrences = countOccurrences(normExcerpt, normAnchor);
  if (anchorOccurrences === 0) {
    return { ok: false, code: 'anchor_not_in_excerpt', message: 'anchor_text was not found inside before_excerpt.' };
  }
  if (anchorOccurrences > 1) {
    return { ok: false, code: 'anchor_ambiguous', message: 'anchor_text occurred more than once inside before_excerpt.' };
  }

  const anchorRelStart = normExcerpt.indexOf(normAnchor);
  const anchorRelEnd = anchorRelStart + normAnchor.length - 1;

  interface InsertHit {
    blockIndex: number;
    anchorStartVis: number;
    anchorEndVis: number;
    proj: CharProjection;
  }

  const hits: InsertHit[] = [];
  let sawLinked = false;
  let sawUnsupported = false;

  for (let idx = 0; idx < blocks.length; idx++) {
    const block = blocks[idx]!;
    const linkKeys = new Set((block.markDefs ?? []).filter(isLinkMarkDef).map((d) => d._key));

    if (!isEligibleTextBlock(block)) {
      if (block._type === 'block') {
        const p = projectBlockText(block, linkKeys);
        if (p.norm.includes(normExcerpt)) {
          sawUnsupported = true;
        }
      }
      continue;
    }

    const proj = projectBlockText(block, linkKeys);
    let searchFrom = 0;

    while (true) {
      const pos = proj.norm.indexOf(normExcerpt, searchFrom);
      if (pos === -1) {
        break;
      }
      searchFrom = pos + 1;

      const aStart = pos + anchorRelStart;
      const aEnd = pos + anchorRelEnd;
      let touchesLinked = false;
      let touchesCode = false;

      for (let k = pos; k < pos + normExcerpt.length; k++) {
        if (proj.isCode[k]) {
          touchesCode = true;
        }
        if (proj.isLinked[k] && k >= aStart && k <= aEnd) {
          touchesLinked = true;
        }
      }

      if (touchesCode) {
        sawUnsupported = true;
        continue;
      }
      if (touchesLinked) {
        sawLinked = true;
        continue;
      }

      hits.push({ blockIndex: idx, anchorStartVis: aStart, anchorEndVis: aEnd, proj });
    }
  }

  if (hits.length > 1) {
    return { ok: false, code: 'excerpt_ambiguous', message: 'Excerpt matched more than once in eligible prose blocks.' };
  }
  if (hits.length === 0) {
    if (sawLinked) {
      return { ok: false, code: 'anchor_already_linked', message: 'Anchor text is already inside an existing link.' };
    }
    if (sawUnsupported) {
      return { ok: false, code: 'unsupported_block', message: 'Excerpt appeared only in a heading, code mark, or non-prose block.' };
    }
    return { ok: false, code: 'excerpt_not_found', message: 'Excerpt was not found in eligible Portable Text paragraphs.' };
  }

  const chosen = hits[0]!;
  const cloned = cloneBlocks(blocks);
  const targetBlock = cloned[chosen.blockIndex]!;
  const existingKeys = collectBlockKeys(targetBlock);
  const newMarkKey = generateFreshKey(existingKeys, 'lnk');
  const cleanHref = params.target_url.trim();

  const newMarkDef: PortableTextLinkMarkDef = {
    _type: 'link',
    _key: newMarkKey,
    href: cleanHref,
    ...(params.blank !== undefined ? { blank: params.blank } : {}),
  };

  targetBlock.markDefs = [...(targetBlock.markDefs ?? []), newMarkDef];

  const startSpanIdx = chosen.proj.spanIndex[chosen.anchorStartVis]!;
  const startCharOffset = chosen.proj.charStart[chosen.anchorStartVis]!;
  const endSpanIdx = chosen.proj.spanIndex[chosen.anchorEndVis]!;
  const endCharOffset = chosen.proj.charEnd[chosen.anchorEndVis]!;

  const oldChildren = Array.isArray(targetBlock.children) ? targetBlock.children : [];
  const nextChildren: Array<PortableTextSpan | Record<string, unknown>> = [];

  for (let sIdx = 0; sIdx < oldChildren.length; sIdx++) {
    const child = oldChildren[sIdx]!;

    if (sIdx < startSpanIdx || sIdx > endSpanIdx || !isSpan(child)) {
      nextChildren.push(child);
      continue;
    }

    const baseMarks = Array.isArray(child.marks) ? [...child.marks] : [];
    const linkedMarks = [...baseMarks, newMarkKey];

    const sliceStart = sIdx === startSpanIdx ? startCharOffset : 0;
    const sliceEnd = sIdx === endSpanIdx ? endCharOffset : child.text.length;

    const beforeText = child.text.slice(0, sliceStart);
    const middleText = child.text.slice(sliceStart, sliceEnd);
    const afterText = child.text.slice(sliceEnd);

    if (beforeText !== '') {
      nextChildren.push({
        _type: 'span',
        _key: generateFreshKey(existingKeys, 'sp'),
        text: beforeText,
        marks: [...baseMarks],
      });
    }

    if (middleText !== '') {
      nextChildren.push({
        _type: 'span',
        _key: generateFreshKey(existingKeys, 'sp'),
        text: middleText,
        marks: linkedMarks,
      });
    }

    if (afterText !== '') {
      nextChildren.push({
        _type: 'span',
        _key: generateFreshKey(existingKeys, 'sp'),
        text: afterText,
        marks: [...baseMarks],
      });
    }
  }

  targetBlock.children = nextChildren;
  const afterExcerpt = params.before_excerpt.replace(params.anchor_text, `[${params.anchor_text}](${cleanHref})`);

  return {
    ok: true,
    content: cloned,
    before_excerpt: params.before_excerpt,
    after_excerpt: afterExcerpt,
    block_index: chosen.blockIndex,
  };
}

/**
 * Updates an existing Portable Text link (href and/or anchor), cloning shared `markDef` keys so
 * sibling links referencing the same `markDef._key` remain untouched and preserving `blank`!
 */
export function patchPortableTextUpdate(
  blocks: PortableTextBlock[],
  params: {
    before_excerpt: string;
    link_id?: string | null;
    existing_href?: string | null;
    existing_anchor?: string | null;
    target_url?: string | null;
    new_anchor_text?: string | null;
    rel?: string | null;
  },
): PatchEngineOutcome<PortableTextBlock[]> {
  const limitCheck = validateSizeLimits(blocks);
  if (!limitCheck.ok) {
    return limitCheck;
  }

  if (params.rel !== undefined && params.rel !== null) {
    return {
      ok: false,
      code: 'unsupported_operation',
      message: 'EmDash Portable Text link markDefs do not support rel attributes.',
    };
  }

  const newHref = typeof params.target_url === 'string' && params.target_url.trim() !== '' ? params.target_url.trim() : null;
  const newAnchor = typeof params.new_anchor_text === 'string' && params.new_anchor_text.trim() !== '' ? params.new_anchor_text.trim() : null;

  if (newHref === null && newAnchor === null) {
    return { ok: false, code: 'invalid_input', message: 'Provide target_url or new_anchor_text for Portable Text link update.' };
  }

  if (newHref !== null && !isValidTargetUrl(newHref)) {
    return { ok: false, code: 'invalid_target_url', message: 'Target URL must be http, https, or a root-relative path.' };
  }

  if (newAnchor !== null) {
    if (/[\x00-\x1F\x7F\u0085\u2028\u2029]/.test(newAnchor)) {
      return { ok: false, code: 'invalid_input', message: 'new_anchor_text must be a single line without control characters.' };
    }
    if (newAnchor.length > 300) {
      return { ok: false, code: 'invalid_input', message: 'new_anchor_text must be 300 characters or fewer.' };
    }
  }

  const matched = findUniqueTargetLink(blocks, params);
  if (!matched.ok) {
    return matched;
  }

  const cloned = cloneBlocks(blocks);
  const block = cloned[matched.blockIndex]!;
  const existingKeys = collectBlockKeys(block);
  const oldKey = matched.link.markKey;
  const chosenSpanSet = new Set(matched.link.spanIndexes);

  // Check if any OTHER span in the block also references oldKey (Fable Section C shared markDef!).
  const children = Array.isArray(block.children) ? block.children : [];
  let sharedOutsideChosen = false;

  for (let i = 0; i < children.length; i++) {
    if (chosenSpanSet.has(i)) {
      continue;
    }
    const child = children[i];
    if (isSpan(child) && Array.isArray(child.marks) && child.marks.includes(oldKey)) {
      sharedOutsideChosen = true;
      break;
    }
  }

  let effectiveKey = oldKey;
  const markDefs = Array.isArray(block.markDefs) ? [...block.markDefs] : [];

  if (newHref !== null) {
    if (sharedOutsideChosen) {
      // Clone a fresh markDef preserving `blank` and any extra fields so the sibling link stays untouched!
      effectiveKey = generateFreshKey(existingKeys, 'lnk');
      markDefs.push({
        ...matched.link.markDef,
        _key: effectiveKey,
        href: newHref,
      });
    } else {
      for (let d = 0; d < markDefs.length; d++) {
        const def = markDefs[d]!;
        if (def._key === oldKey) {
          markDefs[d] = {
            ...def,
            href: newHref,
          };
          break;
        }
      }
    }
    block.markDefs = markDefs;
  }

  if (effectiveKey !== oldKey) {
    for (const sIdx of matched.link.spanIndexes) {
      const span = children[sIdx];
      if (isSpan(span) && Array.isArray(span.marks)) {
        span.marks = span.marks.map((m) => (m === oldKey ? effectiveKey : m));
      }
    }
  }

  if (newAnchor !== null) {
    // Collapse the chosen link's spans into a single span preserving common link key and first span's marks.
    const firstIdx = matched.link.spanIndexes[0]!;
    const lastIdx = matched.link.spanIndexes[matched.link.spanIndexes.length - 1]!;
    const firstSpan = children[firstIdx] as PortableTextSpan;
    const keptMarks = Array.isArray(firstSpan.marks) ? [...firstSpan.marks] : [effectiveKey];

    const replacementSpan: PortableTextSpan = {
      _type: 'span',
      _key: firstSpan._key || generateFreshKey(existingKeys, 'sp'),
      text: newAnchor,
      marks: keptMarks,
    };

    children.splice(firstIdx, lastIdx - firstIdx + 1, replacementSpan);
    block.children = children;
  }

  const finalHref = newHref ?? matched.link.markDef.href;
  const finalAnchor = newAnchor ?? matched.link.anchorText;

  return {
    ok: true,
    content: cloned,
    before_excerpt: params.before_excerpt,
    after_excerpt: `[${finalAnchor}](${finalHref})`,
    block_index: matched.blockIndex,
  };
}

/**
 * Unlinks an existing Portable Text link, preserving visible anchor text and inline decorators (`strong`/`em`).
 * Removes the `markDef` ONLY when no other span in the block still references it (Fable Section C).
 */
export function patchPortableTextRemove(
  blocks: PortableTextBlock[],
  params: {
    before_excerpt: string;
    link_id?: string | null;
    existing_href?: string | null;
    existing_anchor?: string | null;
  },
): PatchEngineOutcome<PortableTextBlock[]> {
  const limitCheck = validateSizeLimits(blocks);
  if (!limitCheck.ok) {
    return limitCheck;
  }

  const matched = findUniqueTargetLink(blocks, params);
  if (!matched.ok) {
    return matched;
  }

  const cloned = cloneBlocks(blocks);
  const block = cloned[matched.blockIndex]!;
  const targetKey = matched.link.markKey;
  const children = Array.isArray(block.children) ? block.children : [];

  for (const sIdx of matched.link.spanIndexes) {
    const child = children[sIdx];
    if (isSpan(child) && Array.isArray(child.marks)) {
      child.marks = child.marks.filter((m) => m !== targetKey);
    }
  }

  // Check if any remaining span in this block still uses targetKey.
  const stillReferenced = children.some(
    (child) => isSpan(child) && Array.isArray(child.marks) && child.marks.includes(targetKey),
  );

  if (!stillReferenced && Array.isArray(block.markDefs)) {
    block.markDefs = block.markDefs.filter((def) => def._key !== targetKey);
  }

  return {
    ok: true,
    content: cloned,
    before_excerpt: params.before_excerpt,
    after_excerpt: params.before_excerpt,
    block_index: matched.blockIndex,
  };
}

function findUniqueTargetLink(
  blocks: PortableTextBlock[],
  params: {
    before_excerpt: string;
    link_id?: string | null;
    existing_href?: string | null;
    existing_anchor?: string | null;
  },
): { ok: true; blockIndex: number; link: LogicalLink } | { ok: false; code: string; message: string } {
  const normExcerpt = normalizeVisibleText(params.before_excerpt);
  if (normExcerpt === '') {
    return { ok: false, code: 'invalid_input', message: 'before_excerpt is required.' };
  }

  const targetLinkId = typeof params.link_id === 'string' && params.link_id.trim() !== '' ? params.link_id.trim() : null;
  const targetHref = typeof params.existing_href === 'string' && params.existing_href.trim() !== '' ? params.existing_href.trim() : null;
  const targetAnchor = typeof params.existing_anchor === 'string' && params.existing_anchor.trim() !== ''
    ? normalizeVisibleText(params.existing_anchor)
    : null;

  if (targetLinkId === null && targetHref === null) {
    return { ok: false, code: 'invalid_input', message: 'Provide link_id or existing_href to select the link.' };
  }

  const matchedBlocks: Array<{ blockIndex: number; start: number; end: number; proj: CharProjection }> = [];

  for (let idx = 0; idx < blocks.length; idx++) {
    const block = blocks[idx]!;
    if (!isEligibleTextBlock(block)) {
      continue;
    }

    const linkKeys = new Set((block.markDefs ?? []).filter(isLinkMarkDef).map((d) => d._key));
    const proj = projectBlockText(block, linkKeys);
    let from = 0;

    while (true) {
      const pos = proj.norm.indexOf(normExcerpt, from);
      if (pos === -1) {
        break;
      }
      from = pos + 1;
      matchedBlocks.push({ blockIndex: idx, start: pos, end: pos + normExcerpt.length - 1, proj });
    }
  }

  if (matchedBlocks.length === 0) {
    return { ok: false, code: 'excerpt_not_found', message: 'before_excerpt was not found in eligible Portable Text blocks.' };
  }
  if (matchedBlocks.length > 1) {
    return { ok: false, code: 'excerpt_ambiguous', message: 'before_excerpt matched more than once. Provide a longer excerpt.' };
  }

  const hit = matchedBlocks[0]!;
  const block = blocks[hit.blockIndex]!;
  const spanIndicesInExcerpt = new Set<number>();

  for (let k = hit.start; k <= hit.end; k++) {
    spanIndicesInExcerpt.add(hit.proj.spanIndex[k]!);
  }

  const logicalLinks = extractLogicalLinks(block, hit.blockIndex);
  const candidates = logicalLinks.filter((lnk) => {
    const overlapsExcerpt = lnk.spanIndexes.some((si) => spanIndicesInExcerpt.has(si));
    if (!overlapsExcerpt) {
      return false;
    }
    if (targetLinkId !== null && lnk.linkId !== targetLinkId) {
      return false;
    }
    if (targetHref !== null && !hrefsMatch(lnk.markDef.href, targetHref)) {
      return false;
    }
    if (targetAnchor !== null && lnk.anchorText !== targetAnchor) {
      return false;
    }
    return true;
  });

  if (candidates.length === 0) {
    return { ok: false, code: 'link_not_found', message: 'No matching link was found inside before_excerpt.' };
  }
  if (candidates.length > 1) {
    return { ok: false, code: 'link_ambiguous', message: 'More than one matching link was found inside before_excerpt. Pass link_id.' };
  }

  return { ok: true, blockIndex: hit.blockIndex, link: candidates[0]! };
}

function hrefsMatch(actual: string, expected: string): boolean {
  return normalizeComparableHref(actual) === normalizeComparableHref(expected);
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle === '') {
    return 0;
  }
  let count = 0;
  let from = 0;
  while (true) {
    const pos = haystack.indexOf(needle, from);
    if (pos === -1) {
      return count;
    }
    count++;
    from = pos + 1;
  }
}
