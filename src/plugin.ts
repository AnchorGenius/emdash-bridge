import {
  authorizeBridgeRequest,
  KV_TOKEN_HINT,
  rotateBridgeToken,
  sha256Hex,
  signWebhookV2,
} from './auth.ts';
import {
  extractMarkdownDocument,
  patchMarkdownInsert,
  patchMarkdownUpdateOrRemove,
} from './markdown-patcher.ts';
import {
  computeFieldRevision,
  extractPortableTextDocument,
  normalizeComparableHref,
  normalizeVisibleText,
  patchPortableTextInsert,
  patchPortableTextRemove,
  patchPortableTextUpdate,
} from './portable-text.ts';
import type {
  Block,
  BlockResponse,
  EmDashCollectionSchema,
  EmDashContentItem,
  ExtractedBlock,
  ExtractedLink,
  PluginContext,
  PluginResponse,
  PortableTextBlock,
  SandboxedPlugin,
  SandboxedRouteContext,
  StorageData,
} from './types.ts';

export const PLUGIN_VERSION = '1.1.1';
export const PROTOCOL_VERSION = '2.0';
export const ANCHORGENIUS_WEBHOOK_ORIGIN = 'https://anchorgenius.com';

const SETTING_INTEGRATION_ID = 'integration_id';
const SETTING_WEBHOOK_SECRET = 'webhook_secret';
const SETTING_COLLECTION_ROUTES = 'collection_routes';
const KV_INTEGRATION_ID = 'settings:integration_id';
const KV_COLLECTION_ROUTES = 'settings:collection_routes';
const KV_BACKFILL_CURSOR = 'url_index:backfill_cursor';
const KV_URL_INDEX_COUNT = 'url_index:approx_count';
const CRON_TASK_NAME = 'url_index_backfill';
const MAX_BLOCKS_RETURNED = 200;
const MAX_LINKS_RETURNED = 200;
const MAX_WEBHOOK_RETRIES = 3;
const MAX_ADMIN_PROPOSALS = 15;
const MAX_META_TITLE_CHARS = 300;
const MAX_META_DESCRIPTION_CHARS = 600;
const ACTIVE_IDEMPOTENT_STATUSES = new Set(['pending', 'applied', 'published']);
// Keep each cron tick strictly under Cloudflare Workers' 30-subrequest budget (<= 24 ops/tick).
const BACKFILL_PAGE_SIZE = 6;

export interface PluginRuntimeOptions {
  /** Allow http:// requests ONLY in local unit tests or localhost dev harnesses. */
  allowInsecureLocal?: boolean;
  /** Override retry delay in ms (for fast deterministic unit tests). */
  webhookRetryDelayMs?: number;
}

function randomHex(byteCount: number): string {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Builds the EmDash 1.x raw route response object (`pluginResponse()` wire contract).
 * EmDash strips non-allowlisted headers and automatically adds `Cache-Control: private, no-store`,
 * `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox; default-src 'none'`, and
 * `Referrer-Policy: no-referrer`.
 */
function jsonRawResponse(status: number, body: Record<string, unknown>): PluginResponse {
  return {
    __emdashPluginResponse: true,
    status,
    headers: [['content-type', 'application/json; charset=utf-8']],
    body: {
      kind: 'text',
      value: JSON.stringify(body),
    },
  };
}

function queryParam(routeCtx: SandboxedRouteContext, key: string): string {
  if (routeCtx.input && typeof routeCtx.input === 'object' && !Array.isArray(routeCtx.input)) {
    const raw = (routeCtx.input as Record<string, unknown>)[key];
    if (Array.isArray(raw)) {
      if (typeof raw[0] === 'string' && raw[0].trim() !== '') {
        return raw[0].trim();
      }
    } else if (typeof raw === 'string' && raw.trim() !== '') {
      return raw.trim();
    }
  }

  try {
    const val = new URL(routeCtx.request.url).searchParams.get(key);
    return val ? val.trim() : '';
  } catch {
    return '';
  }
}

function bodyRecord(routeCtx: SandboxedRouteContext): Record<string, unknown> {
  return routeCtx.input && typeof routeCtx.input === 'object' && !Array.isArray(routeCtx.input)
    ? (routeCtx.input as Record<string, unknown>)
    : {};
}

export function normalizeUrlPath(rawUrlOrPath: string): string {
  const trimmed = rawUrlOrPath.trim();
  let pathname = trimmed;

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      pathname = new URL(trimmed).pathname;
    } catch {
      pathname = trimmed;
    }
  } else {
    const qIdx = pathname.indexOf('?');
    if (qIdx !== -1) pathname = pathname.slice(0, qIdx);
    const hIdx = pathname.indexOf('#');
    if (hIdx !== -1) pathname = pathname.slice(0, hIdx);
  }

  pathname = pathname.replace(/\/{2,}/g, '/');
  if (!pathname.startsWith('/')) {
    pathname = `/${pathname}`;
  }
  const stripped = pathname.replace(/\/+$/, '');
  return stripped === '' ? '/' : stripped;
}

function computePatternUrlPath(
  collection: string,
  item: EmDashContentItem,
  routePatterns: Record<string, string>,
  schemaUrlPattern?: string | null,
): string {
  const pattern =
    routePatterns[collection] ??
    (typeof schemaUrlPattern === 'string' && schemaUrlPattern.trim() !== ''
      ? schemaUrlPattern.trim()
      : `/${collection}/{slug}`);
  const slug = String(item.slug ?? item.id).replace(/^\/+|\/+$/g, '');
  let path: string;
  if (pattern.includes('{slug}')) {
    path = pattern.replace('{slug}', slug);
  } else if (pattern.includes('[slug]')) {
    path = pattern.replace('[slug]', slug);
  } else if (pattern.includes(':slug')) {
    path = pattern.replace(':slug', slug);
  } else {
    path = `${pattern.replace(/\/+$/, '')}/${slug}`;
  }

  if (item.locale && item.locale.trim() !== '') {
    const loc = item.locale.trim().replace(/^\/+|\/+$/g, '');
    if (!path.startsWith(`/${loc}/`) && path !== `/${loc}`) {
      path = `/${loc}${path.startsWith('/') ? path : `/${path}`}`;
    }
  }

  return normalizeUrlPath(path);
}

async function resolveItemUrlPath(
  ctx: PluginContext,
  collection: string,
  item: EmDashContentItem,
  routePatterns: Record<string, string>,
  colSchema?: EmDashCollectionSchema | null,
): Promise<string> {
  if (ctx.content?.getPublicUrl) {
    try {
      const publicUrl = await ctx.content.getPublicUrl(collection, item.id);
      if (typeof publicUrl === 'string' && publicUrl.trim() !== '') {
        return normalizeUrlPath(publicUrl);
      }
    } catch {
      // Fall back to configured or schema URL pattern below.
    }
  }

  return computePatternUrlPath(collection, item, routePatterns, colSchema?.urlPattern ?? null);
}

function contentKeyOf(collection: string, id: string): string {
  return `${collection}:${id}`;
}

function detectRichField(
  item: EmDashContentItem,
  requestedField: string | null,
): { fieldName: string; format: 'portable_text' | 'markdown'; value: PortableTextBlock[] | string } | null {
  const candidates = requestedField
    ? [requestedField]
    : ['body', 'content', 'richText', 'markdown', 'text'];

  for (const name of candidates) {
    const val = item.data[name];
    if (Array.isArray(val)) {
      return { fieldName: name, format: 'portable_text', value: val as PortableTextBlock[] };
    }
    if (typeof val === 'string') {
      return { fieldName: name, format: 'markdown', value: val };
    }
  }

  return null;
}

function isPublishedStatus(status: string): boolean {
  return status === 'published' || status === 'publish';
}

function parseRoutePatternsStrict(
  raw: unknown,
): { ok: true; patterns: Record<string, string> } | { ok: false; message: string } {
  if (raw === null || raw === undefined) {
    return { ok: true, patterns: {} };
  }

  let obj: unknown = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === '') {
      return { ok: true, patterns: {} };
    }
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return { ok: false, message: 'collection_routes must be valid JSON mapping collection slugs to URL patterns.' };
    }
  }

  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { ok: false, message: 'collection_routes must be a JSON object mapping collection slugs to URL patterns.' };
  }

  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const key = k.trim();
    if (key === '') {
      return { ok: false, message: 'collection_routes keys must be non-empty collection slugs.' };
    }
    if (typeof v !== 'string' || v.trim() === '') {
      return { ok: false, message: `collection_routes["${key}"] must be a non-empty URL pattern string.` };
    }
    clean[key] = v.trim();
  }

  return { ok: true, patterns: clean };
}

async function readNonSecretSettingString(ctx: PluginContext, settingKey: string, kvFallbackKey: string): Promise<string | null> {
  if (ctx.settings) {
    const fromSettings = await ctx.settings.get<unknown>(settingKey);
    return typeof fromSettings === 'string' && fromSettings.trim() !== '' ? fromSettings.trim() : null;
  }
  const fromKv = await ctx.kv.get<unknown>(kvFallbackKey);
  return typeof fromKv === 'string' && fromKv.trim() !== '' ? fromKv.trim() : null;
}

async function readWebhookSecret(ctx: PluginContext): Promise<string | null> {
  if (!ctx.settings) {
    return null;
  }
  const fromSettings = await ctx.settings.get<unknown>(SETTING_WEBHOOK_SECRET);
  return typeof fromSettings === 'string' && fromSettings.trim() !== '' ? fromSettings.trim() : null;
}

async function getRoutePatterns(ctx: PluginContext): Promise<Record<string, string>> {
  const raw = ctx.settings
    ? await ctx.settings.get<unknown>(SETTING_COLLECTION_ROUTES)
    : await ctx.kv.get<unknown>(KV_COLLECTION_ROUTES);
  const parsed = parseRoutePatternsStrict(raw);
  if (!parsed.ok) {
    ctx.log.warn('Ignoring malformed collection_routes setting', { reason: parsed.message });
    return {};
  }
  return parsed.patterns;
}

