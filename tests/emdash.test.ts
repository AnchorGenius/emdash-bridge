import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { rotateBridgeToken, signWebhookV2 } from '../src/auth.ts';
import {
  extractMarkdownDocument,
  patchMarkdownInsert,
  patchMarkdownUpdateOrRemove,
} from '../src/markdown-patcher.ts';
import { createEmDashBridgePlugin } from '../src/plugin.ts';
import {
  computeFieldRevision,
  extractPortableTextDocument,
  generateFreshKey,
  normalizeVisibleText,
  patchPortableTextInsert,
  patchPortableTextRemove,
  patchPortableTextUpdate,
} from '../src/portable-text.ts';
import type {
  BlockResponse,
  EmDashCollectionSchema,
  EmDashContentItem,
  PluginContext,
  PluginResponse,
  PluginStorageCollection,
  PortableTextBlock,
  StorageData,
} from '../src/types.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseRawJson<T = Record<string, unknown>>(res: unknown): { status: number; body: T } {
  const raw = res as PluginResponse;
  assert.equal(raw.__emdashPluginResponse, true, 'Raw route must return pluginResponse() shape');
  assert.equal(raw.body?.kind, 'text');
  const text = raw.body?.kind === 'text' ? raw.body.value : '{}';
  return { status: raw.status, body: JSON.parse(text) as T };
}

class MemoryStorage implements PluginStorageCollection {
  private rows = new Map<string, StorageData>();
  public opCount = 0;
  public queryCount = 0;

  async get(id: string): Promise<StorageData | null> {
    this.opCount++;
    const r = this.rows.get(id);
    return r ? structuredClone(r) : null;
  }

  async put(id: string, data: StorageData): Promise<void> {
    this.opCount++;
    this.rows.set(id, structuredClone(data));
  }

  async delete(id: string): Promise<boolean> {
    this.opCount++;
    return this.rows.delete(id);
  }

  async query(options?: {
    where?: Record<string, unknown>;
    limit?: number;
    cursor?: string;
  }): Promise<{ items: Array<{ id: string; data: StorageData }>; cursor?: string; hasMore: boolean }> {
    this.opCount++;
    this.queryCount++;
    const where = options?.where ?? {};
    const matched: Array<{ id: string; data: StorageData }> = [];
    for (const [id, data] of this.rows.entries()) {
      let match = true;
      for (const [k, v] of Object.entries(where)) {
        if (data[k] !== v) {
          match = false;
          break;
        }
      }
      if (match) matched.push({ id, data: structuredClone(data) });
    }
    const start = options?.cursor ? Number.parseInt(options.cursor, 10) || 0 : 0;
    const limit = options?.limit ?? 50;
    const slice = matched.slice(start, start + limit);
    const nextStart = start + slice.length;
    const hasMore = nextStart < matched.length;
    return {
      items: slice,
      ...(hasMore ? { cursor: String(nextStart) } : {}),
      hasMore,
    };
  }

  async count(where?: Record<string, unknown>): Promise<number> {
    this.opCount++;
    const res = await this.query({ where, limit: 10000 });
    return res.items.length;
  }
}

function createMockEmDashContext(opts?: {
  collections?: EmDashCollectionSchema[];
  items?: EmDashContentItem[];
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  onUpdateBumpVersion?: (item: EmDashContentItem) => number | undefined;
  publicUrlResolver?: (collection: string, item: EmDashContentItem) => string | null;
  omitSettings?: boolean;
}) {
  const kvStore = new Map<string, unknown>();
  const settingsStore = new Map<string, unknown>();
  const scheduledCrons = new Map<string, string>();
  let kvWrites = 0;
  let totalSubrequests = 0;
  const itemsMap = new Map<string, EmDashContentItem>();
  for (const it of opts?.items ?? []) {
    itemsMap.set(`${it.type}:${it.id}`, structuredClone(it));
  }

  const schemas = new Map<string, EmDashCollectionSchema>();
  for (const s of opts?.collections ?? [
    {
      slug: 'posts',
      supports: ['revisions'],
      fields: [{ slug: 'body', type: 'portableText' }],
    },
  ]) {
    schemas.set(s.slug, s);
  }

  const proposalsStorage = new MemoryStorage();
  const urlIndexStorage = new MemoryStorage();

  const ctx: PluginContext = {
    plugin: { id: 'anchorgenius-bridge', version: '1.1.1' },
    site: { name: 'Brew Blog', url: 'https://brew.example', locale: 'en' },
    kv: {
      async get<T = unknown>(key: string): Promise<T | null> {
        totalSubrequests++;
        return kvStore.has(key) ? (structuredClone(kvStore.get(key)) as T) : null;
      },
      async set(key: string, value: unknown): Promise<void> {
        totalSubrequests++;
        kvWrites++;
        kvStore.set(key, structuredClone(value));
      },
      async delete(key: string): Promise<boolean> {
        totalSubrequests++;
        kvWrites++;
        return kvStore.delete(key);
      },
    },
    ...(opts?.omitSettings
      ? {}
      : {
          settings: {
            async get<T = unknown>(key: string): Promise<T | null> {
              totalSubrequests++;
              return settingsStore.has(key) ? (structuredClone(settingsStore.get(key)) as T) : null;
            },
            async set(key: string, value: unknown): Promise<void> {
              totalSubrequests++;
              settingsStore.set(key, structuredClone(value));
            },
            async delete(key: string): Promise<boolean> {
              totalSubrequests++;
              return settingsStore.delete(key);
            },
          },
        }),
    storage: {
      proposals: proposalsStorage,
      url_index: urlIndexStorage,
    },
    content: {
      async get(collection: string, id: string): Promise<EmDashContentItem | null> {
        totalSubrequests++;
        const found = itemsMap.get(`${collection}:${id}`);
        return found ? structuredClone(found) : null;
      },
      async list(
        collection: string,
        options?: { limit?: number; cursor?: string; where?: { status?: string; locale?: string } },
      ) {
        totalSubrequests++;
        const all = [...itemsMap.values()].filter(
          (i) =>
            i.type === collection &&
            (!options?.where?.status || i.status === options.where.status) &&
            (!options?.where?.locale || i.locale === options.where.locale),
        );
        const start = options?.cursor ? Number.parseInt(options.cursor, 10) || 0 : 0;
        const limit = options?.limit ?? all.length;
        const slice = all.slice(start, start + limit).map((x) => structuredClone(x));
        const nextStart = start + slice.length;
        const hasMore = nextStart < all.length;
        return { items: slice, ...(hasMore ? { cursor: String(nextStart) } : {}), hasMore };
      },
      async update(collection: string, id: string, data: Record<string, unknown>): Promise<EmDashContentItem> {
        totalSubrequests++;
        const key = `${collection}:${id}`;
        const existing = itemsMap.get(key);
        if (!existing) throw new Error('not found');
        const nextVersion = opts?.onUpdateBumpVersion
          ? opts.onUpdateBumpVersion(existing)
          : (existing.version ?? 1) + 1;
        const next: EmDashContentItem = {
          ...existing,
          version: nextVersion,
          data: { ...existing.data, ...structuredClone(data) },
        };
        itemsMap.set(key, next);
        return structuredClone(next);
      },
      ...(opts?.publicUrlResolver
        ? {
            async getPublicUrl(collection: string, id: string): Promise<string | null> {
              totalSubrequests++;
              const item = itemsMap.get(`${collection}:${id}`);
              return item ? opts.publicUrlResolver!(collection, item) : null;
            },
          }
        : {}),
    },
    schema: {
      async listCollections() {
        totalSubrequests++;
        return [...schemas.values()];
      },
      async getCollection(slug: string) {
        totalSubrequests++;
        return schemas.get(slug) ?? null;
      },
    },
    http: {
      fetch: opts?.fetchImpl ?? (async () => new Response('{"handled":true}', { status: 200 })),
    },
    cron: {
      async schedule(name: string, task: { schedule: string }) {
        scheduledCrons.set(name, task.schedule);
      },
      async cancel(name: string) {
        scheduledCrons.delete(name);
      },
    },
    log: {
      info: () => {},
      warn: () => {},
      error: () => {},
    },
  };

  return {
    ctx,
    itemsMap,
    schemas,
    urlIndexStorage,
    proposalsStorage,
    scheduledCrons,
    getKvWrites: () => kvWrites,
    getTotalSubrequests: () => totalSubrequests + proposalsStorage.opCount + urlIndexStorage.opCount,
    resetCounters: () => {
      totalSubrequests = 0;
      proposalsStorage.opCount = 0;
      proposalsStorage.queryCount = 0;
      urlIndexStorage.opCount = 0;
      urlIndexStorage.queryCount = 0;
    },
  };
}

