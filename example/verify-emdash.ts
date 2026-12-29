import assert from 'node:assert/strict';
import { rotateBridgeToken, signWebhookV2 } from '../src/auth.ts';
import { createEmDashBridgePlugin } from '../src/plugin.ts';
import type {
  EmDashContentItem,
  PluginContext,
  PluginResponse,
  PluginStorageCollection,
  PortableTextBlock,
  StorageData,
} from '../src/types.ts';

class LocalMemoryStorage implements PluginStorageCollection {
  private rows = new Map<string, StorageData>();
  async get(id: string) {
    return this.rows.has(id) ? structuredClone(this.rows.get(id)!) : null;
  }
  async put(id: string, data: StorageData) {
    this.rows.set(id, structuredClone(data));
  }
  async delete(id: string) {
    return this.rows.delete(id);
  }
  async query(options?: { where?: Record<string, unknown>; limit?: number }) {
    const out: Array<{ id: string; data: StorageData }> = [];
    for (const [id, data] of this.rows.entries()) {
      if (Object.entries(options?.where ?? {}).every(([k, v]) => data[k] === v)) {
        out.push({ id, data: structuredClone(data) });
      }
    }
    const items = options?.limit !== undefined ? out.slice(0, options.limit) : out;
    return { items, hasMore: items.length < out.length };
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
      type: 'posts',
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
const settings = new Map<string, unknown>();
const webhooks: Array<{ url: string; headers: Record<string, string>; body: string }> = [];

const ctx: PluginContext = {
  plugin: { id: 'anchorgenius-bridge', version: '1.1.1' },
  site: { name: 'Brew Blog', url: 'https://brew.example', locale: 'en' },
  kv: {
    async get<T>(k: string) {
      return (kv.has(k) ? structuredClone(kv.get(k)) : null) as T | null;
    },
    async set(k: string, v: unknown) {
      kv.set(k, structuredClone(v));
    },
    async delete(k: string) {
      return kv.delete(k);
    },
  },
  settings: {
    async get<T>(k: string) {
      return (settings.has(k) ? structuredClone(settings.get(k)) : null) as T | null;
    },
    async set(k: string, v: unknown) {
      settings.set(k, structuredClone(v));
    },
    async delete(k: string) {
      return settings.delete(k);
    },
  },
  storage: { proposals: new LocalMemoryStorage(), url_index: new LocalMemoryStorage() },
  content: {
    async get(c, id) {
      const found = items.get(`${c}:${id}`);
      return found ? structuredClone(found) : null;
    },
    async list(c) {
      const list = [...items.values()].filter((x) => x.type === c);
      return { items: structuredClone(list), hasMore: false };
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
      return [{ slug: 'posts', supports: ['revisions'], fields: [{ slug: 'body', type: 'portableText' }] }];
    },
    async getCollection(slug) {
      return slug === 'posts' ? { slug: 'posts', supports: ['revisions'], fields: [{ slug: 'body', type: 'portableText' }] } : null;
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

await plugin.routes['settings/save']!.handler(
  {
    input: { integration_id: '15', webhook_secret: secret },
    request: {
      method: 'POST',
      url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/settings/save',
      headers: {},
    },
    user: { id: 'admin', role: 50 },
  },
  ctx,
);

await plugin.hooks['content:afterPublish']!({ collection: 'posts', content: items.get('posts:101')! }, ctx);

const docRes = (await plugin.routes.document!.handler(
  {
    input: { url: 'https://brew.example/posts/pour-over-basics' },
    request: {
      method: 'GET',
      url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/document',
      headers: { 'x-bridge-token': token },
    },
  },
  ctx,
)) as PluginResponse;
assert.equal(docRes.__emdashPluginResponse, true);
assert.equal(docRes.status, 200);
const doc = JSON.parse(docRes.body?.kind === 'text' ? docRes.body.value : '{}') as {
  revision: string;
  links: Array<{ link_id: string }>;
};

const stageRes = (await plugin.routes['drafts/link']!.handler(
  {
    input: {
      url: 'https://brew.example/posts/pour-over-basics',
      operation: 'update',
      expected_revision: doc.revision,
      before_excerpt: 'Also see our paper filters guide for rinse tips.',
      link_id: doc.links[0]!.link_id,
      target_url: '/buy/paper-filters',
      new_anchor_text: 'bleached paper filters',
      patch_id: '888',
    },
    request: {
      method: 'POST',
      url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/drafts/link',
      headers: { 'x-bridge-token': token },
    },
  },
  ctx,
)) as PluginResponse;
assert.equal(stageRes.status, 201);
const staged = JSON.parse(stageRes.body?.kind === 'text' ? stageRes.body.value : '{}') as { proposal_id: string };

const applied = (await plugin.routes['proposals/apply']!.handler(
  {
    input: { proposal_id: staged.proposal_id },
    request: {
      method: 'POST',
      url: 'https://brew.example/_emdash/api/plugins/anchorgenius-bridge/proposals/apply',
      headers: {},
    },
    user: { id: 'editor', role: 40 },
  },
  ctx,
)) as { ok: boolean };
assert.equal(applied.ok, true);

await plugin.hooks['content:afterPublish']!({ collection: 'posts', content: items.get('posts:101')! }, ctx);
assert.equal(webhooks.length, 1);
const wh = webhooks[0]!;
assert.equal(wh.url, 'https://anchorgenius.com/api/v1/webhooks/emdash/15');
const expectedSig = await signWebhookV2('15', wh.headers['X-Webhook-Timestamp']!, wh.headers['X-Webhook-Delivery']!, wh.body, secret);
assert.equal(wh.headers['X-Webhook-Signature'], expectedSig);

process.stdout.write('[PASS] Cloudflare EmDash example walkthrough completed cleanly.\n');
