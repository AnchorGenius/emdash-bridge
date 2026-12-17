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
  EmDashCollectionSchema,
  EmDashContentItem,
  PluginContext,
  PluginRawResponse,
  PluginStorageCollection,
  PortableTextBlock,
  StorageRecord,
} from '../src/types.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

class MemoryStorage implements PluginStorageCollection {
  private rows = new Map<string, StorageRecord>();
  private seq = 1;
  public opCount = 0;
  public findCount = 0;

  async get(id: string): Promise<StorageRecord | null> {
    this.opCount++;
    const r = this.rows.get(id);
    return r ? structuredClone(r) : null;
  }

  async find(query?: { where?: Record<string, unknown>; limit?: number; offset?: number }): Promise<StorageRecord[]> {
    this.opCount++;
    this.findCount++;
    const where = query?.where ?? {};
    const out: StorageRecord[] = [];
    for (const row of this.rows.values()) {
      let match = true;
      for (const [k, v] of Object.entries(where)) {
        if (row[k] !== v) {
          match = false;
          break;
        }
      }
      if (match) out.push(structuredClone(row));
    }
    const start = query?.offset ?? 0;
    const limit = query?.limit ?? out.length;
    return out.slice(start, start + limit);
  }

  async insert(data: Record<string, unknown>): Promise<StorageRecord> {
    this.opCount++;
    const id = `rec_${this.seq++}`;
    const row: StorageRecord = { ...structuredClone(data), id };
    this.rows.set(id, row);
    return structuredClone(row);
  }

  async update(id: string, data: Record<string, unknown>): Promise<StorageRecord> {
    this.opCount++;
    const existing = this.rows.get(id);
    if (!existing) throw new Error(`Missing record ${id}`);
    const updated: StorageRecord = { ...existing, ...structuredClone(data), id };
    this.rows.set(id, updated);
    return structuredClone(updated);
  }

  async delete(id: string): Promise<void> {
    this.opCount++;
    this.rows.delete(id);
  }
}

function createMockEmDashContext(opts?: {
  collections?: EmDashCollectionSchema[];
  items?: EmDashContentItem[];
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  onUpdateBumpVersion?: (item: EmDashContentItem) => number | undefined;
}) {
  const kvStore = new Map<string, unknown>();
  let kvWrites = 0;
  let totalSubrequests = 0;
  const itemsMap = new Map<string, EmDashContentItem>();
  for (const it of opts?.items ?? []) {
    itemsMap.set(`${it.collection}:${it.id}`, structuredClone(it));
  }

  const schemas = new Map<string, EmDashCollectionSchema>();
  for (const s of opts?.collections ?? [
    {
      slug: 'posts',
      supports: ['revisions'],
      fields: [{ name: 'body', type: 'portableText' }],
    },
  ]) {
    schemas.set(s.slug, s);
  }

  const proposalsStorage = new MemoryStorage();
  const urlIndexStorage = new MemoryStorage();

  const ctx: PluginContext = {
    pluginSlug: 'anchorgenius-bridge',
    siteUrl: 'https://brew.example',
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
      async delete(key: string): Promise<void> {
        totalSubrequests++;
        kvWrites++;
        kvStore.delete(key);
      },
    },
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
      async list(collection: string, options?: { status?: string; limit?: number; offset?: number }) {
        totalSubrequests++;
        const all = [...itemsMap.values()].filter(
          (i) => i.collection === collection && (!options?.status || i.status === options.status),
        );
        const offset = options?.offset ?? 0;
        const limit = options?.limit ?? all.length;
        return { items: all.slice(offset, offset + limit).map((x) => structuredClone(x)), total: all.length };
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
    getKvWrites: () => kvWrites,
    getTotalSubrequests: () => totalSubrequests + proposalsStorage.opCount + urlIndexStorage.opCount,
    resetCounters: () => {
      totalSubrequests = 0;
      proposalsStorage.opCount = 0;
      proposalsStorage.findCount = 0;
      urlIndexStorage.opCount = 0;
      urlIndexStorage.findCount = 0;
    },
  };
}