async function adjustUrlIndexCount(ctx: PluginContext, delta: number): Promise<void> {
  if (delta === 0) return;
  const current = await ctx.kv.get<number>(KV_URL_INDEX_COUNT);
  const next = Math.max(0, (typeof current === 'number' && Number.isFinite(current) ? current : 0) + delta);
  await ctx.kv.set(KV_URL_INDEX_COUNT, next);
}

async function upsertUrlIndexEntry(
  ctx: PluginContext,
  collection: string,
  item: EmDashContentItem,
  preloadedPatterns?: Record<string, string>,
  preloadedSchema?: EmDashCollectionSchema | null,
): Promise<number> {
  const urlIndex = ctx.storage.url_index;
  if (!urlIndex) return 0;

  const contentKey = contentKeyOf(collection, item.id);

  if (!isPublishedStatus(item.status)) {
    const removed = await urlIndex.delete(contentKey);
    return removed ? -1 : 0;
  }

  const patterns = preloadedPatterns ?? (await getRoutePatterns(ctx));
  const schema = preloadedSchema !== undefined ? preloadedSchema : (await ctx.schema?.getCollection(collection)) ?? null;
  const urlPath = await resolveItemUrlPath(ctx, collection, item, patterns, schema);
  const existing = await urlIndex.get(contentKey);

  // Using contentKey as the storage ID guarantees stale slug rows are overwritten atomically in one put().
  await urlIndex.put(contentKey, {
    urlPath,
    contentKey,
    collection,
    itemId: item.id,
    slug: item.slug ?? item.id,
    locale: item.locale ?? null,
    updatedAt: new Date().toISOString(),
  });

  return existing ? 0 : 1;
}

async function deleteUrlIndexEntry(ctx: PluginContext, collection: string, id: string): Promise<void> {
  const urlIndex = ctx.storage.url_index;
  if (!urlIndex) return;

  const removed = await urlIndex.delete(contentKeyOf(collection, id));
  if (removed) {
    await adjustUrlIndexCount(ctx, -1);
  }
}

/**
 * O(1) URL resolution via `ctx.storage.url_index` so sites with 5,000+ entries never scan `ctx.content.list()`
 * on a request path.
 */
async function resolvePublishedItemByUrl(
  ctx: PluginContext,
  rawUrl: string,
): Promise<{ item: EmDashContentItem; collection: string; urlPath: string } | null> {
  const urlIndex = ctx.storage.url_index;
  if (!urlIndex || !ctx.content) return null;

  const urlPath = normalizeUrlPath(rawUrl);
  const queryResult = await urlIndex.query({ where: { urlPath }, limit: 2 });

  if (queryResult.items.length !== 1) {
    return null;
  }

  const row = queryResult.items[0]!.data;
  const collection = typeof row.collection === 'string' ? row.collection : '';
  const itemId = typeof row.itemId === 'string' ? row.itemId : '';
  if (!collection || !itemId) {
    return null;
  }

  const item = await ctx.content.get(collection, itemId);
  if (!item || !isPublishedStatus(item.status)) {
    return null;
  }

  // Verify the live entry still maps to this exact URL path (guards against stale index after slug edit).
  const patterns = await getRoutePatterns(ctx);
  const schema = (await ctx.schema?.getCollection(collection)) ?? null;
  const liveUrlPath = await resolveItemUrlPath(ctx, collection, item, patterns, schema);
  if (liveUrlPath !== urlPath) {
    await upsertUrlIndexEntry(ctx, collection, item, patterns, schema);
    return null;
  }

  return { item, collection, urlPath };
}

function siteBaseUrl(ctx: PluginContext, requestUrl?: string): string {
  const fromSite = typeof ctx.site?.url === 'string' ? ctx.site.url.trim().replace(/\/+$/, '') : '';
  if (fromSite !== '') {
    return fromSite;
  }
  if (requestUrl) {
    try {
      return new URL(requestUrl).origin;
    } catch {
      return '';
    }
  }
  return '';
}

function buildEditProposalsUrl(ctx: PluginContext, requestUrl: string): string {
  const slug = ctx.plugin?.id || 'anchorgenius-bridge';
  const origin = siteBaseUrl(ctx, requestUrl);
  return `${origin}/_emdash/admin/plugins/${slug}/proposals`;
}

function hasEditorPermission(routeCtx: SandboxedRouteContext): boolean {
  const user = routeCtx.user;
  if (!user) return false;
  if (Array.isArray(user.permissions)) {
    return (
      user.permissions.includes('content:edit_any') ||
      user.permissions.includes('admin') ||
      user.permissions.includes('*')
    );
  }
  if (typeof user.role === 'number') {
    return user.role >= 40;
  }
  return false;
}

function hasAdminPermission(routeCtx: SandboxedRouteContext): boolean {
  const user = routeCtx.user;
  if (!user) return false;
  if (Array.isArray(user.permissions)) {
    return (
      user.permissions.includes('plugins:manage') ||
      user.permissions.includes('admin') ||
      user.permissions.includes('*')
    );
  }
  if (typeof user.role === 'number') {
    return user.role >= 50;
  }
  return false;
}

function applyLinkPatchToField(
  field: { format: 'portable_text' | 'markdown'; value: PortableTextBlock[] | string },
  operation: 'insert' | 'update' | 'remove',
  params: Record<string, unknown>,
) {
  const before_excerpt = typeof params.before_excerpt === 'string' ? params.before_excerpt : '';

  if (field.format === 'portable_text') {
    const blocks = field.value as PortableTextBlock[];
    if (operation === 'insert') {
      return patchPortableTextInsert(blocks, {
        before_excerpt,
        anchor_text: typeof params.anchor_text === 'string' ? params.anchor_text : '',
        target_url: typeof params.target_url === 'string' ? params.target_url : '',
        rel: typeof params.rel === 'string' ? params.rel : null,
      });
    }
    if (operation === 'update') {
      return patchPortableTextUpdate(blocks, {
        before_excerpt,
        link_id: typeof params.link_id === 'string' ? params.link_id : null,
        existing_href: typeof params.existing_href === 'string' ? params.existing_href : null,
        existing_anchor: typeof params.existing_anchor === 'string' ? params.existing_anchor : null,
        target_url: typeof params.target_url === 'string' ? params.target_url : null,
        new_anchor_text: typeof params.new_anchor_text === 'string' ? params.new_anchor_text : null,
        rel: params.rel !== undefined ? (typeof params.rel === 'string' ? params.rel : null) : undefined,
      });
    }
    return patchPortableTextRemove(blocks, {
      before_excerpt,
      link_id: typeof params.link_id === 'string' ? params.link_id : null,
      existing_href: typeof params.existing_href === 'string' ? params.existing_href : null,
      existing_anchor: typeof params.existing_anchor === 'string' ? params.existing_anchor : null,
    });
  }

  const md = field.value as string;
  if (operation === 'insert') {
    return patchMarkdownInsert(md, {
      before_excerpt,
      anchor_text: typeof params.anchor_text === 'string' ? params.anchor_text : '',
      target_url: typeof params.target_url === 'string' ? params.target_url : '',
      rel: typeof params.rel === 'string' ? params.rel : null,
    });
  }
  return patchMarkdownUpdateOrRemove(md, operation, {
    before_excerpt,
    link_id: typeof params.link_id === 'string' ? params.link_id : null,
    existing_href: typeof params.existing_href === 'string' ? params.existing_href : null,
    existing_anchor: typeof params.existing_anchor === 'string' ? params.existing_anchor : null,
    target_url: typeof params.target_url === 'string' ? params.target_url : null,
    new_anchor_text: typeof params.new_anchor_text === 'string' ? params.new_anchor_text : null,
    rel: params.rel !== undefined ? (typeof params.rel === 'string' ? params.rel : null) : undefined,
  });
}

interface LinkSignature {
  href: string;
  anchor: string;
}

interface VerifySnapshot {
  operation: 'insert' | 'update' | 'remove';
  excerpt: string;
  beforeLink: LinkSignature | null;
  afterLink: LinkSignature | null;
  afterLinkExcerptCount: number;
  afterLinkTotalCount: number;
  beforeLinkAfterExcerptCount: number;
  beforeLinkAfterTotalCount: number;
}

function linkSignatureKey(href: string, anchor: string): string {
  return `${normalizeComparableHref(href)}\0${normalizeVisibleText(anchor)}`;
}

function linkMatchesSignature(link: ExtractedLink, sig: LinkSignature): boolean {
  return (
    normalizeComparableHref(link.href) === normalizeComparableHref(sig.href) &&
    normalizeVisibleText(link.anchor_text) === normalizeVisibleText(sig.anchor)
  );
}

function signaturesEqual(a: LinkSignature, b: LinkSignature): boolean {
  return (
    normalizeComparableHref(a.href) === normalizeComparableHref(b.href) &&
    normalizeVisibleText(a.anchor) === normalizeVisibleText(b.anchor)
  );
}

function countLinksMatchingSignature(links: ExtractedLink[], sig: LinkSignature | null): number {
  if (!sig) return 0;
  let count = 0;
  for (const l of links) {
    if (linkMatchesSignature(l, sig)) count++;
  }
  return count;
}

function findMatchingBlockIndexes(blocks: ExtractedBlock[], excerpt: string): Set<number> {
  const out = new Set<number>();
  if (excerpt === '') return out;
  for (const b of blocks) {
    if (b.eligible && b.text.includes(excerpt)) {
      out.add(b.block_index);
    }
  }
  return out;
}

