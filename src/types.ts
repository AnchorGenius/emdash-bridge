/**
 * Structural TypeScript interfaces matching Cloudflare EmDash 1.x's sandboxed plugin runtime
 * (`emdash/plugin`, `@emdash-cms/plugin-types`, and `@emdash-cms/blocks`), declared standalone
 * so the package compiles and tests cleanly with zero external runtime dependencies.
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
  type: string;
  slug: string | null;
  status: string;
  locale?: string | null;
  version?: number;
  draftRevisionId?: string | null;
  liveRevisionId?: string | null;
  data: Record<string, unknown>;
  seo?: {
    title?: string | null;
    description?: string | null;
    image?: string | null;
    canonical?: string | null;
    noIndex?: boolean;
  } | null;
  createdAt?: string;
  updatedAt?: string;
  publishedAt?: string | null;
}

export interface EmDashCollectionSchema {
  slug: string;
  label?: string;
  supports?: string[];
  hasSeo?: boolean;
  urlPattern?: string | null;
  fields: Array<{
    slug?: string;
    name?: string;
    type: string;
    translatable?: boolean;
    localized?: boolean;
  }>;
}

export type StorageData = Record<string, unknown>;

export interface StorageQueryResult<T = StorageData> {
  items: Array<{ id: string; data: T }>;
  cursor?: string;
  hasMore: boolean;
}

export interface PluginStorageCollection<T = StorageData> {
  get(id: string): Promise<T | null>;
  put(id: string, data: T): Promise<void>;
  delete(id: string): Promise<boolean>;
  exists?(id: string): Promise<boolean>;
  query(options?: {
    where?: Record<string, unknown>;
    orderBy?: Record<string, 'asc' | 'desc'>;
    limit?: number;
    cursor?: string;
  }): Promise<StorageQueryResult<T>>;
  count?(where?: Record<string, unknown>): Promise<number>;
}

export interface PluginSettingsAccess {
  get<T = unknown>(key: string): Promise<T | null>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean | void>;
}

export interface PluginContext {
  plugin: {
    id: string;
    version: string;
  };
  site: {
    name?: string;
    url: string;
    locale?: string;
    trailingSlash?: 'always' | 'never' | 'ignore';
  };
  kv: {
    get<T = unknown>(key: string): Promise<T | null>;
    set(key: string, value: unknown): Promise<void>;
    delete(key: string): Promise<boolean | void>;
  };
  settings?: PluginSettingsAccess;
  storage: Record<string, PluginStorageCollection>;
  content?: {
    get(collection: string, id: string): Promise<EmDashContentItem | null>;
    list(
      collection: string,
      options?: {
        limit?: number;
        cursor?: string;
        orderBy?: Record<string, 'asc' | 'desc'>;
        where?: { status?: string; locale?: string };
      },
    ): Promise<{ items: EmDashContentItem[]; cursor?: string; hasMore: boolean }>;
    update?(collection: string, id: string, data: Record<string, unknown>): Promise<EmDashContentItem>;
    getPublicUrl?(collection: string, id: string): Promise<string | null>;
  };
  schema?: {
    listCollections(): Promise<EmDashCollectionSchema[]>;
    getCollection(slug: string): Promise<EmDashCollectionSchema | null>;
  };
  http?: {
    fetch(url: string, init?: RequestInit): Promise<Response>;
  };
  cron?: {
    schedule(name: string, opts: { schedule: string; data?: Record<string, unknown> }): Promise<void>;
    cancel(name: string): Promise<void>;
  };
  log: {
    debug?(message: string, data?: unknown): void;
    info(message: string, data?: unknown): void;
    warn(message: string, data?: unknown): void;
    error(message: string, data?: unknown): void;
  };
}

export interface SandboxedRequest {
  url: string;
  method: string;
  headers: Record<string, string | undefined>;
}

export interface RouteCallerUser {
  id: string;
  email?: string;
  name?: string | null;
  role?: number;
  createdAt?: string;
  permissions?: string[];
}

export interface PluginUiContext {
  surface: 'admin-page' | 'dashboard-widget' | 'content-editor-panel' | 'content-editor-action';
  locale: string;
  direction: 'ltr' | 'rtl';
  contentLocale?: string;
}

export interface SandboxedRouteContext<TInput = unknown> {
  input: TInput;
  request: SandboxedRequest;
  requestMeta?: unknown;
  ui?: PluginUiContext;
  user?: RouteCallerUser;
}

export type PluginResponseBody =
  | { kind: 'text'; value: string }
  | { kind: 'bytes'; value: Uint8Array };

/** Wire shape accepted by EmDash 1.x raw plugin routes (`pluginResponse()`). */
export interface PluginResponse {
  readonly __emdashPluginResponse: true;
  readonly status: number;
  readonly headers: Array<[string, string]>;
  readonly body: PluginResponseBody | null;
}