describe('Portable Text AST engine', () => {
  it('counts adjacent formatted spans sharing one link markDef as a single logical link', () => {
    const blocks: PortableTextBlock[] = [
      {
        _type: 'block',
        _key: 'b1',
        style: 'normal',
        markDefs: [{ _type: 'link', _key: 'l1', href: '/old-guide', blank: true }],
        children: [
          { _type: 'span', _key: 's1', text: 'Read our ', marks: [] },
          { _type: 'span', _key: 's2', text: 'coffee ', marks: ['l1'] },
          { _type: 'span', _key: 's3', text: 'grinder', marks: ['l1', 'strong'] },
          { _type: 'span', _key: 's4', text: ' guide', marks: ['l1'] },
          { _type: 'span', _key: 's5', text: ' today.', marks: [] },
        ],
      },
    ];

    const doc = extractPortableTextDocument(blocks);
    assert.equal(doc.ok, true);
    if (!doc.ok) return;
    assert.equal(doc.blocks[0]!.eligible, true);
    assert.equal(doc.links.length, 1);
    assert.equal(doc.links[0]!.anchor_text, 'coffee grinder guide');
    assert.equal(doc.links[0]!.supports_rel, false);
    assert.ok(doc.links[0]!.context_excerpt.includes('coffee grinder guide'));
    assert.equal(doc.links[0]!.href, '/old-guide');

    const updated = patchPortableTextUpdate(blocks, {
      before_excerpt: 'Read our coffee grinder guide today.',
      link_id: doc.links[0]!.link_id,
      target_url: '/buy/coffee-grinders',
    });
    assert.equal(updated.ok, true);
    if (!updated.ok) return;
    const def = updated.content[0]!.markDefs![0]!;
    assert.equal(def.href, '/buy/coffee-grinders');
    assert.equal(def.blank, true);

    const relErr = patchPortableTextUpdate(blocks, {
      before_excerpt: 'Read our coffee grinder guide today.',
      existing_href: '/old-guide',
      rel: 'nofollow',
    });
    assert.equal(relErr.ok, false);
    if (!relErr.ok) assert.equal(relErr.code, 'unsupported_operation');
  });

  it('handles shared markDefs: updating one clones a fresh _key, removing earlier keeps markDef, removing last deletes it', () => {
    const blocks: PortableTextBlock[] = [
      {
        _type: 'block',
        _key: 'b1',
        style: 'normal',
        markDefs: [{ _type: 'link', _key: 'shared1', href: '/shared-target', blank: true }],
        children: [
          { _type: 'span', _key: 's1', text: 'First link is ', marks: [] },
          { _type: 'span', _key: 's2', text: 'burr grinders', marks: ['shared1'] },
          { _type: 'span', _key: 's3', text: ' and second link is ', marks: [] },
          { _type: 'span', _key: 's4', text: 'blade grinders', marks: ['shared1'] },
          { _type: 'span', _key: 's5', text: '.', marks: [] },
        ],
      },
    ];

    const upd = patchPortableTextUpdate(blocks, {
      before_excerpt: 'and second link is blade grinders.',
      existing_href: '/shared-target',
      existing_anchor: 'blade grinders',
      target_url: '/buy/blade-grinders',
    });
    assert.equal(upd.ok, true);
    if (!upd.ok) return;

    assert.equal(upd.content[0]!.markDefs!.length, 2);
    assert.equal(upd.content[0]!.markDefs![0]!.href, '/shared-target');
    assert.equal(upd.content[0]!.markDefs![1]!.href, '/buy/blade-grinders');
    assert.equal(upd.content[0]!.markDefs![1]!.blank, true);

    const extracted = extractPortableTextDocument(upd.content);
    assert.equal(extracted.ok, true);
    if (!extracted.ok) return;
    assert.equal(extracted.links[0]!.href, '/shared-target');
    assert.equal(extracted.links[1]!.href, '/buy/blade-grinders');

    const remFirst = patchPortableTextRemove(blocks, {
      before_excerpt: 'First link is burr grinders and',
      existing_href: '/shared-target',
      existing_anchor: 'burr grinders',
    });
    assert.equal(remFirst.ok, true);
    if (!remFirst.ok) return;
    assert.equal(remFirst.content[0]!.markDefs!.length, 1);

    const remLast = patchPortableTextRemove(remFirst.content, {
      before_excerpt: 'second link is blade grinders.',
      existing_href: '/shared-target',
      existing_anchor: 'blade grinders',
    });
    assert.equal(remLast.ok, true);
    if (!remLast.ok) return;
    assert.equal(remLast.content[0]!.markDefs!.length, 0);
  });

  it('generates fresh non-colliding _keys and fails cleanly on oversized articles', () => {
    const existing = new Set(['strong', 'em', 'code', 'underline', 'strike-through', 'k1']);
    for (let i = 0; i < 50; i++) {
      const k = generateFreshKey(existing, 'lnk');
      assert.ok(!['strong', 'em', 'code', 'underline', 'strike-through'].includes(k));
    }

    const huge: PortableTextBlock[] = Array.from({ length: 2005 }, (_, i) => ({
      _type: 'block',
      _key: `b${i}`,
      style: 'normal',
      children: [{ _type: 'span', _key: `s${i}`, text: `Paragraph ${i}`, marks: [] }],
    }));
    const doc = extractPortableTextDocument(huge);
    assert.equal(doc.ok, false);
    if (!doc.ok) assert.equal(doc.code, 'document_too_large');
  });

  it('passes shared matching-vectors.json Markdown cases in EmDash Markdown patcher', () => {
    const localVectors = path.resolve(__dirname, './fixtures/matching-vectors.json');
    const vectorsPath = fs.existsSync(localVectors) ? localVectors : path.resolve(__dirname, '../../../spec/matching-vectors.json');
    const vectorsRaw = fs.readFileSync(vectorsPath, 'utf8');
    const vectors = JSON.parse(vectorsRaw) as {
      markdown_cases: Array<{
        id: string;
        operation: 'insert' | 'update' | 'remove';
        content: string;
        before_excerpt: string;
        anchor_text?: string;
        target_url?: string;
        existing_href?: string;
        existing_anchor?: string;
        new_anchor_text?: string;
        rel?: string;
        expect_ok: boolean;
        expect_content?: string;
      }>;
    };

    for (const c of vectors.markdown_cases) {
      if (c.content.startsWith('---')) continue;

      const res =
        c.operation === 'insert'
          ? patchMarkdownInsert(c.content, {
              before_excerpt: c.before_excerpt,
              anchor_text: c.anchor_text ?? '',
              target_url: c.target_url ?? '',
              rel: c.rel ?? null,
            })
          : patchMarkdownUpdateOrRemove(c.content, c.operation, {
              before_excerpt: c.before_excerpt,
              existing_href: c.existing_href ?? null,
              existing_anchor: c.existing_anchor ?? null,
              target_url: c.target_url ?? null,
              new_anchor_text: c.new_anchor_text ?? null,
              rel: c.rel,
            });

      assert.equal(res.ok, c.expect_ok, `Markdown vector ${c.id} mismatch: ${JSON.stringify(res)}`);
      if (c.expect_ok && res.ok && c.expect_content) {
        assert.equal(res.content, c.expect_content, `Markdown vector ${c.id} content mismatch`);
      }
    }

    const mdDoc = extractMarkdownDocument('Check our [coffee guide](/guides/coffee) today.');
    assert.equal(mdDoc.ok, true);
    if (mdDoc.ok) {
      assert.equal(mdDoc.blocks[0]!.eligible, true);
      assert.equal(mdDoc.links.length, 1);
      assert.equal(mdDoc.links[0]!.href, '/guides/coffee');
      assert.equal(mdDoc.links[0]!.anchor_text, 'coffee guide');
      assert.equal(mdDoc.links[0]!.supports_rel, false);
    }

    assert.equal(normalizeVisibleText('Brewer&rsquo;s&nbsp;&amp; Grinder'), "Brewer's & Grinder");
    const keepBracket = patchMarkdownUpdateOrRemove('See [coffee \\[burr\\] guide](/old) today.', 'update', {
      before_excerpt: 'See coffee \\[burr\\] guide today.',
      existing_href: '/old',
      target_url: '/buy/grinders(2026)',
    });
    assert.equal(keepBracket.ok, true);
    if (keepBracket.ok) {
      assert.equal(keepBracket.content, 'See [coffee \\[burr\\] guide](/buy/grinders%282026%29) today.');
    }
    const htmlAnchor = patchMarkdownUpdateOrRemove('See [coffee guide](/old) today.', 'update', {
      before_excerpt: 'See coffee guide today.',
      existing_href: '/old',
      new_anchor_text: '<script>x</script>',
    });
    assert.equal(htmlAnchor.ok, false);
    if (!htmlAnchor.ok) assert.equal(htmlAnchor.code, 'unsafe_context');
  });
});