function buildVerifySnapshot(
  beforeExtracted: { blocks: ExtractedBlock[]; links: ExtractedLink[] },
  afterExtracted: { blocks: ExtractedBlock[]; links: ExtractedLink[] },
  blockIndex: number,
  operation: 'insert' | 'update' | 'remove',
  proposal: StorageData,
): VerifySnapshot {
  const beforeBlockLinks = beforeExtracted.links.filter((l) => l.block_index === blockIndex);
  const afterBlockLinks = afterExtracted.links.filter((l) => l.block_index === blockIndex);

  const beforeCounts = new Map<string, { count: number; sig: LinkSignature }>();
  for (const l of beforeBlockLinks) {
    const sig: LinkSignature = {
      href: normalizeComparableHref(l.href),
      anchor: normalizeVisibleText(l.anchor_text),
    };
    const key = linkSignatureKey(sig.href, sig.anchor);
    const cur = beforeCounts.get(key);
    if (cur) cur.count++;
    else beforeCounts.set(key, { count: 1, sig });
  }

  const afterCounts = new Map<string, { count: number; sig: LinkSignature }>();
  for (const l of afterBlockLinks) {
    const sig: LinkSignature = {
      href: normalizeComparableHref(l.href),
      anchor: normalizeVisibleText(l.anchor_text),
    };
    const key = linkSignatureKey(sig.href, sig.anchor);
    const cur = afterCounts.get(key);
    if (cur) cur.count++;
    else afterCounts.set(key, { count: 1, sig });
  }

  let beforeLink: LinkSignature | null = null;
  for (const [key, entry] of beforeCounts.entries()) {
    const afterCount = afterCounts.get(key)?.count ?? 0;
    if (entry.count > afterCount) {
      beforeLink = entry.sig;
      break;
    }
  }

  let afterLink: LinkSignature | null = null;
  for (const [key, entry] of afterCounts.entries()) {
    const beforeCount = beforeCounts.get(key)?.count ?? 0;
    if (entry.count > beforeCount) {
      afterLink = entry.sig;
      break;
    }
  }

  // Fallback for a no-op update where href and anchor text were unchanged.
  if (operation === 'update' && afterLink === null) {
    const fallbackHref =
      typeof proposal.target_url === 'string' && proposal.target_url.trim() !== ''
        ? normalizeComparableHref(proposal.target_url)
        : typeof proposal.existing_href === 'string' && proposal.existing_href.trim() !== ''
          ? normalizeComparableHref(proposal.existing_href)
          : '';
    const fallbackAnchor =
      typeof proposal.new_anchor_text === 'string' && proposal.new_anchor_text.trim() !== ''
        ? normalizeVisibleText(proposal.new_anchor_text)
        : typeof proposal.existing_anchor === 'string' && proposal.existing_anchor.trim() !== ''
          ? normalizeVisibleText(proposal.existing_anchor)
          : '';
    if (fallbackHref !== '' && fallbackAnchor !== '') {
      afterLink = { href: fallbackHref, anchor: fallbackAnchor };
    }
  }

  const rawBeforeExcerpt = typeof proposal.before_excerpt === 'string' ? normalizeVisibleText(proposal.before_excerpt) : '';
  let excerpt = rawBeforeExcerpt;
  if (operation === 'update' && beforeLink && afterLink && beforeLink.anchor !== afterLink.anchor) {
    const first = rawBeforeExcerpt.indexOf(beforeLink.anchor);
    if (first !== -1 && rawBeforeExcerpt.indexOf(beforeLink.anchor, first + 1) === -1) {
      excerpt = rawBeforeExcerpt.replace(beforeLink.anchor, afterLink.anchor);
    } else {
      excerpt = afterExtracted.blocks.find((b) => b.block_index === blockIndex)?.text ?? '';
    }
  }

  const matchingBlocks = findMatchingBlockIndexes(afterExtracted.blocks, excerpt);
  const matchingBlockLinks = afterExtracted.links.filter((l) => matchingBlocks.has(l.block_index));

  return {
    operation,
    excerpt,
    beforeLink,
    afterLink,
    afterLinkExcerptCount: countLinksMatchingSignature(matchingBlockLinks, afterLink),
    afterLinkTotalCount: countLinksMatchingSignature(afterExtracted.links, afterLink),
    beforeLinkAfterExcerptCount: countLinksMatchingSignature(matchingBlockLinks, beforeLink),
    beforeLinkAfterTotalCount: countLinksMatchingSignature(afterExtracted.links, beforeLink),
  };
}

function isVerifySnapshot(val: unknown): val is VerifySnapshot {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const v = val as Record<string, unknown>;
  return (
    (v.operation === 'insert' || v.operation === 'update' || v.operation === 'remove') &&
    typeof v.excerpt === 'string' &&
    typeof v.afterLinkExcerptCount === 'number' &&
    typeof v.afterLinkTotalCount === 'number' &&
    typeof v.beforeLinkAfterExcerptCount === 'number' &&
    typeof v.beforeLinkAfterTotalCount === 'number'
  );
}

function verifyAppliedChangePresentInItem(item: EmDashContentItem, proposal: StorageData): boolean {
  const fieldName = typeof proposal.field === 'string' ? proposal.field : 'body';
  const field = detectRichField(item, fieldName);
  if (!field) return false;

  const extracted =
    field.format === 'portable_text'
      ? extractPortableTextDocument(field.value as PortableTextBlock[])
      : extractMarkdownDocument(field.value as string);
  if (!extracted.ok) return false;

  if (isVerifySnapshot(proposal.verifySnapshot)) {
    const snap = proposal.verifySnapshot;
    const matchingBlocks = findMatchingBlockIndexes(extracted.blocks, snap.excerpt);
    const matchingBlockLinks = extracted.links.filter((l) => matchingBlocks.has(l.block_index));

    if (snap.operation === 'insert') {
      if (!snap.afterLink) return false;
      if (matchingBlocks.size > 0) {
        return countLinksMatchingSignature(matchingBlockLinks, snap.afterLink) >= snap.afterLinkExcerptCount;
      }
      return countLinksMatchingSignature(extracted.links, snap.afterLink) >= snap.afterLinkTotalCount;
    }

    if (snap.operation === 'remove') {
      if (!snap.beforeLink) return false;
      if (matchingBlocks.size > 0) {
        return countLinksMatchingSignature(matchingBlockLinks, snap.beforeLink) <= snap.beforeLinkAfterExcerptCount;
      }
      return countLinksMatchingSignature(extracted.links, snap.beforeLink) <= snap.beforeLinkAfterTotalCount;
    }

    // update
    if (!snap.afterLink) return false;
    const beforeDistinct = snap.beforeLink !== null && !signaturesEqual(snap.beforeLink, snap.afterLink);
    if (matchingBlocks.size > 0) {
      const hasAfter = countLinksMatchingSignature(matchingBlockLinks, snap.afterLink) >= snap.afterLinkExcerptCount;
      const oldGone =
        !beforeDistinct ||
        countLinksMatchingSignature(matchingBlockLinks, snap.beforeLink) <= snap.beforeLinkAfterExcerptCount;
      return hasAfter && oldGone;
    }
    const hasAfter = countLinksMatchingSignature(extracted.links, snap.afterLink) >= snap.afterLinkTotalCount;
    const oldGone =
      !beforeDistinct ||
      countLinksMatchingSignature(extracted.links, snap.beforeLink) <= snap.beforeLinkAfterTotalCount;
    return hasAfter && oldGone;
  }

  // Legacy fallback for pre-1.1.1 proposal records without verifySnapshot.
  const operation = typeof proposal.operation === 'string' ? proposal.operation : 'insert';
  const expectedHref =
    typeof proposal.target_url === 'string' && proposal.target_url.trim() !== ''
      ? normalizeComparableHref(proposal.target_url)
      : typeof proposal.existing_href === 'string' && proposal.existing_href.trim() !== ''
        ? normalizeComparableHref(proposal.existing_href)
        : '';
  const expectedAnchor =
    operation === 'update' && typeof proposal.new_anchor_text === 'string' && proposal.new_anchor_text.trim() !== ''
      ? normalizeVisibleText(proposal.new_anchor_text)
      : operation === 'insert' && typeof proposal.anchor_text === 'string' && proposal.anchor_text.trim() !== ''
        ? normalizeVisibleText(proposal.anchor_text)
        : typeof proposal.existing_anchor === 'string' && proposal.existing_anchor.trim() !== ''
          ? normalizeVisibleText(proposal.existing_anchor)
          : null;

  if (expectedHref === '' && expectedAnchor === null) {
    return false;
  }

  const matchesLink = (href: string, anchor: string): boolean => {
    const hrefOk = expectedHref === '' || normalizeComparableHref(href) === expectedHref;
    const anchorOk = expectedAnchor === null || normalizeVisibleText(anchor) === expectedAnchor;
    return hrefOk && anchorOk;
  };

  if (operation === 'remove') {
    return !extracted.links.some((l) => matchesLink(l.href, l.anchor_text));
  }

  return extracted.links.some((l) => matchesLink(l.href, l.anchor_text));
}