export type PluginRouteMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export type PluginRouteBodyMode = 'none' | 'json' | 'text' | 'bytes' | 'form-data';
export type PluginRouteResponseMode = 'json' | 'raw';

export interface PluginRouteRequest {
  body: PluginRouteBodyMode;
  maxBytes?: number;
  headers?: string[];
}

export type RouteHandler<TInput = unknown> = (
  routeCtx: SandboxedRouteContext<TInput>,
  ctx: PluginContext,
) => Promise<unknown>;

export interface PluginRouteConfig<TInput = unknown> {
  methods?: PluginRouteMethod[];
  public?: boolean;
  permission?: string;
  cacheControl?: string;
  request?: PluginRouteRequest;
  response?: PluginRouteResponseMode;
  handler: RouteHandler<TInput>;
}

export interface ContentStateChangeEvent {
  collection: string;
  content: EmDashContentItem;
}

export interface ContentDeleteEvent {
  collection: string;
  id: string;
  permanent?: boolean;
}

export interface CronHookEvent {
  name?: string;
  data?: Record<string, unknown>;
  scheduledAt?: string;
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

// Block Kit types matching `@emdash-cms/blocks@1.8.0`.
export type LinkTarget =
  | { kind: 'content'; collection: string; id: string; locale?: string }
  | { kind: 'plugin-page'; path: string }
  | { kind: 'plugin-settings' }
  | { kind: 'external'; url: string };

export interface ConfirmDialog {
  title: string;
  text: string;
  confirm: string;
  deny: string;
  style?: 'danger';
}

export interface ButtonElement {
  type: 'button';
  action_id: string;
  label: string;
  style?: 'primary' | 'danger' | 'secondary';
  value?: unknown;
  confirm?: ConfirmDialog;
}

export interface LinkElement {
  type: 'link';
  label: string;
  target: LinkTarget;
  appearance?: 'inline' | 'primary' | 'secondary';
}

export type ActionElement = ButtonElement | LinkElement;

export type Block =
  | { type: 'header'; text: string; block_id?: string }
  | { type: 'section'; text: string; accessory?: ActionElement; block_id?: string }
  | { type: 'divider'; block_id?: string }
  | { type: 'fields'; fields: Array<{ label: string; value: string }>; block_id?: string }
  | { type: 'actions'; elements: ActionElement[]; block_id?: string }
  | {
      type: 'stats';
      items: Array<{ label: string; value: string | number; description?: string; trend?: 'up' | 'down' | 'neutral' }>;
      block_id?: string;
    }
  | {
      type: 'banner';
      title?: string;
      description?: string;
      variant?: 'default' | 'alert' | 'error';
      block_id?: string;
    }
  | { type: 'code'; code: string; language?: 'ts' | 'tsx' | 'jsonc' | 'bash' | 'css'; block_id?: string }
  | {
      type: 'empty';
      title: string;
      description?: string;
      size?: 'sm' | 'base' | 'lg';
      actions?: ActionElement[];
      block_id?: string;
    }
  | { type: 'context'; text: string; block_id?: string };

export interface BlockResponse {
  blocks: Block[];
  toast?: {
    message: string;
    type: 'success' | 'error' | 'info';
  };
  refresh?: true;
  navigate?: LinkTarget;
}

export interface SandboxedPlugin {
  routes: Record<string, PluginRouteConfig>;
  hooks: {
    'plugin:activate'?: (event: Record<string, unknown>, ctx: PluginContext) => Promise<void>;
    'plugin:deactivate'?: (event: Record<string, unknown>, ctx: PluginContext) => Promise<void>;
    'content:afterPublish'?: (event: ContentStateChangeEvent, ctx: PluginContext) => Promise<void>;
    'content:afterUnpublish'?: (event: ContentStateChangeEvent, ctx: PluginContext) => Promise<void>;
    'content:afterDelete'?: (event: ContentDeleteEvent, ctx: PluginContext) => Promise<void>;
    cron?: (event: CronHookEvent, ctx: PluginContext) => Promise<void>;
  };
}
