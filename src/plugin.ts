import {
  authorizeBridgeRequest,
  KV_TOKEN_HINT,
  rotateBridgeToken,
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
  normalizeVisibleText,
  patchPortableTextInsert,
  patchPortableTextRemove,
  patchPortableTextUpdate,
} from './portable-text.ts';
import type {
  EmDashContentItem,
  PluginContext,
  PluginRawResponse,
  PluginRouteRequestInput,
  PortableTextBlock,
  SandboxedPlugin,
  StorageRecord,
} from './types.ts';

export const PLUGIN_VERSION = '1.0.0';
export const PROTOCOL_VERSION = '2.0';
export const ANCHORGENIUS_WEBHOOK_ORIGIN = 'https://anchorgenius.com';

const KV_INTEGRATION_ID = 'settings:integration_id';
const KV_WEBHOOK_SECRET = 'settings:webhook_secret';
const KV_COLLECTION_ROUTES = 'settings:collection_routes';
const KV_BACKFILL_CURSOR = 'url_index:backfill_cursor';
const KV_URL_INDEX_COUNT = 'url_index:approx_count';
const MAX_BLOCKS_RETURNED = 200;
const MAX_LINKS_RETURNED = 200;
const MAX_WEBHOOK_RETRIES = 3;
// H6: keep each cron tick strictly under Cloudflare Workers' 30-subrequest budget (<= 22 ops/tick).
const BACKFILL_PAGE_SIZE = 8;

export interface PluginRuntimeOptions {
  /** Allow http:// requests ONLY in local unit tests or localhost dev harnesses. */
  allowInsecureLocal?: boolean;
  /** Override retry delay in ms (for fast deterministic unit tests). */
  webhookRetryDelayMs?: number;
}

function jsonRawResponse(status: number, body: Record<string, unknown>): PluginRawResponse {
  return {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
    body: JSON.stringify(body),
  };
}