describe('Portable Text AST engine (Fable Section C)', () => {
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

    // Updating href preserves `blank: true` on the markDef!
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

    // Refuses rel on Portable Text cleanly with unsupported_operation!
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

    // 1. Update ONLY the second link -> must clone a fresh markDef and keep the first link on shared1!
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

    // 2. Remove first occurrence of shared markDef -> markDef MUST stay for the second occurrence!
    const remFirst = patchPortableTextRemove(blocks, {
      before_excerpt: 'First link is burr grinders and',
      existing_href: '/shared-target',
      existing_anchor: 'burr grinders',
    });
    assert.equal(remFirst.ok, true);
    if (!remFirst.ok) return;
    assert.equal(remFirst.content[0]!.markDefs!.length, 1);

    // 3. Remove the remaining occurrence -> markDef MUST now be pruned cleanly!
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

    // Oversized document (> 2000 blocks) fails cleanly with document_too_large instead of hitting CPU timeout!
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
      // Skip frontmatter-only cases (EmDash richText markdown fields are body-only, not frontmatter files).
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

    // L5: raw anchor preserved without double-escaping, () escaped in href, HTML entities decoded in normalizeVisibleText!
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

describe('EmDash Sandboxed Plugin lifecycle, guards, 5,000-entry O(1) URL index, and v2 webhooks', () => {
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

    // 1. Collection WITHOUT revisions support MUST be refused and leave live row unchanged!
    const noRev = createMockEmDashContext({
      collections: [{ slug: 'notes', supports: [], fields: [{ name: 'body', type: 'portableText' }] }],
      items: [
        {
          id: 'n1',
          collection: 'notes',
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
    await plugin.hooks['content:afterPublish']!(noRev.ctx, { collection: 'notes', id: 'n1' });

    // Failed auth MUST perform ZERO KV writes!
    const kvBeforeBadAuth = noRev.getKvWrites();
    const unauth = (await plugin.routes.health!(noRev.ctx, {
      method: 'GET',
      url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/health',
      headers: { 'x-bridge-token': 'agb_wrong_token_000000000000000000000' },
      query: {},
    })) as PluginRawResponse;
    assert.equal(unauth.status, 401);
    assert.equal(noRev.getKvWrites(), kvBeforeBadAuth);

    // M6: Collection WITHOUT revisions support MUST be refused immediately on drafts/link!
    const stagedNoRev = (await plugin.routes['drafts/link']!(noRev.ctx, {
      method: 'POST',
      url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/drafts/link',
      headers: { 'x-bridge-token': token },
      query: {},
      body: {
        url: 'https://brew.example/notes/pour-over',
        operation: 'insert',
        before_excerpt: 'Read our coffee grinder guide before brewing.',
        anchor_text: 'coffee grinder guide',
        target_url: '/buy/grinders',
        patch_id: '101',
      },
    })) as PluginRawResponse;
    assert.equal(stagedNoRev.status, 422);
    assert.equal((JSON.parse(stagedNoRev.body) as { code: string }).code, 'revisions_not_supported');
    assert.deepEqual(noRev.itemsMap.get('notes:n1')!.data.body, initialBody);

    // If revisions is enabled during staging and later disabled before apply -> proposals/apply ALSO refuses!
    noRev.schemas.set('notes', { slug: 'notes', supports: ['revisions'], fields: [{ name: 'body', type: 'portableText' }] });
    const staged = (await plugin.routes['drafts/link']!(noRev.ctx, {
      method: 'POST',
      url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/drafts/link',
      headers: { 'x-bridge-token': token },
      query: {},
      body: {
        url: 'https://brew.example/notes/pour-over',
        operation: 'insert',
        before_excerpt: 'Read our coffee grinder guide before brewing.',
        anchor_text: 'coffee grinder guide',
        target_url: '/buy/grinders',
        patch_id: '101',
      },
    })) as PluginRawResponse;
    assert.equal(staged.status, 201);
    const stagedJson = JSON.parse(staged.body) as { proposal_id: string };
    assert.deepEqual(noRev.itemsMap.get('notes:n1')!.data.body, initialBody);

    noRev.schemas.set('notes', { slug: 'notes', supports: [], fields: [{ name: 'body', type: 'portableText' }] });
    const applyNoRev = (await plugin.routes['proposals/apply']!(noRev.ctx, {
      method: 'POST',
      url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/proposals/apply',
      headers: {},
      query: {},
      body: { proposal_id: stagedJson.proposal_id },
      user: { id: 'editor-1', permissions: ['content:edit_any'] },
    })) as Record<string, unknown>;
    assert.equal(applyNoRev.ok, false);
    assert.equal(applyNoRev.code, 'revisions_not_enabled');
    assert.deepEqual(noRev.itemsMap.get('notes:n1')!.data.body, initialBody);

    // M6: Missing live.version MUST fail closed with version_unavailable!
    noRev.schemas.set('notes', { slug: 'notes', supports: ['revisions'], fields: [{ name: 'body', type: 'portableText' }] });
    delete noRev.itemsMap.get('notes:n1')!.version;
    const applyNoVer = (await plugin.routes['proposals/apply']!(noRev.ctx, {
      method: 'POST',
      url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/proposals/apply',
      headers: {},
      query: {},
      body: { proposal_id: stagedJson.proposal_id },
      user: { id: 'editor-1', permissions: ['content:edit_any'] },
    })) as Record<string, unknown>;
    assert.equal(applyNoVer.ok, false);
    assert.equal(applyNoVer.code, 'version_unavailable');

    // M6: Missing post-update version MUST also fail closed with version_unavailable!
    const missingAfterVer = createMockEmDashContext({
      items: [
        {
          id: 'p_nv',
          collection: 'posts',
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
    await plugin.hooks['content:afterPublish']!(missingAfterVer.ctx, { collection: 'posts', id: 'p_nv' });
    const stagedNv = JSON.parse(
      (
        (await plugin.routes['drafts/link']!(missingAfterVer.ctx, {
          method: 'POST',
          url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/drafts/link',
          headers: { 'x-bridge-token': tokNv },
          query: {},
          body: {
            url: 'https://brew.example/posts/no-after-ver',
            operation: 'insert',
            before_excerpt: 'Read our coffee grinder guide before brewing.',
            anchor_text: 'coffee grinder guide',
            target_url: '/buy/grinders',
            patch_id: '199',
          },
        })) as PluginRawResponse
      ).body,
    ) as { proposal_id: string };
    const nvApply = (await plugin.routes['proposals/apply']!(missingAfterVer.ctx, {
      method: 'POST',
      url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/proposals/apply',
      headers: {},
      query: {},
      body: { proposal_id: stagedNv.proposal_id },
      user: { id: 'editor-1', permissions: ['content:edit_any'] },
    })) as Record<string, unknown>;
    assert.equal(nvApply.ok, false);
    assert.equal(nvApply.code, 'version_unavailable');

    // 2. Existing editor draft (`draftRevisionId` set) MUST be refused and stay byte-identical!
    const withDraft = createMockEmDashContext({
      items: [
        {
          id: 'p1',
          collection: 'posts',
          slug: 'pour-over',
          status: 'published',
          version: 3,
          draftRevisionId: 'rev_editor_wip_99',
          data: { body: initialBody },
        },
      ],
    });
    const tok2 = (await rotateBridgeToken(withDraft.ctx)).token;
    await plugin.hooks['content:afterPublish']!(withDraft.ctx, { collection: 'posts', id: 'p1' });
    const staged2 = JSON.parse(
      (
        (await plugin.routes['drafts/link']!(withDraft.ctx, {
          method: 'POST',
          url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/drafts/link',
          headers: { 'x-bridge-token': tok2 },
          query: {},
          body: {
            url: 'https://brew.example/posts/pour-over',
            operation: 'insert',
            before_excerpt: 'Read our coffee grinder guide before brewing.',
            anchor_text: 'coffee grinder guide',
            target_url: '/buy/grinders',
            patch_id: '102',
          },
        })) as PluginRawResponse
      ).body,
    ) as { proposal_id: string };

    const applyDraftConflict = (await plugin.routes['proposals/apply']!(withDraft.ctx, {
      method: 'POST',
      url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/proposals/apply',
      headers: {},
      query: {},
      body: { proposal_id: staged2.proposal_id },
      user: { id: 'editor-1', permissions: ['content:edit_any'] },
    })) as Record<string, unknown>;
    assert.equal(applyDraftConflict.ok, false);
    assert.equal(applyDraftConflict.code, 'existing_draft_conflict');
    assert.equal(withDraft.itemsMap.get('posts:p1')!.draftRevisionId, 'rev_editor_wip_99');
    assert.deepEqual(withDraft.itemsMap.get('posts:p1')!.data.body, initialBody);

    // 3. Concurrent editor save between read and write (version jumps by +2 instead of +1) is detected!
    const race = createMockEmDashContext({
      items: [
        {
          id: 'p2',
          collection: 'posts',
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
    await plugin.hooks['content:afterPublish']!(race.ctx, { collection: 'posts', id: 'p2' });
    const staged3 = JSON.parse(
      (
        (await plugin.routes['drafts/link']!(race.ctx, {
          method: 'POST',
          url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/drafts/link',
          headers: { 'x-bridge-token': tok3 },
          query: {},
          body: {
            url: 'https://brew.example/posts/espresso',
            operation: 'insert',
            before_excerpt: 'Read our coffee grinder guide before brewing.',
            anchor_text: 'coffee grinder guide',
            target_url: '/buy/grinders',
            patch_id: '103',
          },
        })) as PluginRawResponse
      ).body,
    ) as { proposal_id: string };

    const raceApply = (await plugin.routes['proposals/apply']!(race.ctx, {
      method: 'POST',
      url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/proposals/apply',
      headers: {},
      query: {},
      body: { proposal_id: staged3.proposal_id },
      user: { id: 'editor-1', permissions: ['content:edit_any'] },
    })) as Record<string, unknown>;
    assert.equal(raceApply.ok, false);
    assert.equal(raceApply.code, 'concurrent_write_detected');
  });

  it('resolves URLs across 5,000 entries, locales, and changed slugs in O(1)', async () => {
    const items: EmDashContentItem[] = Array.from({ length: 5000 }, (_, i) => ({
      id: `id_${i}`,
      collection: 'posts',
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

    // H6: assert each cron tick stays strictly within Cloudflare Workers' 30-subrequest budget!
    env.resetCounters();
    await plugin.hooks.cron!(env.ctx);
    const singleTickSubrequests = env.getTotalSubrequests();
    assert.ok(singleTickSubrequests <= 25, `Single cron tick used ${singleTickSubrequests} subrequests (must be <= 25).`);

    // H6: GET /health MUST NOT scan url_index via find()!
    env.resetCounters();
    const healthRes = (await plugin.routes.health!(env.ctx, {
      method: 'GET',
      url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/health',
      headers: { 'x-bridge-token': token },
      query: {},
    })) as PluginRawResponse;
    assert.equal(healthRes.status, 200);
    assert.equal(env.urlIndexStorage.findCount, 0, '/health must perform ZERO url_index.find() scans.');
    assert.equal((JSON.parse(healthRes.body) as { url_index_entries: number }).url_index_entries, 8);

    // Populate the remaining entries via afterPublish (O(1) per publish) and test lookup on #4999!
    for (let i = 8; i < 5000; i++) {
      const it = items[i]!;
      await env.ctx.storage.url_index!.insert({
        urlPath: `/${it.locale}/posts/${it.slug}`,
        contentKey: `posts:${it.id}`,
        collection: 'posts',
        itemId: it.id,
        slug: it.slug,
        locale: it.locale ?? null,
      });
    }

    const resDe = (await plugin.routes.document!(env.ctx, {
      method: 'GET',
      url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/document?url=https%3A%2F%2Fbrew.example%2Fde%2Fposts%2Farticle-4999',
      headers: { 'x-bridge-token': token },
      query: { url: 'https://brew.example/de/posts/article-4999' },
    })) as PluginRawResponse;
    assert.equal(resDe.status, 200);
    const parsedDe = JSON.parse(resDe.body) as { document_id: string; permalink: string; seo: { provider: string } };
    assert.equal(parsedDe.document_id, 'posts:id_4999');
    assert.equal(parsedDe.permalink, 'https://brew.example/de/posts/article-4999');
    assert.equal(parsedDe.seo.provider, 'emdash');

    // Change slug of article-4999 and republish -> old URL 404s, new URL 200s with permalink!
    const renamed = env.itemsMap.get('posts:id_4999')!;
    renamed.slug = 'renamed-german-guide';
    await plugin.hooks['content:afterPublish']!(env.ctx, { collection: 'posts', id: 'id_4999', item: renamed });

    const oldLookup = (await plugin.routes.resolve!(env.ctx, {
      method: 'GET',
      url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/resolve',
      headers: { 'x-bridge-token': token },
      query: { url: 'https://brew.example/de/posts/article-4999' },
    })) as PluginRawResponse;
    assert.equal(oldLookup.status, 404);

    const newLookup = (await plugin.routes.resolve!(env.ctx, {
      method: 'GET',
      url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/resolve',
      headers: { 'x-bridge-token': token },
      query: { url: 'https://brew.example/de/posts/renamed-german-guide' },
    })) as PluginRawResponse;
    assert.equal(newLookup.status, 200);
    const newLookupBody = JSON.parse(newLookup.body) as { url: string; permalink: string };
    assert.equal(newLookupBody.permalink, 'https://brew.example/de/posts/renamed-german-guide');
    assert.equal(newLookupBody.url, newLookupBody.permalink);

    // L1: admin renderPage contains zero em dashes!
    await env.ctx.storage.proposals!.insert({
      kind: 'meta',
      status: 'pending',
      urlPath: '/de/posts/renamed-german-guide',
      meta_title: 'New Title',
      meta_description: 'New Desc',
    });
    const adminPage = await plugin.admin!.renderPage(env.ctx, '/proposals');
    assert.ok(!JSON.stringify(adminPage).includes('\u2014'), 'Admin renderPage must not contain em dashes.');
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
          collection: 'posts',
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
    await plugin.routes['settings/save']!(env.ctx, {
      method: 'POST',
      url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/settings/save',
      headers: {},
      query: {},
      body: { integration_id: '77', webhook_secret: 'emdash-secret-0123456789abcdef' },
      user: { id: 'admin', permissions: ['content:edit_any'] },
    });
    await plugin.hooks['content:afterPublish']!(env.ctx, { collection: 'posts', id: 'p1' });

    const rev = await computeFieldRevision(initialBody);
    const staged = JSON.parse(
      (
        (await plugin.routes['drafts/link']!(env.ctx, {
          method: 'POST',
          url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/drafts/link',
          headers: { 'x-bridge-token': token },
          query: {},
          body: {
            url: 'https://brew.example/posts/pour-over',
            operation: 'insert',
            expected_revision: rev,
            before_excerpt: 'Read our coffee grinder guide before brewing.',
            anchor_text: 'coffee grinder guide',
            target_url: '/buy/grinders',
            patch_id: '301',
          },
        })) as PluginRawResponse
      ).body,
    ) as { proposal_id: string };

    // Apply proposal -> status becomes "applied".
    const applied = (await plugin.routes['proposals/apply']!(env.ctx, {
      method: 'POST',
      url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/proposals/apply',
      headers: {},
      query: {},
      body: { proposal_id: staged.proposal_id },
      user: { id: 'editor-1', permissions: ['content:edit_any'] },
    })) as Record<string, unknown>;
    assert.equal(applied.ok, true);

    // Case A: Editor reverts our change before publishing -> ZERO webhook sent!
    const revertedItem = structuredClone(env.itemsMap.get('posts:p1')!);
    revertedItem.data.body = initialBody;
    await plugin.hooks['content:afterPublish']!(env.ctx, { collection: 'posts', id: 'p1', item: revertedItem });
    assert.equal(sentRequests.length, 0);
    const afterRevert = await env.ctx.storage.proposals!.get(staged.proposal_id);
    assert.equal(afterRevert?.status, 'reverted_before_publish');

    // Reset proposal to applied with the patched item intact to test redirect refusal & bounded retry!
    await env.ctx.storage.proposals!.update(staged.proposal_id, { status: 'applied' });

    // Case B: 302 redirect MUST be refused immediately (1 attempt, redirect: 'error')!
    fetchMode = 'redirect';
    attemptCount = 0;
    await plugin.hooks['content:afterPublish']!(env.ctx, { collection: 'posts', id: 'p1' });
    assert.equal(attemptCount, 1);
    assert.equal(sentRequests[0]!.redirect, 'error');
    const afterRedirect = await env.ctx.storage.proposals!.get(staged.proposal_id);
    assert.equal(afterRedirect?.webhookStatus, 'redirect_refused');

    // Case C: 503 twice then 200 -> retries 3 times cleanly with valid v2 HMAC signature!
    fetchMode = 'fail_twice_then_ok';
    attemptCount = 0;
    sentRequests.length = 0;
    await plugin.hooks['content:afterPublish']!(env.ctx, { collection: 'posts', id: 'p1' });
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
    const finalProp = await env.ctx.storage.proposals!.get(staged.proposal_id);
    assert.equal(finalProp?.status, 'published');
  });
});
