import assert from 'node:assert/strict';
import { rotateBridgeToken, signWebhookV2 } from '../src/auth.ts';
import { createEmDashBridgePlugin } from '../src/plugin.ts';
import type {
  EmDashContentItem,
  PluginContext,
  PluginRawResponse,
  PluginStorageCollection,
  PortableTextBlock,
  StorageRecord,
} from '../src/types.ts';

class LocalMemoryStorage implements PluginStorageCollection {
  private rows = new Map<string, StorageRecord>();
  private seq = 1;
  async get(id: string) {
    return this.rows.has(id) ? structuredClone(this.rows.get(id)!) : null;
  }
  async find(query?: { where?: Record<string, unknown>; limit?: number }) {
    const out: StorageRecord[] = [];
    for (const r of this.rows.values()) {
      if (Object.entries(query?.where ?? {}).every(([k, v]) => r[k] === v)) {
        out.push(structuredClone(r));
      }
    }
    return query?.limit !== undefined ? out.slice(0, query.limit) : out;
  }
  async insert(data: Record<string, unknown>) {
    const id = `prop_${this.seq++}`;
    const row = { ...structuredClone(data), id };
    this.rows.set(id, row);
    return structuredClone(row);
  }
  async update(id: string, data: Record<string, unknown>) {
    const next = { ...this.rows.get(id)!, ...structuredClone(data), id };
    this.rows.set(id, next);
    return structuredClone(next);
  }
  async delete(id: string) {
    this.rows.delete(id);
  }
}

const sampleBody: PortableTextBlock[] = [
  {
    _type: 'block',
    _key: 'p1',
    style: 'normal',
    markDefs: [{ _type: 'link', _key: 'lnk0', href: '/guides/old-filters', blank: true }],
    children: [
      { _type: 'span', _key: 's1', text: 'Start with fresh beans and read our coffee grinder guide. Also see our ', marks: [] },
      { _type: 'span', _key: 's2', text: 'paper filters guide', marks: ['lnk0'] },
      { _type: 'span', _key: 's3', text: ' for rinse tips.', marks: [] },
    ],
  },
];

const items = new Map<string, EmDashContentItem>([
  [
    'posts:101',
    {
      id: '101',
      collection: 'posts',
      slug: 'pour-over-basics',
      status: 'published',
      version: 1,
      draftRevisionId: null,
      data: { body: structuredClone(sampleBody) },
      seo: { title: 'Pour Over Basics', description: 'Learn pour over brewing.' },
    },
  ],
]);

const kv = new Map<string, unknown>();
const webhooks: Array<{ url: string; headers: Record<string, string>; body: string }> = [];

const ctx: PluginContext = {
  pluginSlug: 'anchorgenius-bridge',
  siteUrl: 'https://brew.example',
  kv: {
    async get<T>(k: string) {
      return (kv.has(k) ? structuredClone(kv.get(k)) : null) as T | null;
    },
    async set(k: string, v: unknown) {
      kv.set(k, structuredClone(v));
    },
    async delete(k: string) {
      kv.delete(k);
    },
  },
  storage: { proposals: new LocalMemoryStorage(), url_index: new LocalMemoryStorage() },
  content: {
    async get(c, id) {
      const found = items.get(`${c}:${id}`);
      return found ? structuredClone(found) : null;
    },
    async list(c) {
      const list = [...items.values()].filter((x) => x.collection === c);
      return { items: structuredClone(list), total: list.length };
    },
    async update(c, id, data) {
      const prev = items.get(`${c}:${id}`)!;
      const next = { ...prev, version: (prev.version ?? 1) + 1, data: { ...prev.data, ...structuredClone(data) } };
      items.set(`${c}:${id}`, next);
      return structuredClone(next);
    },
  },
  schema: {
    async listCollections() {
      return [{ slug: 'posts', supports: ['revisions'], fields: [{ name: 'body', type: 'portableText' }] }];
    },
    async getCollection(slug) {
      return slug === 'posts' ? { slug: 'posts', supports: ['revisions'], fields: [{ name: 'body', type: 'portableText' }] } : null;
    },
  },
  http: {
    async fetch(url, init) {
      webhooks.push({ url, headers: (init?.headers ?? {}) as Record<string, string>, body: String(init?.body ?? '') });
      return new Response('{"handled":true}', { status: 200 });
    },
  },
  log: { info: () => {}, warn: () => {}, error: () => {} },
};

const plugin = createEmDashBridgePlugin({ webhookRetryDelayMs: 0 });
const { token } = await rotateBridgeToken(ctx);
const secret = 'emdash-example-webhook-secret-9999';

await plugin.routes['settings/save']!(ctx, {
  method: 'POST',
  url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/settings/save',
  headers: {},
  query: {},
  body: { integration_id: '15', webhook_secret: secret },
  user: { id: 'admin', permissions: ['content:edit_any'] },
});

await plugin.hooks['content:afterPublish']!(ctx, { collection: 'posts', id: '101' });

const docRes = (await plugin.routes.document!(ctx, {
  method: 'GET',
  url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/document',
  headers: { 'x-bridge-token': token },
  query: { url: 'https://brew.example/posts/pour-over-basics' },
})) as PluginRawResponse;
assert.equal(docRes.status, 200);
const doc = JSON.parse(docRes.body) as { revision: string; links: Array<{ link_id: string }> };

const stageRes = (await plugin.routes['drafts/link']!(ctx, {
  method: 'POST',
  url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/drafts/link',
  headers: { 'x-bridge-token': token },
  query: {},
  body: {
    url: 'https://brew.example/posts/pour-over-basics',
    operation: 'update',
    expected_revision: doc.revision,
    before_excerpt: 'Also see our paper filters guide for rinse tips.',
    link_id: doc.links[0]!.link_id,
    target_url: '/buy/paper-filters',
    new_anchor_text: 'bleached paper filters',
    patch_id: '888',
  },
})) as PluginRawResponse;
assert.equal(stageRes.status, 201);
const staged = JSON.parse(stageRes.body) as { proposal_id: string };

const applied = (await plugin.routes['proposals/apply']!(ctx, {
  method: 'POST',
  url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/proposals/apply',
  headers: {},
  query: {},
  body: { proposal_id: staged.proposal_id },
  user: { id: 'editor', permissions: ['content:edit_any'] },
})) as { ok: boolean };
assert.equal(applied.ok, true);

await plugin.hooks['content:afterPublish']!(ctx, { collection: 'posts', id: '101' });
assert.equal(webhooks.length, 1);
const wh = webhooks[0]!;
assert.equal(wh.url, 'https://anchorgenius.com/api/v1/webhooks/emdash/15');
const expectedSig = await signWebhookV2('15', wh.headers['X-Webhook-Timestamp']!, wh.headers['X-Webhook-Delivery']!, wh.body, secret);
assert.equal(wh.headers['X-Webhook-Signature'], expectedSig);

process.stdout.write('[PASS] Cloudflare EmDash example walkthrough completed cleanly.\n');
