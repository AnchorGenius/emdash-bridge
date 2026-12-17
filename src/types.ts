/**
 * Structural TypeScript interfaces matching Cloudflare EmDash's sandboxed plugin runtime
 * (`emdash/plugin` and `@emdash-cms/plugin-types`), declared standalone so the package
 * compiles and tests cleanly with zero external runtime dependencies.
 */

export interface PortableTextSpan {
  _type: 'span';
  _key: string;
  text: string;
  marks?: string[];
}

export interface PortableTextLinkMarkDef {
  _type: 'link';
  _key: string;
  href: string;
  blank?: boolean;
  [key: string]: unknown;
}

export interface PortableTextMarkDef {
  _type: string;
  _key: string;
  [key: string]: unknown;
}

export interface PortableTextBlock {
  _type: string;
  _key?: string;
  style?: string;
  listItem?: string;
  level?: number;
  markDefs?: PortableTextMarkDef[];
  children?: Array<PortableTextSpan | Record<string, unknown>>;
  [key: string]: unknown;
}

export interface EmDashContentItem {
  id: string;
  collection: string;
  slug: string;
  status: string;
  locale?: string | null;
  version?: number;
  draftRevisionId?: string | null;
  publishedRevisionId?: string | null;
  data: Record<string, unknown>;
  seo?: {
    title?: string | null;
    description?: string | null;
  } | null;
  updatedAt?: string;
}

export interface EmDashCollectionSchema {
  slug: string;
  label?: string;
  supports?: string[];
  fields: Array<{
    name: string;
    type: string;
    localized?: boolean;
  }>;
}

export interface StorageRecord {
  id: string;
  [key: string]: unknown;
}

export interface PluginStorageCollection {
  get(id: string): Promise<StorageRecord | null>;
  find(query?: { where?: Record<string, unknown>; limit?: number; offset?: number }): Promise<StorageRecord[]>;
  insert(data: Record<string, unknown>): Promise<StorageRecord>;
  update(id: string, data: Record<string, unknown>): Promise<StorageRecord>;
  delete(id: string): Promise<void>;
}

export interface PluginContext {
  pluginSlug?: string;
  siteUrl?: string;
  kv: {
    get<T = unknown>(key: string): Promise<T | null>;
    set(key: string, value: unknown): Promise<void>;
    delete(key: string): Promise<void>;
  };
  storage: Record<string, PluginStorageCollection>;
  content: {
    get(collection: string, id: string): Promise<EmDashContentItem | null>;
    list(
      collection: string,
      options?: { status?: string; limit?: number; offset?: number; locale?: string },
    ): Promise<{ items: EmDashContentItem[]; total?: number }>;
    update(collection: string, id: string, data: Record<string, unknown>): Promise<EmDashContentItem>;
  };
  schema: {
    listCollections(): Promise<EmDashCollectionSchema[]>;
    getCollection(slug: string): Promise<EmDashCollectionSchema | null>;
  };
  http?: {
    fetch(url: string, init?: RequestInit): Promise<Response>;
  };
  log: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
    error(message: string, meta?: Record<string, unknown>): void;
  };
}

export interface PluginRouteRequestInput {
  method: string;
  url: string;
  headers: Record<string, string | undefined>;
  query: Record<string, string | string[] | undefined>;
  body?: unknown;
  user?: { id: string; permissions?: string[] } | null;
}

export interface PluginRawResponse {
  status: number;
  headers?: Record<string, string>;
  body: string;
}

export interface ExtractedBlock {
  block_index: number;
  block_id: string;
  block_type: string;
  field: string;
  eligible: boolean;
  text: string;
  ineligible_reason: string | null;
}

export interface ExtractedLink {
  link_id: string;
  block_index: number;
  block_id: string;
  field: string;
  href: string;
  anchor_text: string;
  rel: string | null;
  context_excerpt: string;
  occurrence: number;
  editable: boolean;
  supports_rel: boolean;
}

export interface PatchEngineResult<TContent> {
  ok: true;
  content: TContent;
  before_excerpt: string;
  after_excerpt: string;
  block_index: number;
}

export interface PatchEngineError {
  ok: false;
  code: string;
  message: string;
}

export type PatchEngineOutcome<TContent> = PatchEngineResult<TContent> | PatchEngineError;

export interface SandboxedPlugin {
  routes: Record<
    string,
    (ctx: PluginContext, req: PluginRouteRequestInput) => Promise<PluginRawResponse | Record<string, unknown>>
  >;
  hooks: {
    'content:afterPublish'?: (ctx: PluginContext, event: { collection: string; id: string; item?: EmDashContentItem }) => Promise<void>;
    'content:afterUnpublish'?: (ctx: PluginContext, event: { collection: string; id: string }) => Promise<void>;
    'content:afterDelete'?: (ctx: PluginContext, event: { collection: string; id: string }) => Promise<void>;
    cron?: (ctx: PluginContext) => Promise<void>;
  };
  admin?: {
    renderPage(ctx: PluginContext, path: string): Promise<Record<string, unknown>>;
    renderWidget(ctx: PluginContext, id: string): Promise<Record<string, unknown>>;
  };
}