async function deliverPublishWebhook(
  ctx: PluginContext,
  payload: Record<string, unknown>,
  retryDelayMs: number,
): Promise<{ sent: boolean; status?: number; reason?: string }> {
  if (!ctx.http) {
    return { sent: false, reason: 'http_unavailable' };
  }

  const [integrationId, secret] = await Promise.all([
    readNonSecretSettingString(ctx, SETTING_INTEGRATION_ID, KV_INTEGRATION_ID),
    readWebhookSecret(ctx),
  ]);

  if (!integrationId || !/^\d+$/.test(integrationId) || !secret) {
    return { sent: false, reason: 'webhook_not_configured' };
  }

  const url = `${ANCHORGENIUS_WEBHOOK_ORIGIN}/api/v1/webhooks/emdash/${integrationId}`;
  const body = JSON.stringify(payload);
  const deliveryId = randomHex(12);

  let lastStatus: number | undefined;
  let lastReason = 'network_error';

  for (let attempt = 1; attempt <= MAX_WEBHOOK_RETRIES; attempt++) {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = await signWebhookV2(integrationId, timestamp, deliveryId, body, secret);

    try {
      const response = await ctx.http.fetch(url, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          'X-Webhook-Version': '2',
          'X-Webhook-Timestamp': timestamp,
          'X-Webhook-Delivery': deliveryId,
          'X-Webhook-Signature': signature,
        },
        body,
      });

      lastStatus = response.status;

      // Refuse redirects explicitly even if a runtime fetch adapter returns raw 3xx status codes.
      if (response.status >= 300 && response.status < 400) {
        ctx.log.warn('AnchorGenius webhook refused redirect response', { status: response.status });
        return { sent: false, status: response.status, reason: 'redirect_refused' };
      }

      if (response.ok) {
        return { sent: true, status: response.status };
      }

      if (response.status >= 400 && response.status < 500) {
        return { sent: false, status: response.status, reason: `http_${response.status}` };
      }

      lastReason = `http_${response.status}`;
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'fetch_failed';
      if (msg.toLowerCase().includes('redirect')) {
        return { sent: false, reason: 'redirect_refused' };
      }
      lastReason = msg;
    }

    if (attempt < MAX_WEBHOOK_RETRIES && retryDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs * Math.pow(2, attempt - 1)));
    }
  }

  return { sent: false, status: lastStatus, reason: lastReason };
}

async function runBoundedBackfillTick(ctx: PluginContext): Promise<{ processed: number; collection: string | null }> {
  if (!ctx.schema || !ctx.content) {
    return { processed: 0, collection: null };
  }
  const collections = await ctx.schema.listCollections();
  if (collections.length === 0) {
    return { processed: 0, collection: null };
  }

  const cursorState = (await ctx.kv.get<{ collectionIndex: number; cursor?: string }>(KV_BACKFILL_CURSOR)) ?? {
    collectionIndex: 0,
  };
  const patterns = await getRoutePatterns(ctx);

  const colIdx = cursorState.collectionIndex < collections.length ? cursorState.collectionIndex : 0;
  const collection = collections[colIdx]!;
  const page = await ctx.content.list(collection.slug, {
    limit: BACKFILL_PAGE_SIZE,
    ...(cursorState.cursor ? { cursor: cursorState.cursor } : {}),
    where: { status: 'published' },
  });

  let totalDelta = 0;
  for (const item of page.items) {
    totalDelta += await upsertUrlIndexEntry(ctx, collection.slug, item, patterns, collection);
  }
  await adjustUrlIndexCount(ctx, totalDelta);

  if (!page.hasMore || !page.cursor) {
    await ctx.kv.set(KV_BACKFILL_CURSOR, {
      collectionIndex: (colIdx + 1) % collections.length,
    });
  } else {
    await ctx.kv.set(KV_BACKFILL_CURSOR, {
      collectionIndex: colIdx,
      cursor: page.cursor,
    });
  }

  return { processed: page.items.length, collection: collection.slug };
}

async function applyProposalById(
  ctx: PluginContext,
  proposalId: string,
  actorId: string,
): Promise<Record<string, unknown>> {
  const proposals = ctx.storage.proposals;
  if (!proposalId || !proposals) {
    return { ok: false, status: 422, code: 'invalid_input', message: 'proposal_id is required.' };
  }
  if (!ctx.content?.update || !ctx.schema) {
    return { ok: false, status: 500, code: 'content_unavailable', message: 'Content write access is unavailable.' };
  }

  const proposal = await proposals.get(proposalId);
  if (!proposal || proposal.status !== 'pending') {
    return { ok: false, status: 404, code: 'proposal_not_found', message: 'Pending proposal was not found.' };
  }

  if (proposal.kind === 'meta') {
    return {
      ok: false,
      status: 422,
      code: 'manual_seo_apply_required',
      meta_apply: 'manual',
      message: 'Copy the staged SEO title and description into the native EmDash SEO panel and publish.',
      meta_title: proposal.meta_title ?? null,
      meta_description: proposal.meta_description ?? null,
    };
  }

  const collection = String(proposal.collection ?? '');
  const itemId = String(proposal.itemId ?? '');
  const schema = await ctx.schema.getCollection(collection);
  const supports = Array.isArray(schema?.supports) ? schema.supports : [];

  // Refuse if collection lacks "revisions" support so live rows are never mutated directly.
  if (!supports.includes('revisions')) {
    return {
      ok: false,
      status: 422,
      code: 'revisions_not_enabled',
      message: `Collection "${collection}" does not enable revisions. Enable revisions before applying proposals.`,
    };
  }

  const live = await ctx.content.get(collection, itemId);
  if (!live) {
    return { ok: false, status: 404, code: 'document_not_found', message: 'Target content entry no longer exists.' };
  }

  // Refuse if an editor draft already exists so in-progress work is never clobbered.
  if (live.draftRevisionId !== null && live.draftRevisionId !== undefined && String(live.draftRevisionId) !== '') {
    return {
      ok: false,
      status: 409,
      code: 'existing_draft_conflict',
      message: 'An editor draft already exists on this entry. Publish or discard the draft before applying this proposal.',
      draft_revision_id: live.draftRevisionId,
    };
  }

  const fieldName = typeof proposal.field === 'string' ? proposal.field : 'body';
  const field = detectRichField(live, fieldName);
  if (!field) {
    return { ok: false, status: 422, code: 'field_not_found', message: `Content field "${fieldName}" is missing.` };
  }

  // Fail closed whenever live.version or post-update version is missing or non-numeric.
  if (typeof live.version !== 'number' || !Number.isFinite(live.version)) {
    return {
      ok: false,
      status: 409,
      code: 'version_unavailable',
      message: 'Entry is missing a numeric revision version required for safe optimistic concurrency.',
    };
  }

  const beforeVersion = live.version;
  const operation = (proposal.operation as 'insert' | 'update' | 'remove') ?? 'insert';
  const beforeExtracted =
    field.format === 'portable_text'
      ? extractPortableTextDocument(field.value as PortableTextBlock[], field.fieldName)
      : extractMarkdownDocument(field.value as string, field.fieldName);
  const reapplied = applyLinkPatchToField(field, operation, proposal);

  if (!reapplied.ok) {
    return { ok: false, status: 409, code: reapplied.code, message: reapplied.message };
  }

  const afterExtracted =
    field.format === 'portable_text'
      ? extractPortableTextDocument(reapplied.content as PortableTextBlock[], field.fieldName)
      : extractMarkdownDocument(reapplied.content as string, field.fieldName);
  const verifySnapshot =
    beforeExtracted.ok && afterExtracted.ok
      ? buildVerifySnapshot(beforeExtracted, afterExtracted, reapplied.block_index, operation, proposal)
      : null;

  const updatedItem = await ctx.content.update(collection, itemId, {
    [field.fieldName]: reapplied.content,
  });

  // Verify no concurrent editor save slipped between read and write.
  const afterCheck = await ctx.content.get(collection, itemId);
  const rawObservedVersion = afterCheck?.version ?? updatedItem.version;

  if (typeof rawObservedVersion !== 'number' || !Number.isFinite(rawObservedVersion)) {
    await proposals.put(proposalId, {
      ...proposal,
      status: 'conflict',
      conflictReason: 'version_unavailable',
    });
    return {
      ok: false,
      status: 409,
      code: 'version_unavailable',
      message: 'Post-update entry version was unavailable. Review revision history before publishing.',
    };
  }

  if (rawObservedVersion !== beforeVersion + 1) {
    await proposals.put(proposalId, {
      ...proposal,
      status: 'conflict',
      conflictReason: 'concurrent_write_detected',
    });
    return {
      ok: false,
      status: 409,
      code: 'concurrent_write_detected',
      message: `Concurrent editor save detected (expected version ${beforeVersion + 1}, observed ${rawObservedVersion}). Review the revision history.`,
      expected_version: beforeVersion + 1,
      observed_version: rawObservedVersion,
    };
  }

  const newRevision = await computeFieldRevision(reapplied.content);
  await proposals.put(proposalId, {
    ...proposal,
    status: 'applied',
    appliedRevision: newRevision,
    verifySnapshot,
    appliedAt: new Date().toISOString(),
    appliedBy: actorId,
  });

  return {
    ok: true,
    proposal_id: proposalId,
    status: 'applied',
    revision: newRevision,
    version: rawObservedVersion,
  };
}

async function dismissProposalById(ctx: PluginContext, proposalId: string): Promise<Record<string, unknown>> {
  const proposals = ctx.storage.proposals;
  if (!proposalId || !proposals) {
    return { ok: false, status: 422, code: 'invalid_input', message: 'proposal_id is required.' };
  }

  const existing = await proposals.get(proposalId);
  if (!existing) {
    return { ok: false, status: 404, code: 'proposal_not_found', message: 'Proposal not found.' };
  }
  if (existing.status !== 'pending') {
    return {
      ok: false,
      status: 409,
      code: 'proposal_not_pending',
      message: `Only pending proposals can be dismissed (current status: ${String(existing.status ?? 'unknown')}).`,
    };
  }

  await proposals.put(proposalId, {
    ...existing,
    status: 'dismissed',
    dismissedAt: new Date().toISOString(),
  });
  return { ok: true, proposal_id: proposalId, status: 'dismissed' };
}

async function countProposalsByStatus(ctx: PluginContext, status: string): Promise<number> {
  const proposals = ctx.storage.proposals;
  if (!proposals) return 0;
  if (proposals.count) {
    return proposals.count({ status });
  }
  const res = await proposals.query({ where: { status }, limit: 100 });
  return res.items.length;
}