function queryParam(req: PluginRouteRequestInput, key: string): string {
  const raw = req.query[key];
  if (Array.isArray(raw)) {
    return typeof raw[0] === 'string' ? raw[0].trim() : '';
  }
  return typeof raw === 'string' ? raw.trim() : '';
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

function computeContentUrlPath(
  item: EmDashContentItem,
  routePatterns: Record<string, string>,
): string {
  const pattern = routePatterns[item.collection] ?? `/${item.collection}/[slug]`;
  const slug = item.slug.replace(/^\/+|\/+$/g, '');
  let path = pattern.includes('[slug]')
    ? pattern.replace('[slug]', slug)
    : `${pattern.replace(/\/+$/, '')}/${slug}`;

  if (item.locale && item.locale.trim() !== '') {
    const loc = item.locale.trim().replace(/^\/+|\/+$/g, '');
    if (!path.startsWith(`/${loc}/`) && path !== `/${loc}`) {
      path = `/${loc}${path.startsWith('/') ? path : `/${path}`}`;
    }
  }

  return normalizeUrlPath(path);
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

async function getRoutePatterns(ctx: PluginContext): Promise<Record<string, string>> {
  const saved = await ctx.kv.get<Record<string, string>>(KV_COLLECTION_ROUTES);
  return saved && typeof saved === 'object' ? saved : {};
}

async function adjustUrlIndexCount(ctx: PluginContext, delta: number): Promise<void> {
  if (delta === 0) return;
  const current = await ctx.kv.get<number>(KV_URL_INDEX_COUNT);
  const next = Math.max(0, (typeof current === 'number' && Number.isFinite(current) ? current : 0) + delta);
  await ctx.kv.set(KV_URL_INDEX_COUNT, next);
}

async function upsertUrlIndexEntry(
  ctx: PluginContext,
  item: EmDashContentItem,
  preloadedPatterns?: Record<string, string>,
): Promise<number> {
  const urlIndex = ctx.storage.url_index;
  if (!urlIndex) return 0;

  const contentKey = contentKeyOf(item.collection, item.id);
  const existing = await urlIndex.find({ where: { contentKey } });

  if (!isPublishedStatus(item.status)) {
    for (const row of existing) {
      await urlIndex.delete(row.id);
    }
    return -existing.length;
  }

  const patterns = preloadedPatterns ?? (await getRoutePatterns(ctx));
  const urlPath = computeContentUrlPath(item, patterns);

  // Remove stale slug paths if the slug or locale changed (Fable Section C: changed slug!).
  let deleted = 0;
  for (const row of existing) {
    if (row.urlPath !== urlPath) {
      await urlIndex.delete(row.id);
      deleted++;
    }
  }

  const already = existing.find((row) => row.urlPath === urlPath);
  const recordPayload = {
    urlPath,
    contentKey,
    collection: item.collection,
    itemId: item.id,
    slug: item.slug,
    locale: item.locale ?? null,
    updatedAt: new Date().toISOString(),
  };

  if (already) {
    await urlIndex.update(already.id, recordPayload);
    return -deleted;
  }

  await urlIndex.insert(recordPayload);
  return 1 - deleted;
}

async function deleteUrlIndexEntry(ctx: PluginContext, collection: string, id: string): Promise<void> {
  const urlIndex = ctx.storage.url_index;
  if (!urlIndex) return;

  const rows = await urlIndex.find({ where: { contentKey: contentKeyOf(collection, id) } });
  for (const row of rows) {
    await urlIndex.delete(row.id);
  }
  await adjustUrlIndexCount(ctx, -rows.length);
}

/**
 * O(1) URL resolution via `ctx.storage.url_index` so sites with 5,000+ entries never scan `ctx.content.list()`
 * on a request path (Fable A12 & Section C).
 */
async function resolvePublishedItemByUrl(
  ctx: PluginContext,
  rawUrl: string,
): Promise<{ item: EmDashContentItem; urlPath: string } | null> {
  const urlIndex = ctx.storage.url_index;
  if (!urlIndex) return null;

  const urlPath = normalizeUrlPath(rawUrl);
  const rows = await urlIndex.find({ where: { urlPath }, limit: 2 });

  if (rows.length !== 1) {
    return null;
  }

  const row = rows[0]!;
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
  if (computeContentUrlPath(item, patterns) !== urlPath) {
    await upsertUrlIndexEntry(ctx, item);
    return null;
  }

  return { item, urlPath };
}

function buildEditProposalsUrl(ctx: PluginContext, req: PluginRouteRequestInput): string {
  const slug = ctx.pluginSlug ?? 'anchorgenius-bridge';
  let origin = ctx.siteUrl ? ctx.siteUrl.replace(/\/+$/, '') : '';
  if (!origin) {
    try {
      origin = new URL(req.url).origin;
    } catch {
      origin = '';
    }
  }
  return `${origin}/_emdash/admin/plugins/${slug}/proposals`;
}

function assertAdminPermission(req: PluginRouteRequestInput): boolean {
  if (!req.user) return false;
  const perms = req.user.permissions ?? [];
  return perms.includes('content:edit_any') || perms.includes('admin');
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

function verifyAppliedChangePresentInItem(item: EmDashContentItem, proposal: StorageRecord): boolean {
  const fieldName = typeof proposal.field === 'string' ? proposal.field : 'body';
  const field = detectRichField(item, fieldName);
  if (!field) return false;

  const extracted =
    field.format === 'portable_text'
      ? extractPortableTextDocument(field.value as PortableTextBlock[])
      : extractMarkdownDocument(field.value as string);
  if (!extracted.ok) return false;

  const operation = typeof proposal.operation === 'string' ? proposal.operation : 'insert';
  const expectedHref =
    typeof proposal.target_url === 'string' && proposal.target_url.trim() !== ''
      ? proposal.target_url.trim()
      : typeof proposal.existing_href === 'string'
        ? proposal.existing_href.trim()
        : '';
  const expectedAnchor =
    operation === 'update' && typeof proposal.new_anchor_text === 'string' && proposal.new_anchor_text.trim() !== ''
      ? normalizeVisibleText(proposal.new_anchor_text)
      : operation === 'insert' && typeof proposal.anchor_text === 'string'
        ? normalizeVisibleText(proposal.anchor_text)
        : typeof proposal.existing_anchor === 'string' && proposal.existing_anchor.trim() !== ''
          ? normalizeVisibleText(proposal.existing_anchor)
          : null;

  const matchesLink = (href: string, anchor: string): boolean => {
    const hrefOk =
      expectedHref === '' ||
      href.trim() === expectedHref ||
      href.trim().replace(/\/+$/, '') === expectedHref.replace(/\/+$/, '');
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
    ctx.kv.get<string>(KV_INTEGRATION_ID),
    ctx.kv.get<string>(KV_WEBHOOK_SECRET),
  ]);

  if (!integrationId || !/^\d+$/.test(String(integrationId).trim()) || !secret || String(secret).trim() === '') {
    return { sent: false, reason: 'webhook_not_configured' };
  }

  const cleanId = String(integrationId).trim();
  const cleanSecret = String(secret).trim();
  const url = `${ANCHORGENIUS_WEBHOOK_ORIGIN}/api/v1/webhooks/emdash/${cleanId}`;
  const body = JSON.stringify(payload);
  const deliveryBytes = new Uint8Array(12);
  crypto.getRandomValues(deliveryBytes);
  const deliveryId = Array.from(deliveryBytes, (b) => b.toString(16).padStart(2, '0')).join('');

  let lastStatus: number | undefined;
  let lastReason = 'network_error';

  for (let attempt = 1; attempt <= MAX_WEBHOOK_RETRIES; attempt++) {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = await signWebhookV2(cleanId, timestamp, deliveryId, body, cleanSecret);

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

/**
 * Factory creating the Cloudflare EmDash SandboxedPlugin instance.
 */
export function createEmDashBridgePlugin(runtimeOptions: PluginRuntimeOptions = {}): SandboxedPlugin {
  const allowInsecureLocal = runtimeOptions.allowInsecureLocal ?? false;
  const retryDelayMs = runtimeOptions.webhookRetryDelayMs ?? 150;

  return {
    routes: {
      health: async (ctx, req) => {
        const auth = await authorizeBridgeRequest(ctx, req, allowInsecureLocal);
        if (!auth.ok) {
          return jsonRawResponse(auth.status, { code: auth.code, message: auth.message });
        }

        const collections = await ctx.schema.listCollections();
        // H6: read approximate O(1) KV counter instead of scanning 5,000 rows on every /health probe.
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

      resolve: async (ctx, req) => {
        const auth = await authorizeBridgeRequest(ctx, req, allowInsecureLocal);
        if (!auth.ok) {
          return jsonRawResponse(auth.status, { code: auth.code, message: auth.message });
        }

        const rawUrl = queryParam(req, 'url');
        if (!rawUrl) {
          return jsonRawResponse(422, { code: 'invalid_input', message: 'url query parameter is required.' });
        }

        const resolved = await resolvePublishedItemByUrl(ctx, rawUrl);
        if (!resolved) {
          return jsonRawResponse(404, { code: 'document_not_found', message: 'No published EmDash entry matched the URL.' });
        }

        // M6: enforce collection revisions support up front so non-revisioned collections cannot queue unapplicable proposals.
        const colSchema = await ctx.schema.getCollection(resolved.item.collection);
        if (!colSchema || !Array.isArray(colSchema.supports) || !colSchema.supports.includes('revisions')) {
          return jsonRawResponse(422, {
            code: 'revisions_not_supported',
            message: `Collection "${resolved.item.collection}" does not have revisions enabled. Enable supports: ["revisions"] before proposing link edits.`,
          });
        }

        const requestedField = queryParam(req, 'field') || null;
        const field = detectRichField(resolved.item, requestedField);
        if (!field) {
          return jsonRawResponse(422, { code: 'field_not_found', message: 'No supported Portable Text or Markdown field was found.' });
        }

        const revision = await computeFieldRevision(field.value);
        const siteBase = (ctx.siteUrl ?? new URL(req.url).origin).replace(/\/+$/, '');
        const fullUrl = `${siteBase}${resolved.urlPath}`;

        return jsonRawResponse(200, {
          document_id: contentKeyOf(resolved.item.collection, resolved.item.id),
          collection: resolved.item.collection,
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

      document: async (ctx, req) => {
        const auth = await authorizeBridgeRequest(ctx, req, allowInsecureLocal);
        if (!auth.ok) {
          return jsonRawResponse(auth.status, { code: auth.code, message: auth.message });
        }

        const rawUrl = queryParam(req, 'url');
        if (!rawUrl) {
          return jsonRawResponse(422, { code: 'invalid_input', message: 'url query parameter is required.' });
        }

        const resolved = await resolvePublishedItemByUrl(ctx, rawUrl);
        if (!resolved) {
          return jsonRawResponse(404, { code: 'document_not_found', message: 'No published EmDash entry matched the URL.' });
        }

        // M6: enforce collection revisions support up front so non-revisioned collections cannot queue unapplicable proposals.
        const colSchema = await ctx.schema.getCollection(resolved.item.collection);
        if (!colSchema || !Array.isArray(colSchema.supports) || !colSchema.supports.includes('revisions')) {
          return jsonRawResponse(422, {
            code: 'revisions_not_supported',
            message: `Collection "${resolved.item.collection}" does not have revisions enabled. Enable supports: ["revisions"] before proposing link edits.`,
          });
        }

        const requestedField = queryParam(req, 'field') || null;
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
        const siteBase = (ctx.siteUrl ?? new URL(req.url).origin).replace(/\/+$/, '');
        const fullUrl = `${siteBase}${resolved.urlPath}`;
        const totalBlocks = extracted.blocks.length;
        const totalLinks = extracted.links.length;

        return jsonRawResponse(200, {
          document_id: contentKeyOf(resolved.item.collection, resolved.item.id),
          url: fullUrl,
          permalink: fullUrl,
          revision,
          content_format: field.format,
          status: resolved.item.status,
          collection: resolved.item.collection,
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

      'drafts/link': async (ctx, req) => {
        const auth = await authorizeBridgeRequest(ctx, req, allowInsecureLocal);
        if (!auth.ok) {
          return jsonRawResponse(auth.status, { code: auth.code, message: auth.message });
        }

        const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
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

        // M6: enforce collection revisions support up front so non-revisioned collections cannot queue unapplicable proposals.
        const colSchema = await ctx.schema.getCollection(resolved.item.collection);
        if (!colSchema || !Array.isArray(colSchema.supports) || !colSchema.supports.includes('revisions')) {
          return jsonRawResponse(422, {
            code: 'revisions_not_supported',
            message: `Collection "${resolved.item.collection}" does not have revisions enabled. Enable supports: ["revisions"] before proposing link edits.`,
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
        const contentKey = contentKeyOf(resolved.item.collection, resolved.item.id);
        const editUrl = buildEditProposalsUrl(ctx, req);

        // Idempotent retry on patch_id: return existing proposal without duplicating.
        if (patchId !== '') {
          const existing = await proposals.find({ where: { patchId, contentKey }, limit: 1 });
          if (existing.length === 1) {
            const row = existing[0]!;
            return jsonRawResponse(200, {
              proposal_id: row.id,
              edit_url: editUrl,
              before_excerpt: row.before_excerpt,
              after_excerpt: row.after_excerpt,
              revision: row.base_revision,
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

        // Validate fail-closed matching in memory BEFORE queuing the proposal. NEVER calls ctx.content.update() here!
        const simulated = applyLinkPatchToField(field, operationRaw, body);
        if (!simulated.ok) {
          return jsonRawResponse(422, { code: simulated.code, message: simulated.message });
        }

        const saved = await proposals.insert({
          kind: 'link',
          operation: operationRaw,
          status: 'pending',
          patchId: patchId || null,
          contentKey,
          collection: resolved.item.collection,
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
          proposal_id: saved.id,
          edit_url: editUrl,
          before_excerpt: simulated.before_excerpt,
          after_excerpt: simulated.after_excerpt,
          revision: currentRevision,
          status: 'pending',
        });
      },

      'drafts/meta': async (ctx, req) => {
        const auth = await authorizeBridgeRequest(ctx, req, allowInsecureLocal);
        if (!auth.ok) {
          return jsonRawResponse(auth.status, { code: auth.code, message: auth.message });
        }

        const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
        const rawUrl = typeof body.url === 'string' ? body.url.trim() : '';
        const metaTitle = typeof body.meta_title === 'string' ? body.meta_title.trim() : '';
        const metaDescription = typeof body.meta_description === 'string' ? body.meta_description.trim() : '';

        if (!rawUrl || (metaTitle === '' && metaDescription === '')) {
          return jsonRawResponse(422, { code: 'invalid_input', message: 'url and either meta_title or meta_description are required.' });
        }

        const resolved = await resolvePublishedItemByUrl(ctx, rawUrl);
        if (!resolved) {
          return jsonRawResponse(404, { code: 'document_not_found', message: 'No published EmDash entry matched the URL.' });
        }

        // M6: enforce collection revisions support up front so non-revisioned collections cannot queue unapplicable proposals.
        const colSchema = await ctx.schema.getCollection(resolved.item.collection);
        if (!colSchema || !Array.isArray(colSchema.supports) || !colSchema.supports.includes('revisions')) {
          return jsonRawResponse(422, {
            code: 'revisions_not_supported',
            message: `Collection "${resolved.item.collection}" does not have revisions enabled. Enable supports: ["revisions"] before proposing link edits.`,
          });
        }

        const proposals = ctx.storage.proposals;
        if (!proposals) {
          return jsonRawResponse(500, { code: 'storage_unavailable', message: 'Proposals storage collection is unavailable.' });
        }

        const patchId = typeof body.patch_id === 'string' ? body.patch_id.trim() : '';
        const contentKey = contentKeyOf(resolved.item.collection, resolved.item.id);
        const editUrl = buildEditProposalsUrl(ctx, req);

        if (patchId !== '') {
          const existing = await proposals.find({ where: { patchId, contentKey }, limit: 1 });
          if (existing.length === 1) {
            return jsonRawResponse(200, {
              proposal_id: existing[0]!.id,
              edit_url: editUrl,
              meta_apply: 'manual',
              idempotent_reuse: true,
            });
          }
        }

        const saved = await proposals.insert({
          kind: 'meta',
          operation: 'meta',
          status: 'pending',
          patchId: patchId || null,
          contentKey,
          collection: resolved.item.collection,
          itemId: resolved.item.id,
          urlPath: resolved.urlPath,
          meta_title: metaTitle || null,
          meta_description: metaDescription || null,
          meta_apply: 'manual',
          createdAt: new Date().toISOString(),
        });

        return jsonRawResponse(201, {
          proposal_id: saved.id,
          edit_url: editUrl,
          meta_apply: 'manual',
          status: 'pending',
        });
      },

      // ---- Private Admin Routes (require logged-in EmDash editor with content:edit_any) ----

      'proposals/apply': async (ctx, req) => {
        if (!assertAdminPermission(req)) {
          return { ok: false, status: 403, code: 'forbidden', message: 'content:edit_any permission is required.' };
        }

        const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
        const proposalId = typeof body.proposal_id === 'string' ? body.proposal_id.trim() : '';
        const proposals = ctx.storage.proposals;

        if (!proposalId || !proposals) {
          return { ok: false, status: 422, code: 'invalid_input', message: 'proposal_id is required.' };
        }

        const proposal = await proposals.get(proposalId);
        if (!proposal || proposal.status !== 'pending') {
          return { ok: false, status: 404, code: 'proposal_not_found', message: 'Pending proposal was not found.' };
        }

        // Sandboxed plugins cannot write EmDash's native `_emdash_seo` table via ctx.content.update();
        // display copy-ready SEO fields for manual apply in EmDash's SEO panel (Fable A12).
        if (proposal.kind === 'meta') {
          return {
            ok: false,
            status: 422,
            code: 'manual_seo_apply_required',
            meta_apply: 'manual',
            message: 'Copy the staged SEO title/description into the native EmDash SEO panel and publish.',
            meta_title: proposal.meta_title ?? null,
            meta_description: proposal.meta_description ?? null,
          };
        }

        const collection = String(proposal.collection ?? '');
        const itemId = String(proposal.itemId ?? '');
        const schema = await ctx.schema.getCollection(collection);
        const supports = Array.isArray(schema?.supports) ? schema.supports : [];

        // Fable A12 & Section C: Refuse if collection lacks "revisions" support so live rows are never mutated directly!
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

        // Fable A12 & Section C: Refuse if an editor draft already exists so in-progress work is never clobbered!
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

        // M6: fail closed whenever live.version or post-update version is missing or non-numeric.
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
        const reapplied = applyLinkPatchToField(field, operation, proposal);

        if (!reapplied.ok) {
          return { ok: false, status: 409, code: reapplied.code, message: reapplied.message };
        }

        const updatedItem = await ctx.content.update(collection, itemId, {
          [field.fieldName]: reapplied.content,
        });

        // Verify no concurrent editor save slipped between read and write (Fable Section C & M6).
        const afterCheck = await ctx.content.get(collection, itemId);
        const rawObservedVersion = afterCheck?.version ?? updatedItem.version;

        if (typeof rawObservedVersion !== 'number' || !Number.isFinite(rawObservedVersion)) {
          await proposals.update(proposalId, {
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

        const observedVersion = rawObservedVersion;

        if (observedVersion !== beforeVersion + 1) {
          await proposals.update(proposalId, {
            status: 'conflict',
            conflictReason: 'concurrent_write_detected',
          });
          return {
            ok: false,
            status: 409,
            code: 'concurrent_write_detected',
            message: `Concurrent editor save detected (expected version ${beforeVersion + 1}, observed ${observedVersion}). Review the revision history.`,
            expected_version: beforeVersion + 1,
            observed_version: observedVersion,
          };
        }

        const newRevision = await computeFieldRevision(reapplied.content);
        await proposals.update(proposalId, {
          status: 'applied',
          appliedRevision: newRevision,
          appliedAt: new Date().toISOString(),
          appliedBy: req.user?.id ?? 'editor',
        });

        return {
          ok: true,
          proposal_id: proposalId,
          status: 'applied',
          revision: newRevision,
          version: observedVersion,
        };
      },

      'proposals/dismiss': async (ctx, req) => {
        if (!assertAdminPermission(req)) {
          return { ok: false, status: 403, code: 'forbidden', message: 'content:edit_any permission is required.' };
        }
        const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
        const proposalId = typeof body.proposal_id === 'string' ? body.proposal_id.trim() : '';
        const proposals = ctx.storage.proposals;

        if (!proposalId || !proposals) {
          return { ok: false, status: 422, code: 'invalid_input', message: 'proposal_id is required.' };
        }

        const existing = await proposals.get(proposalId);
        if (!existing) {
          return { ok: false, status: 404, code: 'proposal_not_found', message: 'Proposal not found.' };
        }

        await proposals.update(proposalId, { status: 'dismissed', dismissedAt: new Date().toISOString() });
        return { ok: true, proposal_id: proposalId, status: 'dismissed' };
      },

      'settings/save': async (ctx, req) => {
        if (!assertAdminPermission(req)) {
          return { ok: false, status: 403, code: 'forbidden', message: 'content:edit_any permission is required.' };
        }

        const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;

        if (body.integration_id !== undefined) {
          const rawId = String(body.integration_id).trim();
          if (rawId !== '' && !/^\d+$/.test(rawId)) {
            return { ok: false, status: 422, code: 'invalid_input', message: 'integration_id must be a positive integer.' };
          }
          await ctx.kv.set(KV_INTEGRATION_ID, rawId);
        }

        if (typeof body.webhook_secret === 'string' && body.webhook_secret.trim() !== '') {
          const secret = body.webhook_secret.trim();
          if (!/^[\x21-\x7E]{16,256}$/.test(secret)) {
            return { ok: false, status: 422, code: 'invalid_input', message: 'webhook_secret must be 16 to 256 printable ASCII chars.' };
          }
          await ctx.kv.set(KV_WEBHOOK_SECRET, secret);
        }

        if (body.collection_routes && typeof body.collection_routes === 'object' && !Array.isArray(body.collection_routes)) {
          const clean: Record<string, string> = {};
          for (const [k, v] of Object.entries(body.collection_routes as Record<string, unknown>)) {
            if (typeof v === 'string' && v.trim() !== '') {
              clean[k] = v.trim();
            }
          }
          await ctx.kv.set(KV_COLLECTION_ROUTES, clean);
        }

        return { ok: true, saved: true };
      },

      'settings/rotate-token': async (ctx, req) => {
        if (!assertAdminPermission(req)) {
          return { ok: false, status: 403, code: 'forbidden', message: 'content:edit_any permission is required.' };
        }

        const rotated = await rotateBridgeToken(ctx);
        return { ok: true, token: rotated.token, hint: rotated.hint };
      },
    },

    hooks: {
      'content:afterPublish': async (ctx, event) => {
        const item = event.item ?? (await ctx.content.get(event.collection, event.id));
        if (!item) return;

        // 1. Keep O(1) URL index and approximate count in sync immediately on publish (handles slug/locale changes!).
        const patterns = await getRoutePatterns(ctx);
        const countDelta = await upsertUrlIndexEntry(ctx, item, patterns);
        await adjustUrlIndexCount(ctx, countDelta);

        const proposals = ctx.storage.proposals;
        if (!proposals) return;

        const key = contentKeyOf(item.collection, item.id);
        const applied = await proposals.find({ where: { contentKey: key, status: 'applied' } });
        if (applied.length === 0) return;

        const urlPath = computeContentUrlPath(item, patterns);
        const siteBase = (ctx.siteUrl ?? '').replace(/\/+$/, '');
        const fullUrl = siteBase ? `${siteBase}${urlPath}` : urlPath;

        for (const proposal of applied) {
          // Fable Section C: Verify our applied change actually made it into the published version!
          if (!verifyAppliedChangePresentInItem(item, proposal)) {
            await proposals.update(proposal.id, {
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
              collection: item.collection,
              url: fullUrl,
              revision,
              patch_id: proposal.patchId ? String(proposal.patchId) : null,
            },
            retryDelayMs,
          );

          await proposals.update(proposal.id, {
            status: delivery.sent ? 'published' : 'applied',
            webhookStatus: delivery.sent ? 'delivered' : delivery.reason ?? 'failed',
            publishedAt: new Date().toISOString(),
          });
        }
      },

      'content:afterUnpublish': async (ctx, event) => {
        await deleteUrlIndexEntry(ctx, event.collection, event.id);
      },

      'content:afterDelete': async (ctx, event) => {
        await deleteUrlIndexEntry(ctx, event.collection, event.id);
      },

      // Bounded incremental backfill so large sites (5,000+ entries) populate url_index within
      // Cloudflare Workers' 30-subrequest per-invocation budget (H6).
      cron: async (ctx) => {
        const collections = await ctx.schema.listCollections();
        if (collections.length === 0) return;

        const cursor = (await ctx.kv.get<{ collectionIndex: number; offset: number }>(KV_BACKFILL_CURSOR)) ?? {
          collectionIndex: 0,
          offset: 0,
        };
        const patterns = await getRoutePatterns(ctx);

        const colIdx = cursor.collectionIndex < collections.length ? cursor.collectionIndex : 0;
        const collection = collections[colIdx]!;
        const page = await ctx.content.list(collection.slug, {
          status: 'published',
          limit: BACKFILL_PAGE_SIZE,
          offset: cursor.offset,
        });

        let totalDelta = 0;
        for (const item of page.items) {
          totalDelta += await upsertUrlIndexEntry(ctx, item, patterns);
        }
        await adjustUrlIndexCount(ctx, totalDelta);

        if (page.items.length < BACKFILL_PAGE_SIZE) {
          await ctx.kv.set(KV_BACKFILL_CURSOR, {
            collectionIndex: (colIdx + 1) % collections.length,
            offset: 0,
          });
        } else {
          await ctx.kv.set(KV_BACKFILL_CURSOR, {
            collectionIndex: colIdx,
            offset: cursor.offset + page.items.length,
          });
        }
      },
    },

    admin: {
      renderPage: async (ctx, pagePath) => {
        const proposals = ctx.storage.proposals;
        if (pagePath === '/settings') {
          const [hint, integrationId, hasSecret] = await Promise.all([
            ctx.kv.get<string>(KV_TOKEN_HINT),
            ctx.kv.get<string>(KV_INTEGRATION_ID),
            ctx.kv.get<string>(KV_WEBHOOK_SECRET),
          ]);
          return {
            type: 'page',
            title: 'AnchorGenius Bridge Settings',
            blocks: [
              { type: 'text', value: `Bridge token: ${hint ?? 'not configured'}` },
              { type: 'text', value: `Integration ID: ${integrationId ?? 'not configured'}` },
              { type: 'text', value: `Webhook target: ${ANCHORGENIUS_WEBHOOK_ORIGIN}/api/v1/webhooks/emdash/{integration_id}` },
              { type: 'text', value: `Webhook secret: ${hasSecret ? 'configured' : 'not configured'}` },
            ],
          };
        }

        const pending = proposals ? await proposals.find({ where: { status: 'pending' }, limit: 100 }) : [];
        return {
          type: 'page',
          title: 'AnchorGenius SEO Proposals',
          blocks: pending.map((p) => ({
            type: 'card',
            id: p.id,
            title: `${String(p.kind ?? 'link')} (${String(p.operation ?? '')}) on ${String(p.urlPath ?? '')}`,
            body:
              p.kind === 'meta'
                ? `Manual SEO apply required. Title: ${String(p.meta_title ?? '')} | Description: ${String(p.meta_description ?? '')}`
                : `Before: ${String(p.before_excerpt ?? '')} -> After: ${String(p.after_excerpt ?? '')}`,
            actions:
              p.kind === 'meta'
                ? [{ label: 'Dismiss', route: 'proposals/dismiss', payload: { proposal_id: p.id } }]
                : [
                    { label: 'Apply to Draft Revision', route: 'proposals/apply', payload: { proposal_id: p.id } },
                    { label: 'Dismiss', route: 'proposals/dismiss', payload: { proposal_id: p.id } },
                  ],
          })),
        };
      },

      renderWidget: async (ctx) => {
        const proposals = ctx.storage.proposals;
        const pending = proposals ? await proposals.find({ where: { status: 'pending' }, limit: 100 }) : [];
        return {
          type: 'widget',
          title: 'SEO Proposals',
          metric: pending.length,
          label: 'pending review',
        };
      },
    },
  };
}

const plugin: SandboxedPlugin = createEmDashBridgePlugin();
export default plugin;