describe('EmDash 1.x Sandboxed Plugin lifecycle, Block Kit admin UI, 5,000-entry O(1) URL index, and v2 webhooks', () => {
  it('enforces zero KV writes on failed auth, refuses missing revisions & existing drafts, and detects concurrent editor writes', async () => {
    const initialBody: PortableTextBlock[] = [
      {
        _type: 'block',
        _key: 'b1',
        style: 'normal',
        markDefs: [],
        children: [{ _type: 'span', _key: 's1', text: 'Read our coffee grinder guide before brewing.', marks: [] }],
      },
    ];

    const noRev = createMockEmDashContext({
      collections: [{ slug: 'notes', supports: [], fields: [{ slug: 'body', type: 'portableText' }] }],
      items: [
        {
          id: 'n1',
          type: 'notes',
          slug: 'pour-over',
          status: 'published',
          version: 1,
          draftRevisionId: null,
          data: { body: initialBody },
        },
      ],
    });
    const plugin = createEmDashBridgePlugin({ webhookRetryDelayMs: 0 });
    const { token } = await rotateBridgeToken(noRev.ctx);

    await plugin.hooks['plugin:activate']!({}, noRev.ctx);
    assert.equal(noRev.scheduledCrons.get('url_index_backfill'), '*/15 * * * *');
    await plugin.hooks['plugin:deactivate']!({}, noRev.ctx);
    assert.equal(noRev.scheduledCrons.has('url_index_backfill'), false);

    await plugin.hooks['content:afterPublish']!(
      { collection: 'notes', content: noRev.itemsMap.get('notes:n1')! },
      noRev.ctx,
    );

    const kvBeforeBadAuth = noRev.getKvWrites();
    const unauth = parseRawJson(
      await plugin.routes.health!.handler(
        {
          input: {},
          request: {
            method: 'GET',
            url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/health',
            headers: { 'x-bridge-token': 'agb_wrong_token_000000000000000000000' },
          },
        },
        noRev.ctx,
      ),
    );
    assert.equal(unauth.status, 401);
    assert.equal(noRev.getKvWrites(), kvBeforeBadAuth);

    const stagedNoRev = parseRawJson<{ code: string }>(
      await plugin.routes['drafts/link']!.handler(
        {
          input: {
            url: 'https://brew.example/notes/pour-over',
            operation: 'insert',
            before_excerpt: 'Read our coffee grinder guide before brewing.',
            anchor_text: 'coffee grinder guide',
            target_url: '/buy/grinders',
            patch_id: '101',
          },
          request: {
            method: 'POST',
            url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/drafts/link',
            headers: { 'x-bridge-token': token },
          },
        },
        noRev.ctx,
      ),
    );
    assert.equal(stagedNoRev.status, 422);
    assert.equal(stagedNoRev.body.code, 'revisions_not_supported');
    assert.deepEqual(noRev.itemsMap.get('notes:n1')!.data.body, initialBody);

    noRev.schemas.set('notes', { slug: 'notes', supports: ['revisions'], fields: [{ slug: 'body', type: 'portableText' }] });
    const staged = parseRawJson<{ proposal_id: string }>(
      await plugin.routes['drafts/link']!.handler(
        {
          input: {
            url: 'https://brew.example/notes/pour-over',
            operation: 'insert',
            before_excerpt: 'Read our coffee grinder guide before brewing.',
            anchor_text: 'coffee grinder guide',
            target_url: '/buy/grinders',
            patch_id: '101',
          },
          request: {
            method: 'POST',
            url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/drafts/link',
            headers: { 'x-bridge-token': token },
          },
        },
        noRev.ctx,
      ),
    );
    assert.equal(staged.status, 201);
    assert.deepEqual(noRev.itemsMap.get('notes:n1')!.data.body, initialBody);

    noRev.schemas.set('notes', { slug: 'notes', supports: [], fields: [{ slug: 'body', type: 'portableText' }] });
    const applyNoRev = (await plugin.routes['proposals/apply']!.handler(
      {
        input: { proposal_id: staged.body.proposal_id },
        request: {
          method: 'POST',
          url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/proposals/apply',
          headers: {},
        },
        user: { id: 'editor-1', role: 40 },
      },
      noRev.ctx,
    )) as Record<string, unknown>;
    assert.equal(applyNoRev.ok, false);
    assert.equal(applyNoRev.code, 'revisions_not_enabled');
    assert.deepEqual(noRev.itemsMap.get('notes:n1')!.data.body, initialBody);

    noRev.schemas.set('notes', { slug: 'notes', supports: ['revisions'], fields: [{ slug: 'body', type: 'portableText' }] });
    delete noRev.itemsMap.get('notes:n1')!.version;
    const applyNoVer = (await plugin.routes['proposals/apply']!.handler(
      {
        input: { proposal_id: staged.body.proposal_id },
        request: {
          method: 'POST',
          url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/proposals/apply',
          headers: {},
        },
        user: { id: 'editor-1', role: 40 },
      },
      noRev.ctx,
    )) as Record<string, unknown>;
    assert.equal(applyNoVer.ok, false);
    assert.equal(applyNoVer.code, 'version_unavailable');

    const missingAfterVer = createMockEmDashContext({
      items: [
        {
          id: 'p_nv',
          type: 'posts',
          slug: 'no-after-ver',
          status: 'published',
          version: 2,
          draftRevisionId: null,
          data: { body: initialBody },
        },
      ],
      onUpdateBumpVersion: () => undefined,
    });
    const tokNv = (await rotateBridgeToken(missingAfterVer.ctx)).token;
    await plugin.hooks['content:afterPublish']!(
      { collection: 'posts', content: missingAfterVer.itemsMap.get('posts:p_nv')! },
      missingAfterVer.ctx,
    );
    const stagedNv = parseRawJson<{ proposal_id: string }>(
      await plugin.routes['drafts/link']!.handler(
        {
          input: {
            url: 'https://brew.example/posts/no-after-ver',
            operation: 'insert',
            before_excerpt: 'Read our coffee grinder guide before brewing.',
            anchor_text: 'coffee grinder guide',
            target_url: '/buy/grinders',
            patch_id: '199',
          },
          request: {
            method: 'POST',
            url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/drafts/link',
            headers: { 'x-bridge-token': tokNv },
          },
        },
        missingAfterVer.ctx,
      ),
    );
    const nvApply = (await plugin.routes['proposals/apply']!.handler(
      {
        input: { proposal_id: stagedNv.body.proposal_id },
        request: {
          method: 'POST',
          url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/proposals/apply',
          headers: {},
        },
        user: { id: 'editor-1', role: 40 },
      },
      missingAfterVer.ctx,
    )) as Record<string, unknown>;
    assert.equal(nvApply.ok, false);
    assert.equal(nvApply.code, 'version_unavailable');

    const withDraft = createMockEmDashContext({
      items: [
        {
          id: 'p1',
          type: 'posts',
          slug: 'pour-over',
          status: 'published',
          version: 3,
          draftRevisionId: 'rev_editor_wip_99',
          data: { body: initialBody },
        },
      ],
    });
    const tok2 = (await rotateBridgeToken(withDraft.ctx)).token;
    await plugin.hooks['content:afterPublish']!(
      { collection: 'posts', content: withDraft.itemsMap.get('posts:p1')! },
      withDraft.ctx,
    );
    const staged2 = parseRawJson<{ proposal_id: string }>(
      await plugin.routes['drafts/link']!.handler(
        {
          input: {
            url: 'https://brew.example/posts/pour-over',
            operation: 'insert',
            before_excerpt: 'Read our coffee grinder guide before brewing.',
            anchor_text: 'coffee grinder guide',
            target_url: '/buy/grinders',
            patch_id: '102',
          },
          request: {
            method: 'POST',
            url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/drafts/link',
            headers: { 'x-bridge-token': tok2 },
          },
        },
        withDraft.ctx,
      ),
    );

    const applyDraftConflict = (await plugin.routes['proposals/apply']!.handler(
      {
        input: { proposal_id: staged2.body.proposal_id },
        request: {
          method: 'POST',
          url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/proposals/apply',
          headers: {},
        },
        user: { id: 'editor-1', role: 40 },
      },
      withDraft.ctx,
    )) as Record<string, unknown>;
    assert.equal(applyDraftConflict.ok, false);
    assert.equal(applyDraftConflict.code, 'existing_draft_conflict');
    assert.equal(withDraft.itemsMap.get('posts:p1')!.draftRevisionId, 'rev_editor_wip_99');
    assert.deepEqual(withDraft.itemsMap.get('posts:p1')!.data.body, initialBody);

    const race = createMockEmDashContext({
      items: [
        {
          id: 'p2',
          type: 'posts',
          slug: 'espresso',
          status: 'published',
          version: 5,
          draftRevisionId: null,
          data: { body: initialBody },
        },
      ],
      onUpdateBumpVersion: (item) => (item.version ?? 1) + 2,
    });
    const tok3 = (await rotateBridgeToken(race.ctx)).token;
    await plugin.hooks['content:afterPublish']!(
      { collection: 'posts', content: race.itemsMap.get('posts:p2')! },
      race.ctx,
    );
    const staged3 = parseRawJson<{ proposal_id: string }>(
      await plugin.routes['drafts/link']!.handler(
        {
          input: {
            url: 'https://brew.example/posts/espresso',
            operation: 'insert',
            before_excerpt: 'Read our coffee grinder guide before brewing.',
            anchor_text: 'coffee grinder guide',
            target_url: '/buy/grinders',
            patch_id: '103',
          },
          request: {
            method: 'POST',
            url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/drafts/link',
            headers: { 'x-bridge-token': tok3 },
          },
        },
        race.ctx,
      ),
    );

    const raceApply = (await plugin.routes['proposals/apply']!.handler(
      {
        input: { proposal_id: staged3.body.proposal_id },
        request: {
          method: 'POST',
          url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/proposals/apply',
          headers: {},
        },
        user: { id: 'editor-1', role: 40 },
      },
      race.ctx,
    )) as Record<string, unknown>;
    assert.equal(raceApply.ok, false);
    assert.equal(raceApply.code, 'concurrent_write_detected');
  });

  it('resolves URLs across 5,000 entries, locales, and changed slugs in O(1), and renders valid Block Kit admin UI', async () => {
    const items: EmDashContentItem[] = Array.from({ length: 5000 }, (_, i) => ({
      id: `id_${i}`,
      type: 'posts',
      slug: `article-${i}`,
      locale: i % 2 === 0 ? 'en' : 'de',
      status: 'published',
      version: 1,
      draftRevisionId: null,
      data: {
        body: [
          {
            _type: 'block',
            _key: 'b1',
            style: 'normal',
            children: [{ _type: 'span', _key: 's1', text: `Body for article ${i}.`, marks: [] }],
          },
        ],
      },
    }));

    const env = createMockEmDashContext({ items });
    const plugin = createEmDashBridgePlugin({ webhookRetryDelayMs: 0 });
    const { token } = await rotateBridgeToken(env.ctx);

    env.resetCounters();
    await plugin.hooks.cron!({ name: 'url_index_backfill' }, env.ctx);
    const singleTickSubrequests = env.getTotalSubrequests();
    assert.ok(singleTickSubrequests <= 25, `Single cron tick used ${singleTickSubrequests} subrequests (must be <= 25).`);

    env.resetCounters();
    const healthRes = parseRawJson<{ url_index_entries: number; plugin_version: string }>(
      await plugin.routes.health!.handler(
        {
          input: {},
          request: {
            method: 'GET',
            url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/health',
            headers: { 'x-bridge-token': token },
          },
        },
        env.ctx,
      ),
    );
    assert.equal(healthRes.status, 200);
    assert.equal(env.urlIndexStorage.queryCount, 0, '/health must perform ZERO url_index.query() scans.');
    assert.equal(healthRes.body.url_index_entries, 6);
    assert.equal(healthRes.body.plugin_version, '1.1.1');

    for (let i = 6; i < 5000; i++) {
      const it = items[i]!;
      await env.ctx.storage.url_index!.put(`posts:${it.id}`, {
        urlPath: `/${it.locale}/posts/${it.slug}`,
        contentKey: `posts:${it.id}`,
        collection: 'posts',
        itemId: it.id,
        slug: it.slug,
        locale: it.locale ?? null,
      });
    }

    const resDe = parseRawJson<{ document_id: string; permalink: string; seo: { provider: string } }>(
      await plugin.routes.document!.handler(
        {
          input: { url: 'https://brew.example/de/posts/article-4999' },
          request: {
            method: 'GET',
            url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/document?url=https%3A%2F%2Fbrew.example%2Fde%2Fposts%2Farticle-4999',
            headers: { 'x-bridge-token': token },
          },
        },
        env.ctx,
      ),
    );
    assert.equal(resDe.status, 200);
    assert.equal(resDe.body.document_id, 'posts:id_4999');
    assert.equal(resDe.body.permalink, 'https://brew.example/de/posts/article-4999');
    assert.equal(resDe.body.seo.provider, 'emdash');

    const renamed = env.itemsMap.get('posts:id_4999')!;
    renamed.slug = 'renamed-german-guide';
    await plugin.hooks['content:afterPublish']!({ collection: 'posts', content: renamed }, env.ctx);

    const oldLookup = parseRawJson(
      await plugin.routes.resolve!.handler(
        {
          input: { url: 'https://brew.example/de/posts/article-4999' },
          request: {
            method: 'GET',
            url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/resolve',
            headers: { 'x-bridge-token': token },
          },
        },
        env.ctx,
      ),
    );
    assert.equal(oldLookup.status, 404);

    const newLookup = parseRawJson<{ url: string; permalink: string }>(
      await plugin.routes.resolve!.handler(
        {
          input: { url: 'https://brew.example/de/posts/renamed-german-guide' },
          request: {
            method: 'GET',
            url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/resolve',
            headers: { 'x-bridge-token': token },
          },
        },
        env.ctx,
      ),
    );
    assert.equal(newLookup.status, 200);
    assert.equal(newLookup.body.permalink, 'https://brew.example/de/posts/renamed-german-guide');
    assert.equal(newLookup.body.url, newLookup.body.permalink);

    await env.ctx.storage.proposals!.put('prop_meta_1', {
      kind: 'meta',
      status: 'pending',
      collection: 'posts',
      itemId: 'id_4999',
      urlPath: '/de/posts/renamed-german-guide',
      meta_title: 'New Title',
      meta_description: 'New Desc',
    });

    const proposalsUi = (await plugin.routes.admin!.handler(
      {
        input: { type: 'page_load', page: '/proposals' },
        request: { method: 'POST', url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/admin', headers: {} },
        user: { id: 'editor-1', role: 40 },
      },
      env.ctx,
    )) as BlockResponse;
    assert.ok(proposalsUi.blocks.length >= 4);
    assert.ok(!JSON.stringify(proposalsUi).includes('\u2014'), 'Admin Block Kit response must not contain em dashes.');

    const widgetUi = (await plugin.routes.admin!.handler(
      {
        input: { type: 'page_load', page: 'widget:status' },
        request: { method: 'POST', url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/admin', headers: {} },
        user: { id: 'editor-1', role: 40 },
      },
      env.ctx,
    )) as BlockResponse;
    assert.equal(widgetUi.blocks[0]?.type, 'stats');

    // Non-admin editor cannot rotate token via Block Kit action
    const editorRotate = (await plugin.routes.admin!.handler(
      {
        input: { type: 'block_action', action_id: 'rotate_token', page: '/settings' },
        request: { method: 'POST', url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/admin', headers: {} },
        user: { id: 'editor-1', role: 40 },
      },
      env.ctx,
    )) as BlockResponse;
    assert.equal(editorRotate.toast?.type, 'error');

    // Admin can rotate token via Block Kit action and sees it once in a code block
    const adminRotate = (await plugin.routes.admin!.handler(
      {
        input: { type: 'block_action', action_id: 'rotate_token', page: '/settings' },
        request: { method: 'POST', url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/admin', headers: {} },
        user: { id: 'admin-1', role: 50 },
      },
      env.ctx,
    )) as BlockResponse;
    assert.equal(adminRotate.toast?.type, 'success');
    const codeBlock = adminRotate.blocks.find((b) => b.type === 'code');
    assert.ok(codeBlock && codeBlock.type === 'code' && codeBlock.code.startsWith('agb_'));
  });

  it('does not mark patch merged when published without our change, refuses redirects, and bounds webhook retries', async () => {
    const initialBody: PortableTextBlock[] = [
      {
        _type: 'block',
        _key: 'b1',
        style: 'normal',
        markDefs: [],
        children: [{ _type: 'span', _key: 's1', text: 'Read our coffee grinder guide before brewing.', marks: [] }],
      },
    ];

    const sentRequests: Array<{ url: string; headers: Record<string, string>; body: string; redirect?: RequestRedirect }> = [];
    let fetchMode: 'redirect' | 'fail_twice_then_ok' | 'ok' = 'redirect';
    let attemptCount = 0;

    const env = createMockEmDashContext({
      items: [
        {
          id: 'p1',
          type: 'posts',
          slug: 'pour-over',
          status: 'published',
          version: 1,
          draftRevisionId: null,
          data: { body: initialBody },
        },
      ],
      fetchImpl: async (url, init) => {
        attemptCount++;
        sentRequests.push({
          url,
          headers: (init?.headers ?? {}) as Record<string, string>,
          body: String(init?.body ?? ''),
          redirect: init?.redirect,
        });
        if (fetchMode === 'redirect') {
          return new Response('', { status: 302, headers: { location: 'https://evil.example/' } });
        }
        if (fetchMode === 'fail_twice_then_ok' && attemptCount < 3) {
          return new Response('upstream error', { status: 503 });
        }
        return new Response('{"handled":true}', { status: 200 });
      },
    });

    const plugin = createEmDashBridgePlugin({ webhookRetryDelayMs: 0 });
    const { token } = await rotateBridgeToken(env.ctx);
    await plugin.routes['settings/save']!.handler(
      {
        input: { integration_id: '77', webhook_secret: 'emdash-secret-0123456789abcdef' },
        request: {
          method: 'POST',
          url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/settings/save',
          headers: {},
        },
        user: { id: 'admin', role: 50 },
      },
      env.ctx,
    );
    await plugin.hooks['content:afterPublish']!(
      { collection: 'posts', content: env.itemsMap.get('posts:p1')! },
      env.ctx,
    );

    const rev = await computeFieldRevision(initialBody);
    const staged = parseRawJson<{ proposal_id: string }>(
      await plugin.routes['drafts/link']!.handler(
        {
          input: {
            url: 'https://brew.example/posts/pour-over',
            operation: 'insert',
            expected_revision: rev,
            before_excerpt: 'Read our coffee grinder guide before brewing.',
            anchor_text: 'coffee grinder guide',
            target_url: '/buy/grinders',
            patch_id: '301',
          },
          request: {
            method: 'POST',
            url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/drafts/link',
            headers: { 'x-bridge-token': token },
          },
        },
        env.ctx,
      ),
    );

    // Apply proposal via Block Kit admin action
    const applyUi = (await plugin.routes.admin!.handler(
      {
        input: {
          type: 'block_action',
          action_id: 'apply_proposal',
          value: staged.body.proposal_id,
          page: '/proposals',
        },
        request: {
          method: 'POST',
          url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/admin',
          headers: {},
        },
        user: { id: 'editor-1', role: 40 },
      },
      env.ctx,
    )) as BlockResponse;
    assert.equal(applyUi.toast?.type, 'success');

    // Case A: Editor reverts our change before publishing -> ZERO webhook sent.
    const revertedItem = structuredClone(env.itemsMap.get('posts:p1')!);
    revertedItem.data.body = initialBody;
    await plugin.hooks['content:afterPublish']!({ collection: 'posts', content: revertedItem }, env.ctx);
    assert.equal(sentRequests.length, 0);
    const afterRevert = await env.ctx.storage.proposals!.get(staged.body.proposal_id);
    assert.equal(afterRevert?.status, 'reverted_before_publish');

    // Reset proposal to applied with the patched item intact to test redirect refusal & bounded retry.
    await env.ctx.storage.proposals!.put(staged.body.proposal_id, { ...afterRevert!, status: 'applied' });

    // Case B: 302 redirect MUST be refused immediately (1 attempt, redirect: 'error').
    fetchMode = 'redirect';
    attemptCount = 0;
    await plugin.hooks['content:afterPublish']!(
      { collection: 'posts', content: env.itemsMap.get('posts:p1')! },
      env.ctx,
    );
    assert.equal(attemptCount, 1);
    assert.equal(sentRequests[0]!.redirect, 'error');
    const afterRedirect = await env.ctx.storage.proposals!.get(staged.body.proposal_id);
    assert.equal(afterRedirect?.webhookStatus, 'redirect_refused');

    // Case C: 503 twice then 200 -> retries 3 times cleanly with valid v2 HMAC signature.
    fetchMode = 'fail_twice_then_ok';
    attemptCount = 0;
    sentRequests.length = 0;
    await plugin.hooks['content:afterPublish']!(
      { collection: 'posts', content: env.itemsMap.get('posts:p1')! },
      env.ctx,
    );
    assert.equal(attemptCount, 3);
    const finalReq = sentRequests[2]!;
    assert.equal(finalReq.url, 'https://anchorgenius.com/api/v1/webhooks/emdash/77');
    assert.equal(finalReq.headers['X-Webhook-Version'], '2');
    const expectedSig = await signWebhookV2(
      '77',
      finalReq.headers['X-Webhook-Timestamp']!,
      finalReq.headers['X-Webhook-Delivery']!,
      finalReq.body,
      'emdash-secret-0123456789abcdef',
    );
    assert.equal(finalReq.headers['X-Webhook-Signature'], expectedSig);
    const finalProp = await env.ctx.storage.proposals!.get(staged.body.proposal_id);
    assert.equal(finalProp?.status, 'published');
  });

  it('hardens permissions (H1), fails closed on secret settings & KV resurrection (M3), and validates collection_routes JSON (M4)', async () => {
    const env = createMockEmDashContext();
    const plugin = createEmDashBridgePlugin({ webhookRetryDelayMs: 0 });

    // H1: explicit permissions checked BEFORE numeric role; content:edit_any must NEVER grant admin actions.
    const editorWithHighRole = { id: 'ed-1', role: 50, permissions: ['content:edit_any'] };
    const editorPermsOnly = { id: 'ed-2', permissions: ['content:edit_any'] };
    const adminPerms = { id: 'adm-1', permissions: ['plugins:manage'] };

    for (const caller of [editorWithHighRole, editorPermsOnly]) {
      const saveDenied = (await plugin.routes['settings/save']!.handler(
        {
          input: { integration_id: '55' },
          request: { method: 'POST', url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/settings/save', headers: {} },
          user: caller,
        },
        env.ctx,
      )) as Record<string, unknown>;
      assert.equal(saveDenied.ok, false);
      assert.equal(saveDenied.status, 403);

      const rotateApiDenied = (await plugin.routes['settings/rotate-token']!.handler(
        {
          input: {},
          request: { method: 'POST', url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/settings/rotate-token', headers: {} },
          user: caller,
        },
        env.ctx,
      )) as Record<string, unknown>;
      assert.equal(rotateApiDenied.ok, false);
      assert.equal(rotateApiDenied.status, 403);

      const rotateUiDenied = (await plugin.routes.admin!.handler(
        {
          input: { type: 'block_action', action_id: 'rotate_token', page: '/settings' },
          request: { method: 'POST', url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/admin', headers: {} },
          user: caller,
        },
        env.ctx,
      )) as BlockResponse;
      assert.equal(rotateUiDenied.toast?.type, 'error');
      assert.equal(rotateUiDenied.blocks.find((b) => b.type === 'code'), undefined);
    }

    const adminRotateAllowed = (await plugin.routes['settings/rotate-token']!.handler(
      {
        input: {},
        request: { method: 'POST', url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/settings/rotate-token', headers: {} },
        user: adminPerms,
      },
      env.ctx,
    )) as Record<string, unknown>;
    assert.equal(adminRotateAllowed.ok, true);
    assert.equal(typeof adminRotateAllowed.token, 'string');

    // M4: malformed collection_routes JSON returns 422 invalid_input and does not clobber existing settings.
    const saveValid = (await plugin.routes['settings/save']!.handler(
      {
        input: { integration_id: '42', collection_routes: '{"posts":"/blog/{slug}"}' },
        request: { method: 'POST', url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/settings/save', headers: {} },
        user: adminPerms,
      },
      env.ctx,
    )) as Record<string, unknown>;
    assert.equal(saveValid.ok, true);

    for (const badRoutes of ['{not json', '["array"]', '{"posts":""}', '{"":"/{slug}"}']) {
      const badSave = (await plugin.routes['settings/save']!.handler(
        {
          input: { collection_routes: badRoutes },
          request: { method: 'POST', url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/settings/save', headers: {} },
          user: adminPerms,
        },
        env.ctx,
      )) as Record<string, unknown>;
      assert.equal(badSave.ok, false);
      assert.equal(badSave.status, 422);
      assert.equal(badSave.code, 'invalid_input');
    }
    assert.equal(await env.ctx.settings!.get('collection_routes'), '{"posts":"/blog/{slug}"}');

    // M3: clearing settings in ctx.settings must NOT resurrect stale KV values.
    await env.ctx.kv.set('settings:integration_id', '999');
    await env.ctx.kv.set('settings:webhook_secret', 'stale-plaintext-secret-0123456789');
    await env.ctx.kv.set('settings:collection_routes', { posts: '/stale/{slug}' });
    await env.ctx.settings!.set('integration_id', '');
    await env.ctx.settings!.delete('webhook_secret');
    await env.ctx.settings!.set('collection_routes', '{}');

    const settingsUi = (await plugin.routes.admin!.handler(
      {
        input: { type: 'page_load', page: '/settings' },
        request: { method: 'POST', url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/admin', headers: {} },
        user: adminPerms,
      },
      env.ctx,
    )) as BlockResponse;
    const fieldsBlock = settingsUi.blocks.find((b) => b.type === 'fields');
    assert.ok(fieldsBlock && fieldsBlock.type === 'fields');
    const idField = fieldsBlock.fields.find((f) => f.label === 'Integration ID');
    const secretField = fieldsBlock.fields.find((f) => f.label === 'Webhook Secret');
    assert.equal(idField?.value, 'Not configured');
    assert.equal(secretField?.value, 'Not configured');

    // M3: without ctx.settings, saving webhook_secret fails closed (503) with ZERO KV writes.
    const noSettingsEnv = createMockEmDashContext({ omitSettings: true });
    const kvBefore = noSettingsEnv.getKvWrites();
    const failClosed = (await plugin.routes['settings/save']!.handler(
      {
        input: { integration_id: '77', webhook_secret: 'emdash-secret-0123456789abcdef' },
        request: { method: 'POST', url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/settings/save', headers: {} },
        user: adminPerms,
      },
      noSettingsEnv.ctx,
    )) as Record<string, unknown>;
    assert.equal(failClosed.ok, false);
    assert.equal(failClosed.status, 503);
    assert.equal(failClosed.code, 'encrypted_settings_unavailable');
    assert.equal(noSettingsEnv.getKvWrites(), kvBefore);
  });

  it('verifies post-publish changes accurately for paren Markdown URLs, duplicate links, and link_id-only removes (M5)', async () => {
    const webhooks: string[] = [];
    const mdBody = [
      'Paragraph one already links to [coffee guide](/guides/coffee) and [legacy guide](/old).',
      '',
      'Paragraph two mentions coffee guide in plain prose.',
      '',
      'Paragraph three repeats [legacy guide](/old) inside extra context.',
    ].join('\n');

    const env = createMockEmDashContext({
      items: [
        {
          id: 'md1',
          type: 'posts',
          slug: 'md-dups',
          status: 'published',
          version: 1,
          draftRevisionId: null,
          data: { body: mdBody },
        },
      ],
      fetchImpl: async (url, init) => {
        webhooks.push(String(init?.body ?? url));
        return new Response('{"handled":true}', { status: 200 });
      },
    });
    const plugin = createEmDashBridgePlugin({ webhookRetryDelayMs: 0 });
    const { token } = await rotateBridgeToken(env.ctx);
    await plugin.routes['settings/save']!.handler(
      {
        input: { integration_id: '88', webhook_secret: 'emdash-secret-0123456789abcdef' },
        request: { method: 'POST', url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/settings/save', headers: {} },
        user: { id: 'admin', role: 50 },
      },
      env.ctx,
    );
    await plugin.hooks['content:afterPublish']!({ collection: 'posts', content: env.itemsMap.get('posts:md1')! }, env.ctx);

    // 1. Insert duplicate (href, anchor) into paragraph two; revert before publish must NOT trigger webhook.
    const insStage = parseRawJson<{ proposal_id: string }>(
      await plugin.routes['drafts/link']!.handler(
        {
          input: {
            url: 'https://brew.example/posts/md-dups',
            operation: 'insert',
            before_excerpt: 'Paragraph two mentions coffee guide in plain prose.',
            anchor_text: 'coffee guide',
            target_url: '/guides/coffee',
            patch_id: 'dup-ins-1',
          },
          request: {
            method: 'POST',
            url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/drafts/link',
            headers: { 'x-bridge-token': token },
          },
        },
        env.ctx,
      ),
    );
    assert.equal(insStage.status, 201);
    const insApply = (await plugin.routes['proposals/apply']!.handler(
      {
        input: { proposal_id: insStage.body.proposal_id },
        request: { method: 'POST', url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/proposals/apply', headers: {} },
        user: { id: 'editor', role: 40 },
      },
      env.ctx,
    )) as Record<string, unknown>;
    assert.equal(insApply.ok, true);

    const revertedMd = structuredClone(env.itemsMap.get('posts:md1')!);
    revertedMd.data.body = mdBody;
    await plugin.hooks['content:afterPublish']!({ collection: 'posts', content: revertedMd }, env.ctx);
    assert.equal(webhooks.length, 0);
    assert.equal((await env.ctx.storage.proposals!.get(insStage.body.proposal_id))?.status, 'reverted_before_publish');

    // Publish WITH our duplicate insert present -> delivers webhook!
    const storedAfterRev = await env.ctx.storage.proposals!.get(insStage.body.proposal_id);
    await env.ctx.storage.proposals!.put(insStage.body.proposal_id, { ...storedAfterRev!, status: 'applied' });
    await plugin.hooks['content:afterPublish']!({ collection: 'posts', content: env.itemsMap.get('posts:md1')! }, env.ctx);
    assert.equal(webhooks.length, 1);
    assert.equal((await env.ctx.storage.proposals!.get(insStage.body.proposal_id))?.status, 'published');

    // 2. Remove duplicate link in paragraph three using ONLY link_id (empty existing_href & null existing_anchor).
    const docRes = parseRawJson<{ revision: string; links: Array<{ link_id: string; href: string; context_excerpt: string }> }>(
      await plugin.routes.document!.handler(
        {
          input: { url: 'https://brew.example/posts/md-dups' },
          request: { method: 'GET', url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/document', headers: { 'x-bridge-token': token } },
        },
        env.ctx,
      ),
    );
    const p3Link = docRes.body.links.find((l) => l.context_excerpt.includes('Paragraph three'));
    assert.ok(p3Link);

    const remStage = parseRawJson<{ proposal_id: string }>(
      await plugin.routes['drafts/link']!.handler(
        {
          input: {
            url: 'https://brew.example/posts/md-dups',
            operation: 'remove',
            expected_revision: docRes.body.revision,
            before_excerpt: 'Paragraph three repeats legacy guide inside extra context.',
            link_id: p3Link.link_id,
            patch_id: 'dup-rem-1',
          },
          request: {
            method: 'POST',
            url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/drafts/link',
            headers: { 'x-bridge-token': token },
          },
        },
        env.ctx,
      ),
    );
    assert.equal(remStage.status, 201);
    const remApply = (await plugin.routes['proposals/apply']!.handler(
      {
        input: { proposal_id: remStage.body.proposal_id },
        request: { method: 'POST', url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/proposals/apply', headers: {} },
        user: { id: 'editor', role: 40 },
      },
      env.ctx,
    )) as Record<string, unknown>;
    assert.equal(remApply.ok, true);

    await plugin.hooks['content:afterPublish']!({ collection: 'posts', content: env.itemsMap.get('posts:md1')! }, env.ctx);
    assert.equal(webhooks.length, 2, 'Removing duplicate link in paragraph 3 must verify even while paragraph 1 keeps /old.');
    assert.equal((await env.ctx.storage.proposals!.get(remStage.body.proposal_id))?.status, 'published');

    // 3. Markdown URL containing parentheses (%28 / %29 escaped in Markdown) verifies cleanly on publish.
    const docAfterRem = parseRawJson<{ revision: string }>(
      await plugin.routes.document!.handler(
        {
          input: { url: 'https://brew.example/posts/md-dups' },
          request: { method: 'GET', url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/document', headers: { 'x-bridge-token': token } },
        },
        env.ctx,
      ),
    );
    const parenStage = parseRawJson<{ proposal_id: string }>(
      await plugin.routes['drafts/link']!.handler(
        {
          input: {
            url: 'https://brew.example/posts/md-dups',
            operation: 'insert',
            expected_revision: docAfterRem.body.revision,
            before_excerpt: 'Paragraph three repeats legacy guide inside extra context.',
            anchor_text: 'extra context',
            target_url: '/buy/grinders(2026)',
            patch_id: 'paren-url-1',
          },
          request: {
            method: 'POST',
            url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/drafts/link',
            headers: { 'x-bridge-token': token },
          },
        },
        env.ctx,
      ),
    );
    assert.equal(parenStage.status, 201);
    const parenApply = (await plugin.routes['proposals/apply']!.handler(
      {
        input: { proposal_id: parenStage.body.proposal_id },
        request: { method: 'POST', url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/proposals/apply', headers: {} },
        user: { id: 'editor', role: 40 },
      },
      env.ctx,
    )) as Record<string, unknown>;
    assert.equal(parenApply.ok, true);
    await plugin.hooks['content:afterPublish']!({ collection: 'posts', content: env.itemsMap.get('posts:md1')! }, env.ctx);
    assert.equal(webhooks.length, 3, 'Markdown URL with escaped %28/%29 parentheses must pass post-publish verification.');
    assert.equal((await env.ctx.storage.proposals!.get(parenStage.body.proposal_id))?.status, 'published');
  });

  it('uses deterministic idempotent IDs, allows re-staging after dismiss (M6), blocks non-pending dismiss (M7), and bounds drafts/meta & PT anchor text (M8)', async () => {
    const ptBody: PortableTextBlock[] = [
      {
        _type: 'block',
        _key: 'b1',
        style: 'normal',
        markDefs: [{ _type: 'link', _key: 'l1', href: '/old' }],
        children: [
          { _type: 'span', _key: 's1', text: 'Read our ', marks: [] },
          { _type: 'span', _key: 's2', text: 'coffee guide', marks: ['l1'] },
          { _type: 'span', _key: 's3', text: ' and pour over notes.', marks: [] },
        ],
      },
    ];

    // M8: patchPortableTextUpdate rejects control chars and >300 chars on new_anchor_text.
    const ctrlPt = patchPortableTextUpdate(ptBody, {
      before_excerpt: 'Read our coffee guide and pour over notes.',
      existing_href: '/old',
      new_anchor_text: 'bad\nanchor',
    });
    assert.equal(ctrlPt.ok, false);
    if (!ctrlPt.ok) assert.equal(ctrlPt.code, 'invalid_input');

    const longPt = patchPortableTextUpdate(ptBody, {
      before_excerpt: 'Read our coffee guide and pour over notes.',
      existing_href: '/old',
      new_anchor_text: 'a'.repeat(301),
    });
    assert.equal(longPt.ok, false);
    if (!longPt.ok) assert.equal(longPt.code, 'invalid_input');

    const env = createMockEmDashContext({
      collections: [
        { slug: 'posts', supports: ['revisions'], fields: [{ slug: 'body', type: 'portableText' }] },
        { slug: 'pages', supports: [], fields: [{ slug: 'body', type: 'portableText' }] },
      ],
      items: [
        {
          id: 'p1',
          type: 'posts',
          slug: 'idemp',
          status: 'published',
          version: 1,
          draftRevisionId: null,
          data: { body: structuredClone(ptBody) },
        },
        {
          id: 'pg1',
          type: 'pages',
          slug: 'norev',
          status: 'published',
          version: 1,
          draftRevisionId: null,
          data: { body: structuredClone(ptBody) },
        },
      ],
    });
    const plugin = createEmDashBridgePlugin({ webhookRetryDelayMs: 0 });
    const { token } = await rotateBridgeToken(env.ctx);
    await plugin.hooks['content:afterPublish']!({ collection: 'posts', content: env.itemsMap.get('posts:p1')! }, env.ctx);
    await plugin.hooks['content:afterPublish']!({ collection: 'pages', content: env.itemsMap.get('pages:pg1')! }, env.ctx);

    const rev = await computeFieldRevision(ptBody);

    // M6: concurrent staging of same patch_id yields deterministic ID with single row in storage.
    const linkReq = {
      input: {
        url: 'https://brew.example/posts/idemp',
        operation: 'insert',
        expected_revision: rev,
        before_excerpt: 'Read our coffee guide and pour over notes.',
        anchor_text: 'pour over notes',
        target_url: '/guides/pour-over',
        patch_id: '700',
      },
      request: {
        method: 'POST',
        url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/drafts/link',
        headers: { 'x-bridge-token': token },
      },
    };
    const [r1, r2] = await Promise.all([
      plugin.routes['drafts/link']!.handler(linkReq, env.ctx),
      plugin.routes['drafts/link']!.handler(linkReq, env.ctx),
    ]);
    const p1 = parseRawJson<{ proposal_id: string }>(r1);
    const p2 = parseRawJson<{ proposal_id: string }>(r2);
    assert.equal(p1.body.proposal_id, p2.body.proposal_id);
    const allWithPatch = await env.ctx.storage.proposals!.query({ where: { patchId: '700' }, limit: 10 });
    assert.equal(allWithPatch.items.length, 1);

    // Pending retry returns 200 idempotent_reuse.
    const p3 = parseRawJson<{ proposal_id: string; idempotent_reuse?: boolean }>(
      await plugin.routes['drafts/link']!.handler(linkReq, env.ctx),
    );
    assert.equal(p3.status, 200);
    assert.equal(p3.body.idempotent_reuse, true);

    // Dismissing pending proposal succeeds, and re-staging the same patch_id returns 201 (not 200 reuse).
    const dis1 = (await plugin.routes['proposals/dismiss']!.handler(
      {
        input: { proposal_id: p1.body.proposal_id },
        request: { method: 'POST', url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/proposals/dismiss', headers: {} },
        user: { id: 'editor', role: 40 },
      },
      env.ctx,
    )) as Record<string, unknown>;
    assert.equal(dis1.ok, true);

    const restaged = parseRawJson<{ proposal_id: string; status: string }>(
      await plugin.routes['drafts/link']!.handler(linkReq, env.ctx),
    );
    assert.equal(restaged.status, 201);
    assert.equal(restaged.body.proposal_id, p1.body.proposal_id);
    assert.equal(restaged.body.status, 'pending');

    // M7: applying proposal and then attempting to dismiss must fail with 409 proposal_not_pending.
    const applied = (await plugin.routes['proposals/apply']!.handler(
      {
        input: { proposal_id: restaged.body.proposal_id },
        request: { method: 'POST', url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/proposals/apply', headers: {} },
        user: { id: 'editor', role: 40 },
      },
      env.ctx,
    )) as Record<string, unknown>;
    assert.equal(applied.ok, true);

    const disApplied = (await plugin.routes['proposals/dismiss']!.handler(
      {
        input: { proposal_id: restaged.body.proposal_id },
        request: { method: 'POST', url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/proposals/dismiss', headers: {} },
        user: { id: 'editor', role: 40 },
      },
      env.ctx,
    )) as Record<string, unknown>;
    assert.equal(disApplied.ok, false);
    assert.equal(disApplied.status, 409);
    assert.equal(disApplied.code, 'proposal_not_pending');
    assert.equal((await env.ctx.storage.proposals!.get(restaged.body.proposal_id))?.status, 'applied');

    // M8: drafts/meta bounds, expected_revision conflict, and accurate no-revisions error copy.
    const tooLongTitle = parseRawJson<{ code: string }>(
      await plugin.routes['drafts/meta']!.handler(
        {
          input: { url: 'https://brew.example/posts/idemp', meta_title: 'x'.repeat(301) },
          request: { method: 'POST', url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/drafts/meta', headers: { 'x-bridge-token': token } },
        },
        env.ctx,
      ),
    );
    assert.equal(tooLongTitle.status, 422);
    assert.equal(tooLongTitle.body.code, 'invalid_input');

    const tooLongDesc = parseRawJson<{ code: string }>(
      await plugin.routes['drafts/meta']!.handler(
        {
          input: { url: 'https://brew.example/posts/idemp', meta_description: 'd'.repeat(601) },
          request: { method: 'POST', url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/drafts/meta', headers: { 'x-bridge-token': token } },
        },
        env.ctx,
      ),
    );
    assert.equal(tooLongDesc.status, 422);

    const ctrlDesc = parseRawJson<{ code: string }>(
      await plugin.routes['drafts/meta']!.handler(
        {
          input: { url: 'https://brew.example/posts/idemp', meta_description: 'Line one\nLine two' },
          request: { method: 'POST', url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/drafts/meta', headers: { 'x-bridge-token': token } },
        },
        env.ctx,
      ),
    );
    assert.equal(ctrlDesc.status, 422);

    const noRevMeta = parseRawJson<{ code: string; message: string }>(
      await plugin.routes['drafts/meta']!.handler(
        {
          input: { url: 'https://brew.example/pages/norev', meta_title: 'Clean Title' },
          request: { method: 'POST', url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/drafts/meta', headers: { 'x-bridge-token': token } },
        },
        env.ctx,
      ),
    );
    assert.equal(noRevMeta.status, 422);
    assert.match(noRevMeta.body.message, /SEO metadata edits/);

    const staleMeta = parseRawJson<{ code: string; current_revision: string }>(
      await plugin.routes['drafts/meta']!.handler(
        {
          input: {
            url: 'https://brew.example/posts/idemp',
            meta_title: 'Fresh SEO Title',
            expected_revision: 'sha256:stale_revision',
            patch_id: '700',
          },
          request: { method: 'POST', url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/drafts/meta', headers: { 'x-bridge-token': token } },
        },
        env.ctx,
      ),
    );
    assert.equal(staleMeta.status, 409);
    assert.equal(staleMeta.body.code, 'revision_conflict');
    assert.ok(staleMeta.body.current_revision.startsWith('sha256:'));

    const freshMeta = parseRawJson<{ proposal_id: string; revision: string }>(
      await plugin.routes['drafts/meta']!.handler(
        {
          input: {
            url: 'https://brew.example/posts/idemp',
            meta_title: 'Fresh SEO Title',
            expected_revision: staleMeta.body.current_revision,
            patch_id: '700',
          },
          request: { method: 'POST', url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/drafts/meta', headers: { 'x-bridge-token': token } },
        },
        env.ctx,
      ),
    );
    assert.equal(freshMeta.status, 201);
    assert.notEqual(freshMeta.body.proposal_id, restaged.body.proposal_id, 'Meta proposal must not collide with link proposal sharing patch_id.');
  });
});