async function renderWidgetStatus(ctx: PluginContext): Promise<BlockResponse> {
  const [pendingCount, rawIndexed] = await Promise.all([
    countProposalsByStatus(ctx, 'pending'),
    ctx.kv.get<number>(KV_URL_INDEX_COUNT),
  ]);
  const indexedCount = typeof rawIndexed === 'number' && Number.isFinite(rawIndexed) ? rawIndexed : 0;

  return {
    blocks: [
      {
        type: 'stats',
        items: [
          { label: 'Pending proposals', value: pendingCount },
          { label: 'Indexed URLs', value: indexedCount },
        ],
      },
      {
        type: 'actions',
        elements: [
          {
            type: 'link',
            label: 'Review proposals',
            target: { kind: 'plugin-page', path: '/proposals' },
            appearance: 'primary',
          },
        ],
      },
    ],
  };
}

async function renderSettingsPage(
  ctx: PluginContext,
  requestUrl: string,
  options?: { newToken?: string; toast?: BlockResponse['toast'] },
): Promise<BlockResponse> {
  const [hint, integrationId, webhookSecret, rawIndexed] = await Promise.all([
    ctx.kv.get<string>(KV_TOKEN_HINT),
    readNonSecretSettingString(ctx, SETTING_INTEGRATION_ID, KV_INTEGRATION_ID),
    readWebhookSecret(ctx),
    ctx.kv.get<number>(KV_URL_INDEX_COUNT),
  ]);
  const indexedCount = typeof rawIndexed === 'number' && Number.isFinite(rawIndexed) ? rawIndexed : 0;
  const pluginSlug = ctx.plugin?.id || 'anchorgenius-bridge';
  const base = siteBaseUrl(ctx, requestUrl);
  const bridgeUrl = base ? `${base}/_emdash/api/plugins/${pluginSlug}` : `/_emdash/api/plugins/${pluginSlug}`;

  const blocks: Block[] = [{ type: 'header', text: 'AnchorGenius Bridge' }];

  if (options?.newToken) {
    blocks.push(
      {
        type: 'banner',
        variant: 'alert',
        title: 'Copy your new bridge token now',
        description: 'This token is shown once. Paste it into your AnchorGenius EmDash integration settings.',
      },
      {
        type: 'code',
        code: options.newToken,
      },
    );
  }

  blocks.push(
    {
      type: 'fields',
      fields: [
        { label: 'Bridge API Base', value: bridgeUrl },
        { label: 'Bridge Token', value: hint ?? 'Not generated yet' },
        { label: 'Integration ID', value: integrationId ?? 'Not configured' },
        { label: 'Webhook Secret', value: webhookSecret ? 'Configured' : 'Not configured' },
        { label: 'Webhook Target', value: `${ANCHORGENIUS_WEBHOOK_ORIGIN}/api/v1/webhooks/emdash/{integration_id}` },
        { label: 'Indexed Published URLs', value: String(indexedCount) },
      ],
    },
    {
      type: 'actions',
      elements: [
        {
          type: 'button',
          action_id: 'rotate_token',
          label: hint ? 'Rotate Bridge Token' : 'Generate Bridge Token',
          style: 'primary',
          confirm: {
            title: hint ? 'Rotate bridge token?' : 'Generate bridge token?',
            text: hint
              ? 'Generating a new token immediately invalidates the previous token in AnchorGenius.'
              : 'Creates a 256-bit X-Bridge-Token stored only as a salted HMAC-SHA256 hash.',
            confirm: hint ? 'Rotate token' : 'Generate token',
            deny: 'Cancel',
            ...(hint ? { style: 'danger' as const } : {}),
          },
        },
        {
          type: 'button',
          action_id: 'backfill_now',
          label: 'Refresh URL Index',
          style: 'secondary',
        },
        {
          type: 'link',
          label: 'Configure Webhook Settings',
          target: { kind: 'plugin-settings' },
          appearance: 'secondary',
        },
      ],
    },
    {
      type: 'context',
      text: 'Configure Integration ID, encrypted Webhook Secret, and optional Collection Route Patterns in EmDash Plugin Settings.',
    },
  );

  return {
    blocks,
    ...(options?.toast ? { toast: options.toast } : {}),
  };
}

async function renderProposalsPage(
  ctx: PluginContext,
  toast?: BlockResponse['toast'],
): Promise<BlockResponse> {
  const proposals = ctx.storage.proposals;
  const [pendingQuery, pendingCount, appliedCount, rawIndexed] = await Promise.all([
    proposals ? proposals.query({ where: { status: 'pending' }, limit: MAX_ADMIN_PROPOSALS }) : Promise.resolve({ items: [], hasMore: false }),
    countProposalsByStatus(ctx, 'pending'),
    countProposalsByStatus(ctx, 'applied'),
    ctx.kv.get<number>(KV_URL_INDEX_COUNT),
  ]);
  const indexedCount = typeof rawIndexed === 'number' && Number.isFinite(rawIndexed) ? rawIndexed : 0;

  const blocks: Block[] = [
    { type: 'header', text: 'AnchorGenius SEO Proposals' },
    {
      type: 'stats',
      items: [
        { label: 'Pending review', value: pendingCount },
        { label: 'Applied (awaiting publish)', value: appliedCount },
        { label: 'Indexed URLs', value: indexedCount },
      ],
    },
  ];

  if (pendingQuery.items.length === 0) {
    blocks.push({
      type: 'empty',
      title: 'No pending SEO proposals',
      description: 'Queue internal link or metadata proposals from AnchorGenius to review and apply them here.',
      actions: [
        {
          type: 'link',
          label: 'Bridge Settings',
          target: { kind: 'plugin-page', path: '/settings' },
          appearance: 'secondary',
        },
      ],
    });
    return { blocks, ...(toast ? { toast } : {}) };
  }

  for (const row of pendingQuery.items) {
    const p = row.data;
    const isMeta = p.kind === 'meta';
    const collection = typeof p.collection === 'string' ? p.collection : '';
    const itemId = typeof p.itemId === 'string' ? p.itemId : '';
    const urlPath = typeof p.urlPath === 'string' ? p.urlPath : '';
    const operation = typeof p.operation === 'string' ? p.operation : 'insert';

    blocks.push({ type: 'divider' });
    blocks.push({
      type: 'section',
      text: isMeta ? `SEO Metadata on ${urlPath}` : `Link ${operation} on ${urlPath}`,
      ...(collection && itemId
        ? {
            accessory: {
              type: 'link' as const,
              label: 'Open entry',
              target: { kind: 'content' as const, collection, id: itemId },
              appearance: 'secondary' as const,
            },
          }
        : {}),
    });

    if (isMeta) {
      blocks.push({
        type: 'fields',
        fields: [
          { label: 'Apply Mode', value: 'Manual copy to EmDash SEO panel' },
          { label: 'Staged SEO Title', value: String(p.meta_title ?? '(unchanged)') },
          { label: 'Staged SEO Description', value: String(p.meta_description ?? '(unchanged)') },
        ],
      });
      blocks.push({
        type: 'actions',
        elements: [
          {
            type: 'button',
            action_id: 'dismiss_proposal',
            label: 'Dismiss',
            style: 'danger',
            value: row.id,
          },
        ],
      });
    } else {
      blocks.push({
        type: 'fields',
        fields: [
          { label: 'Field', value: `${String(p.field ?? 'body')} (${String(p.content_format ?? 'portable_text')})` },
          { label: 'Before', value: String(p.before_excerpt ?? '') },
          { label: 'After', value: String(p.after_excerpt ?? '') },
        ],
      });
      blocks.push({
        type: 'actions',
        elements: [
          {
            type: 'button',
            action_id: 'apply_proposal',
            label: 'Apply to Draft Revision',
            style: 'primary',
            value: row.id,
            confirm: {
              title: 'Apply link proposal?',
              text: 'Updates the entry draft revision if revisions are enabled and no human draft exists.',
              confirm: 'Apply',
              deny: 'Cancel',
            },
          },
          {
            type: 'button',
            action_id: 'dismiss_proposal',
            label: 'Dismiss',
            style: 'danger',
            value: row.id,
          },
        ],
      });
    }
  }

  if (pendingQuery.hasMore) {
    blocks.push({
      type: 'context',
      text: `Showing first ${pendingQuery.items.length} of ${pendingCount} pending proposals.`,
    });
  }

  return { blocks, ...(toast ? { toast } : {}) };
}

/**
 * Factory creating the Cloudflare EmDash 1.x SandboxedPlugin instance.
 */
export function createEmDashBridgePlugin(runtimeOptions: PluginRuntimeOptions = {}): SandboxedPlugin {
  const allowInsecureLocal = runtimeOptions.allowInsecureLocal ?? false;
  const retryDelayMs = runtimeOptions.webhookRetryDelayMs ?? 150;

  return {
    routes: {
      health: {
        methods: ['GET'],
        public: true,
        response: 'raw',
        request: { body: 'none', headers: ['x-bridge-token'] },
        handler: async (routeCtx, ctx) => {
          const auth = await authorizeBridgeRequest(ctx, routeCtx.request, allowInsecureLocal);
          if (!auth.ok) {
            return jsonRawResponse(auth.status, { code: auth.code, message: auth.message });
          }

          const collections = ctx.schema ? await ctx.schema.listCollections() : [];
          // Read approximate O(1) KV counter instead of scanning url_index on every /health probe.
          const rawCount = await ctx.kv.get<number>(KV_URL_INDEX_COUNT);
          const approxIndexed = typeof rawCount === 'number' && Number.isFinite(rawCount) ? rawCount : 0;

          return jsonRawResponse(200, {
            protocol_version: PROTOCOL_VERSION,
            cms: 'emdash',
            plugin_version: PLUGIN_VERSION,
            draft_strategy: 'proposal_queue',
            content_formats: ['portable_text', 'markdown'],
            collections: collections.map((c) => c.slug),
            url_index_entries: approxIndexed,
            capabilities: {
              retrieve: true,
              link_insert: true,
              link_update: true,
              link_remove: true,
              rel_update: false,
              meta_stage: true,
              meta_apply: 'manual',
              revision_guard: true,
              publish_webhook: true,
            },
          });
        },
      },

      resolve: {
        methods: ['GET'],
        public: true,
        response: 'raw',
        request: { body: 'none', headers: ['x-bridge-token'] },
        handler: async (routeCtx, ctx) => {
          const auth = await authorizeBridgeRequest(ctx, routeCtx.request, allowInsecureLocal);
          if (!auth.ok) {
            return jsonRawResponse(auth.status, { code: auth.code, message: auth.message });
          }

          const rawUrl = queryParam(routeCtx, 'url');
          if (!rawUrl) {
            return jsonRawResponse(422, { code: 'invalid_input', message: 'url query parameter is required.' });
          }

          const resolved = await resolvePublishedItemByUrl(ctx, rawUrl);
          if (!resolved) {
            return jsonRawResponse(404, { code: 'document_not_found', message: 'No published EmDash entry matched the URL.' });
          }

          const colSchema = ctx.schema ? await ctx.schema.getCollection(resolved.collection) : null;
          if (!colSchema || !Array.isArray(colSchema.supports) || !colSchema.supports.includes('revisions')) {
            return jsonRawResponse(422, {
              code: 'revisions_not_supported',
              message: `Collection "${resolved.collection}" does not have revisions enabled. Enable supports: ["revisions"] before proposing link edits.`,
            });
          }

          const requestedField = queryParam(routeCtx, 'field') || null;
          const field = detectRichField(resolved.item, requestedField);
          if (!field) {
            return jsonRawResponse(422, { code: 'field_not_found', message: 'No supported Portable Text or Markdown field was found.' });
          }

          const revision = await computeFieldRevision(field.value);
          const base = siteBaseUrl(ctx, routeCtx.request.url);
          const fullUrl = `${base}${resolved.urlPath}`;

          return jsonRawResponse(200, {
            document_id: contentKeyOf(resolved.collection, resolved.item.id),
            collection: resolved.collection,
            item_id: resolved.item.id,
            url: fullUrl,
            permalink: fullUrl,
            revision,
            content_format: field.format,
            field: field.fieldName,
            status: resolved.item.status,
            seo: {
              title: resolved.item.seo?.title ?? null,
              description: resolved.item.seo?.description ?? null,
              provider: 'emdash',
            },
          });
        },
      },

      document: {
        methods: ['GET'],
        public: true,
        response: 'raw',
        request: { body: 'none', headers: ['x-bridge-token'] },
        handler: async (routeCtx, ctx) => {
          const auth = await authorizeBridgeRequest(ctx, routeCtx.request, allowInsecureLocal);
          if (!auth.ok) {
            return jsonRawResponse(auth.status, { code: auth.code, message: auth.message });
          }

          const rawUrl = queryParam(routeCtx, 'url');
          if (!rawUrl) {
            return jsonRawResponse(422, { code: 'invalid_input', message: 'url query parameter is required.' });
          }

          const resolved = await resolvePublishedItemByUrl(ctx, rawUrl);
          if (!resolved) {
            return jsonRawResponse(404, { code: 'document_not_found', message: 'No published EmDash entry matched the URL.' });
          }

          const colSchema = ctx.schema ? await ctx.schema.getCollection(resolved.collection) : null;
          if (!colSchema || !Array.isArray(colSchema.supports) || !colSchema.supports.includes('revisions')) {
            return jsonRawResponse(422, {
              code: 'revisions_not_supported',
              message: `Collection "${resolved.collection}" does not have revisions enabled. Enable supports: ["revisions"] before proposing link edits.`,
            });
          }

          const requestedField = queryParam(routeCtx, 'field') || null;
          const field = detectRichField(resolved.item, requestedField);
          if (!field) {
            return jsonRawResponse(422, { code: 'field_not_found', message: 'No supported Portable Text or Markdown field was found.' });
          }

          const extracted =
            field.format === 'portable_text'
              ? extractPortableTextDocument(field.value as PortableTextBlock[], field.fieldName)
              : extractMarkdownDocument(field.value as string, field.fieldName);

          if (!extracted.ok) {
            return jsonRawResponse(422, { code: extracted.code, message: extracted.message });
          }

          const revision = await computeFieldRevision(field.value);
          const base = siteBaseUrl(ctx, routeCtx.request.url);
          const fullUrl = `${base}${resolved.urlPath}`;
          const totalBlocks = extracted.blocks.length;
          const totalLinks = extracted.links.length;

          return jsonRawResponse(200, {
            document_id: contentKeyOf(resolved.collection, resolved.item.id),
            url: fullUrl,
            permalink: fullUrl,
            revision,
            content_format: field.format,
            status: resolved.item.status,
            collection: resolved.collection,
            field: field.fieldName,
            seo: {
              title: resolved.item.seo?.title ?? null,
              description: resolved.item.seo?.description ?? null,
              provider: 'emdash',
            },
            blocks: extracted.blocks.slice(0, MAX_BLOCKS_RETURNED),
            links: extracted.links.slice(0, MAX_LINKS_RETURNED),
            truncated: totalBlocks > MAX_BLOCKS_RETURNED || totalLinks > MAX_LINKS_RETURNED,
            total_blocks: totalBlocks,
            total_links: totalLinks,
          });
        },
      },

      'drafts/link': {
        methods: ['POST'],
        public: true,
        response: 'raw',
        request: { body: 'json', maxBytes: 262144, headers: ['x-bridge-token'] },
        handler: async (routeCtx, ctx) => {
          const auth = await authorizeBridgeRequest(ctx, routeCtx.request, allowInsecureLocal);
          if (!auth.ok) {
            return jsonRawResponse(auth.status, { code: auth.code, message: auth.message });
          }

          const body = bodyRecord(routeCtx);
          const rawUrl = typeof body.url === 'string' ? body.url.trim() : '';
          if (!rawUrl) {
            return jsonRawResponse(422, { code: 'invalid_input', message: 'url is required.' });
          }

          const operationRaw = typeof body.operation === 'string' ? body.operation.trim().toLowerCase() : 'insert';
          if (operationRaw !== 'insert' && operationRaw !== 'update' && operationRaw !== 'remove') {
            return jsonRawResponse(422, { code: 'unsupported_operation', message: 'operation must be insert, update, or remove.' });
          }

          const resolved = await resolvePublishedItemByUrl(ctx, rawUrl);
          if (!resolved) {
            return jsonRawResponse(404, { code: 'document_not_found', message: 'No published EmDash entry matched the URL.' });
          }

          const colSchema = ctx.schema ? await ctx.schema.getCollection(resolved.collection) : null;
          if (!colSchema || !Array.isArray(colSchema.supports) || !colSchema.supports.includes('revisions')) {
            return jsonRawResponse(422, {
              code: 'revisions_not_supported',
              message: `Collection "${resolved.collection}" does not have revisions enabled. Enable supports: ["revisions"] before proposing link edits.`,
            });
          }

          const requestedField = typeof body.field === 'string' && body.field.trim() !== '' ? body.field.trim() : null;
          const field = detectRichField(resolved.item, requestedField);
          if (!field) {
            return jsonRawResponse(422, { code: 'field_not_found', message: 'No supported Portable Text or Markdown field found.' });
          }

          const proposals = ctx.storage.proposals;
          if (!proposals) {
            return jsonRawResponse(500, { code: 'storage_unavailable', message: 'Proposals storage collection is unavailable.' });
          }

          const patchId = typeof body.patch_id === 'string' ? body.patch_id.trim() : '';
          const contentKey = contentKeyOf(resolved.collection, resolved.item.id);
          const editUrl = buildEditProposalsUrl(ctx, routeCtx.request.url);
          const deterministicId =
            patchId !== ''
              ? `prop_${(await sha256Hex(`link|${contentKey}|${patchId}`)).slice(0, 24)}`
              : null;

          // Idempotent retry on patch_id: reuse ONLY active/completed rows (never dismissed/conflict/reverted).
          if (patchId !== '' && deterministicId !== null) {
            const byId = await proposals.get(deterministicId);
            if (byId && ACTIVE_IDEMPOTENT_STATUSES.has(String(byId.status ?? ''))) {
              return jsonRawResponse(200, {
                proposal_id: deterministicId,
                edit_url: editUrl,
                before_excerpt: byId.before_excerpt,
                after_excerpt: byId.after_excerpt,
                revision: byId.base_revision,
                status: byId.status,
                idempotent_reuse: true,
              });
            }
            const existing = await proposals.query({ where: { patchId, contentKey }, limit: 20 });
            const activeRow = existing.items.find(
              (item) =>
                item.data.kind === 'link' && ACTIVE_IDEMPOTENT_STATUSES.has(String(item.data.status ?? '')),
            );
            if (activeRow) {
              return jsonRawResponse(200, {
                proposal_id: activeRow.id,
                edit_url: editUrl,
                before_excerpt: activeRow.data.before_excerpt,
                after_excerpt: activeRow.data.after_excerpt,
                revision: activeRow.data.base_revision,
                status: activeRow.data.status,
                idempotent_reuse: true,
              });
            }
          }

          const currentRevision = await computeFieldRevision(field.value);
          const expectedRevision = typeof body.expected_revision === 'string' ? body.expected_revision.trim() : '';

          if ((operationRaw === 'update' || operationRaw === 'remove') && expectedRevision === '') {
            return jsonRawResponse(422, { code: 'expected_revision_required', message: 'expected_revision is required for update and remove.' });
          }

          if (expectedRevision !== '' && expectedRevision !== currentRevision) {
            return jsonRawResponse(409, {
              code: 'revision_conflict',
              message: 'Document changed since it was inspected. Fetch /document again and retry.',
              current_revision: currentRevision,
            });
          }

          // Validate fail-closed matching in memory BEFORE queuing the proposal. NEVER calls ctx.content.update() here.
          const simulated = applyLinkPatchToField(field, operationRaw, body);
          if (!simulated.ok) {
            return jsonRawResponse(422, { code: simulated.code, message: simulated.message });
          }

          const proposalId = deterministicId ?? `prop_${randomHex(12)}`;
          await proposals.put(proposalId, {
            kind: 'link',
            operation: operationRaw,
            status: 'pending',
            patchId: patchId || null,
            contentKey,
            collection: resolved.collection,
            itemId: resolved.item.id,
            urlPath: resolved.urlPath,
            field: field.fieldName,
            content_format: field.format,
            base_revision: currentRevision,
            before_excerpt: simulated.before_excerpt,
            after_excerpt: simulated.after_excerpt,
            anchor_text: typeof body.anchor_text === 'string' ? body.anchor_text : null,
            target_url: typeof body.target_url === 'string' ? body.target_url : null,
            existing_href: typeof body.existing_href === 'string' ? body.existing_href : null,
            existing_anchor: typeof body.existing_anchor === 'string' ? body.existing_anchor : null,
            new_anchor_text: typeof body.new_anchor_text === 'string' ? body.new_anchor_text : null,
            link_id: typeof body.link_id === 'string' ? body.link_id : null,
            createdAt: new Date().toISOString(),
          });

          return jsonRawResponse(201, {
            proposal_id: proposalId,
            edit_url: editUrl,
            before_excerpt: simulated.before_excerpt,
            after_excerpt: simulated.after_excerpt,
            revision: currentRevision,
            status: 'pending',
          });
        },
      },

      'drafts/meta': {
        methods: ['POST'],
        public: true,
        response: 'raw',
        request: { body: 'json', maxBytes: 65536, headers: ['x-bridge-token'] },
        handler: async (routeCtx, ctx) => {
          const auth = await authorizeBridgeRequest(ctx, routeCtx.request, allowInsecureLocal);
          if (!auth.ok) {
            return jsonRawResponse(auth.status, { code: auth.code, message: auth.message });
          }

          const body = bodyRecord(routeCtx);
          const rawUrl = typeof body.url === 'string' ? body.url.trim() : '';
          const metaTitle = typeof body.meta_title === 'string' ? body.meta_title.trim() : '';
          const metaDescription = typeof body.meta_description === 'string' ? body.meta_description.trim() : '';

          if (!rawUrl || (metaTitle === '' && metaDescription === '')) {
            return jsonRawResponse(422, { code: 'invalid_input', message: 'url and either meta_title or meta_description are required.' });
          }

          if (metaTitle !== '') {
            if (/[\x00-\x1F\x7F\u0085\u2028\u2029]/.test(metaTitle)) {
              return jsonRawResponse(422, { code: 'invalid_input', message: 'meta_title must be a single line without control characters.' });
            }
            if (metaTitle.length > MAX_META_TITLE_CHARS) {
              return jsonRawResponse(422, {
                code: 'invalid_input',
                message: `meta_title must be ${MAX_META_TITLE_CHARS} characters or fewer.`,
              });
            }
          }

          if (metaDescription !== '') {
            if (/[\x00-\x1F\x7F\u0085\u2028\u2029]/.test(metaDescription)) {
              return jsonRawResponse(422, {
                code: 'invalid_input',
                message: 'meta_description must be a single line without control characters.',
              });
            }
            if (metaDescription.length > MAX_META_DESCRIPTION_CHARS) {
              return jsonRawResponse(422, {
                code: 'invalid_input',
                message: `meta_description must be ${MAX_META_DESCRIPTION_CHARS} characters or fewer.`,
              });
            }
          }

          const resolved = await resolvePublishedItemByUrl(ctx, rawUrl);
          if (!resolved) {
            return jsonRawResponse(404, { code: 'document_not_found', message: 'No published EmDash entry matched the URL.' });
          }

          const colSchema = ctx.schema ? await ctx.schema.getCollection(resolved.collection) : null;
          if (!colSchema || !Array.isArray(colSchema.supports) || !colSchema.supports.includes('revisions')) {
            return jsonRawResponse(422, {
              code: 'revisions_not_supported',
              message: `Collection "${resolved.collection}" does not have revisions enabled. Enable supports: ["revisions"] before proposing SEO metadata edits.`,
            });
          }

          const proposals = ctx.storage.proposals;
          if (!proposals) {
            return jsonRawResponse(500, { code: 'storage_unavailable', message: 'Proposals storage collection is unavailable.' });
          }

          const patchId = typeof body.patch_id === 'string' ? body.patch_id.trim() : '';
          const contentKey = contentKeyOf(resolved.collection, resolved.item.id);
          const editUrl = buildEditProposalsUrl(ctx, routeCtx.request.url);
          const deterministicId =
            patchId !== ''
              ? `prop_${(await sha256Hex(`meta|${contentKey}|${patchId}`)).slice(0, 24)}`
              : null;

          if (patchId !== '' && deterministicId !== null) {
            const byId = await proposals.get(deterministicId);
            if (byId && ACTIVE_IDEMPOTENT_STATUSES.has(String(byId.status ?? ''))) {
              return jsonRawResponse(200, {
                proposal_id: deterministicId,
                edit_url: editUrl,
                meta_apply: 'manual',
                ...(typeof byId.base_revision === 'string' ? { revision: byId.base_revision } : {}),
                status: byId.status,
                idempotent_reuse: true,
              });
            }
            const existing = await proposals.query({ where: { patchId, contentKey }, limit: 20 });
            const activeRow = existing.items.find(
              (item) =>
                item.data.kind === 'meta' && ACTIVE_IDEMPOTENT_STATUSES.has(String(item.data.status ?? '')),
            );
            if (activeRow) {
              return jsonRawResponse(200, {
                proposal_id: activeRow.id,
                edit_url: editUrl,
                meta_apply: 'manual',
                ...(typeof activeRow.data.base_revision === 'string' ? { revision: activeRow.data.base_revision } : {}),
                status: activeRow.data.status,
                idempotent_reuse: true,
              });
            }
          }

          const requestedField = typeof body.field === 'string' && body.field.trim() !== '' ? body.field.trim() : null;
          const field = detectRichField(resolved.item, requestedField);
          const currentRevision = field ? await computeFieldRevision(field.value) : null;
          const expectedRevision = typeof body.expected_revision === 'string' ? body.expected_revision.trim() : '';

          if (expectedRevision !== '') {
            if (currentRevision === null) {
              return jsonRawResponse(422, {
                code: 'field_not_found',
                message: 'No supported Portable Text or Markdown field was found to verify expected_revision.',
              });
            }
            if (expectedRevision !== currentRevision) {
              return jsonRawResponse(409, {
                code: 'revision_conflict',
                message: 'Document changed since it was inspected. Fetch /document again and retry.',
                current_revision: currentRevision,
              });
            }
          }

          const proposalId = deterministicId ?? `prop_${randomHex(12)}`;
          await proposals.put(proposalId, {
            kind: 'meta',
            operation: 'meta',
            status: 'pending',
            patchId: patchId || null,
            contentKey,
            collection: resolved.collection,
            itemId: resolved.item.id,
            urlPath: resolved.urlPath,
            base_revision: currentRevision,
            meta_title: metaTitle || null,
            meta_description: metaDescription || null,
            meta_apply: 'manual',
            createdAt: new Date().toISOString(),
          });

          return jsonRawResponse(201, {
            proposal_id: proposalId,
            edit_url: editUrl,
            meta_apply: 'manual',
            ...(currentRevision ? { revision: currentRevision } : {}),
            status: 'pending',
          });
        },
      },

      // ---- Private Block Kit Admin Route (renders /proposals, /settings, and widget:status) ----

      admin: {
        methods: ['POST'],
        public: false,
        permission: 'content:edit_any',
        request: { body: 'json', maxBytes: 65536 },
        handler: async (routeCtx, ctx) => {
          const isEditor = hasEditorPermission(routeCtx);
          const isAdmin = hasAdminPermission(routeCtx);

          if (!isEditor && !isAdmin) {
            return {
              blocks: [
                {
                  type: 'banner',
                  variant: 'error',
                  title: 'Permission denied',
                  description: 'content:edit_any or plugins:manage permission is required to access AnchorGenius Bridge.',
                },
              ],
            } satisfies BlockResponse;
          }

          const interaction = bodyRecord(routeCtx);
          const interactionType = typeof interaction.type === 'string' ? interaction.type : 'page_load';
          const page = typeof interaction.page === 'string' ? interaction.page : '/proposals';

          if (interactionType === 'block_action') {
            const actionId = typeof interaction.action_id === 'string' ? interaction.action_id : '';
            const val = typeof interaction.value === 'string' ? interaction.value.trim() : '';

            if (actionId === 'apply_proposal') {
              if (!isEditor) {
                return renderProposalsPage(ctx, {
                  type: 'error',
                  message: 'content:edit_any permission is required to apply proposals.',
                });
              }
              const result = await applyProposalById(ctx, val, routeCtx.user?.id ?? 'editor');
              return renderProposalsPage(ctx, {
                type: result.ok === true ? 'success' : 'error',
                message:
                  result.ok === true
                    ? 'Proposal applied to draft revision. Review and publish the entry to notify AnchorGenius.'
                    : String(result.message ?? 'Could not apply proposal.'),
              });
            }

            if (actionId === 'dismiss_proposal') {
              if (!isEditor) {
                return renderProposalsPage(ctx, {
                  type: 'error',
                  message: 'content:edit_any permission is required to dismiss proposals.',
                });
              }
              const result = await dismissProposalById(ctx, val);
              return renderProposalsPage(ctx, {
                type: result.ok === true ? 'info' : 'error',
                message: result.ok === true ? 'Proposal dismissed.' : String(result.message ?? 'Could not dismiss proposal.'),
              });
            }

            if (actionId === 'rotate_token') {
              if (!isAdmin) {
                return renderSettingsPage(ctx, routeCtx.request.url, {
                  toast: { type: 'error', message: 'Administrator permission is required to rotate the bridge token.' },
                });
              }
              const rotated = await rotateBridgeToken(ctx);
              return renderSettingsPage(ctx, routeCtx.request.url, {
                newToken: rotated.token,
                toast: { type: 'success', message: 'New bridge token generated. Copy it now before leaving this page.' },
              });
            }

            if (actionId === 'backfill_now') {
              const ticked = await runBoundedBackfillTick(ctx);
              return renderSettingsPage(ctx, routeCtx.request.url, {
                toast: {
                  type: 'success',
                  message: ticked.collection
                    ? `Indexed ${ticked.processed} published entries from "${ticked.collection}".`
                    : 'No collections found to index.',
                },
              });
            }
          }

          if (page === '/settings') {
            return renderSettingsPage(ctx, routeCtx.request.url);
          }

          if (!isEditor) {
            return {
              blocks: [
                {
                  type: 'banner',
                  variant: 'error',
                  title: 'Permission denied',
                  description: 'content:edit_any permission is required to review SEO proposals.',
                },
              ],
            } satisfies BlockResponse;
          }

          if (page === 'widget:status') {
            return renderWidgetStatus(ctx);
          }

          return renderProposalsPage(ctx);
        },
      },

      // ---- Private JSON Admin API Routes ----

      'proposals/apply': {
        methods: ['POST'],
        public: false,
        permission: 'content:edit_any',
        request: { body: 'json', maxBytes: 16384 },
        handler: async (routeCtx, ctx) => {
          if (!hasEditorPermission(routeCtx)) {
            return { ok: false, status: 403, code: 'forbidden', message: 'content:edit_any permission is required.' };
          }
          const body = bodyRecord(routeCtx);
          const proposalId = typeof body.proposal_id === 'string' ? body.proposal_id.trim() : '';
          return applyProposalById(ctx, proposalId, routeCtx.user?.id ?? 'editor');
        },
      },

      'proposals/dismiss': {
        methods: ['POST'],
        public: false,
        permission: 'content:edit_any',
        request: { body: 'json', maxBytes: 16384 },
        handler: async (routeCtx, ctx) => {
          if (!hasEditorPermission(routeCtx)) {
            return { ok: false, status: 403, code: 'forbidden', message: 'content:edit_any permission is required.' };
          }
          const body = bodyRecord(routeCtx);
          const proposalId = typeof body.proposal_id === 'string' ? body.proposal_id.trim() : '';
          return dismissProposalById(ctx, proposalId);
        },
      },

      'settings/save': {
        methods: ['POST'],
        public: false,
        permission: 'plugins:manage',
        request: { body: 'json', maxBytes: 32768 },
        handler: async (routeCtx, ctx) => {
          if (!hasAdminPermission(routeCtx)) {
            return { ok: false, status: 403, code: 'forbidden', message: 'plugins:manage permission is required.' };
          }

          const body = bodyRecord(routeCtx);
          let nextIntegrationId: string | undefined;
          let nextWebhookSecret: string | null | undefined;
          let nextCollectionRoutes: Record<string, string> | undefined;

          if (body.integration_id !== undefined) {
            const rawId = body.integration_id === null ? '' : String(body.integration_id).trim();
            if (rawId !== '' && !/^\d+$/.test(rawId)) {
              return { ok: false, status: 422, code: 'invalid_input', message: 'integration_id must be a positive integer.' };
            }
            nextIntegrationId = rawId;
          }

          if (body.webhook_secret !== undefined) {
            if (!ctx.settings) {
              return {
                ok: false,
                status: 503,
                code: 'encrypted_settings_unavailable',
                message: 'Encrypted EmDash settings storage is unavailable; cannot store webhook_secret safely.',
              };
            }
            if (body.webhook_secret === null) {
              nextWebhookSecret = null;
            } else if (typeof body.webhook_secret === 'string') {
              const secret = body.webhook_secret.trim();
              if (secret !== '') {
                if (!/^[\x21-\x7E]{16,256}$/.test(secret)) {
                  return { ok: false, status: 422, code: 'invalid_input', message: 'webhook_secret must be 16 to 256 printable ASCII chars.' };
                }
                nextWebhookSecret = secret;
              }
            } else {
              return { ok: false, status: 422, code: 'invalid_input', message: 'webhook_secret must be a string or null.' };
            }
          }

          if (body.collection_routes !== undefined) {
            const parsed = parseRoutePatternsStrict(body.collection_routes);
            if (!parsed.ok) {
              return { ok: false, status: 422, code: 'invalid_input', message: parsed.message };
            }
            nextCollectionRoutes = parsed.patterns;
          }

          if (nextIntegrationId !== undefined) {
            if (ctx.settings) {
              await ctx.settings.set(SETTING_INTEGRATION_ID, nextIntegrationId);
            } else {
              await ctx.kv.set(KV_INTEGRATION_ID, nextIntegrationId);
            }
          }

          if (nextWebhookSecret !== undefined && ctx.settings) {
            if (nextWebhookSecret === null) {
              await ctx.settings.delete(SETTING_WEBHOOK_SECRET);
            } else {
              await ctx.settings.set(SETTING_WEBHOOK_SECRET, nextWebhookSecret);
            }
          }

          if (nextCollectionRoutes !== undefined) {
            if (ctx.settings) {
              await ctx.settings.set(SETTING_COLLECTION_ROUTES, JSON.stringify(nextCollectionRoutes));
            } else {
              await ctx.kv.set(KV_COLLECTION_ROUTES, nextCollectionRoutes);
            }
          }

          return { ok: true, saved: true };
        },
      },

      'settings/rotate-token': {
        methods: ['POST'],
        public: false,
        permission: 'plugins:manage',
        request: { body: 'none' },
        handler: async (routeCtx, ctx) => {
          if (!hasAdminPermission(routeCtx)) {
            return { ok: false, status: 403, code: 'forbidden', message: 'plugins:manage permission is required.' };
          }

          const rotated = await rotateBridgeToken(ctx);
          return { ok: true, token: rotated.token, hint: rotated.hint };
        },
      },
    },

    hooks: {
      'plugin:activate': async (_event, ctx) => {
        if (ctx.cron) {
          await ctx.cron.schedule(CRON_TASK_NAME, { schedule: '*/15 * * * *' });
        }
      },

      'plugin:deactivate': async (_event, ctx) => {
        if (ctx.cron) {
          await ctx.cron.cancel(CRON_TASK_NAME);
        }
      },

      'content:afterPublish': async (event, ctx) => {
        const collection = event.collection;
        const item = event.content ?? null;
        if (!collection || !item || !item.id) return;

        // 1. Keep O(1) URL index and approximate count in sync immediately on publish (handles slug/locale changes).
        const patterns = await getRoutePatterns(ctx);
        const schema = (await ctx.schema?.getCollection(collection)) ?? null;
        const countDelta = await upsertUrlIndexEntry(ctx, collection, item, patterns, schema);
        await adjustUrlIndexCount(ctx, countDelta);

        const proposals = ctx.storage.proposals;
        if (!proposals) return;

        const key = contentKeyOf(collection, item.id);
        const appliedQuery = await proposals.query({ where: { contentKey: key, status: 'applied' }, limit: 100 });
        if (appliedQuery.items.length === 0) return;

        const urlPath = await resolveItemUrlPath(ctx, collection, item, patterns, schema);
        const base = siteBaseUrl(ctx);
        const fullUrl = base ? `${base}${urlPath}` : urlPath;

        for (const row of appliedQuery.items) {
          const proposal = row.data;
          // Verify our applied change actually made it into the published version.
          if (!verifyAppliedChangePresentInItem(item, proposal)) {
            await proposals.put(row.id, {
              ...proposal,
              status: 'reverted_before_publish',
              checkedAt: new Date().toISOString(),
            });
            continue;
          }

          const fieldName = typeof proposal.field === 'string' ? proposal.field : 'body';
          const field = detectRichField(item, fieldName);
          const revision = field ? await computeFieldRevision(field.value) : null;

          const delivery = await deliverPublishWebhook(
            ctx,
            {
              event: 'document_published',
              document_id: key,
              collection,
              url: fullUrl,
              revision,
              patch_id: proposal.patchId ? String(proposal.patchId) : null,
            },
            retryDelayMs,
          );

          await proposals.put(row.id, {
            ...proposal,
            status: delivery.sent ? 'published' : 'applied',
            webhookStatus: delivery.sent ? 'delivered' : delivery.reason ?? 'failed',
            publishedAt: new Date().toISOString(),
          });
        }
      },

      'content:afterUnpublish': async (event, ctx) => {
        const id = event.content?.id;
        if (event.collection && id) {
          await deleteUrlIndexEntry(ctx, event.collection, id);
        }
      },

      'content:afterDelete': async (event, ctx) => {
        if (event.collection && event.id) {
          await deleteUrlIndexEntry(ctx, event.collection, event.id);
        }
      },

      // Bounded incremental backfill so large sites (5,000+ entries) populate url_index within
      // Cloudflare Workers' 30-subrequest per-invocation budget.
      cron: async (_event, ctx) => {
        await runBoundedBackfillTick(ctx);
      },
    },
  };
}

const plugin: SandboxedPlugin = createEmDashBridgePlugin();
export default plugin;
