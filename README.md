# @anchorgenius/emdash-bridge

Sandboxed Cloudflare EmDash 1.x plugin implementing AnchorGenius Bridge Protocol v2.0 for Cloudflare's open-source Astro-based CMS (`emdash-cms/emdash`).

## Security and Architecture Highlights

- **Real EmDash 1.x sandbox compatibility**: EmDash blocks `Authorization` and `Cookie` headers on sandboxed plugin routes (`FORBIDDEN_REQUEST_HEADERS`). Public bridge endpoints declare `request.headers: ["x-bridge-token"]`, authenticate over HTTPS using Web Crypto `crypto.subtle` constant-time HMAC-SHA256 verification with zero KV writes on failed auth attempts, and return standard `pluginResponse()` raw JSON responses.
- **Proposal-only public routes**: Public bridge endpoints never call `ctx.content.update()`. They validate matching in memory and queue idempotent proposals in `ctx.storage.proposals`.
- **Block Kit Admin UI and Editor-controlled Apply**: Logged-in editors with `content:edit_any` review proposals under **Admin -> SEO Proposals**, generate or rotate bridge tokens under **Admin -> AnchorGenius Bridge** (admin only), and configure encrypted webhook secrets in EmDash Plugin Settings (`admin.settingsSchema`). Applying a body link proposal checks that the collection enables `revisions`, refuses if an editor draft (`draftRevisionId`) already exists, re-matches live Portable Text or Markdown, and verifies `version === beforeVersion + 1` to detect concurrent edits.
- **Native Portable Text AST support**: Counts adjacent formatted spans (`strong`/`em`) sharing one link `markDef` as a single link, clones shared `markDef` keys on update, preserves `blank`, removes unused `markDef` entries on unlink, and refuses unsupported `rel` attributes cleanly.
- **Manual SEO metadata apply**: SEO proposals report `meta_apply: "manual"` and display copy-ready title and description fields in EmDash Admin so editors review them before updating the native EmDash SEO panel.
- **O(1) URL indexing**: Maintains `ctx.storage.url_index` via `content:afterPublish`, `content:afterUnpublish`, `content:afterDelete`, `ctx.content.getPublicUrl()`, and bounded cursor-paginated `cron` backfill registered on `plugin:activate`.
- **Pinned v2 publish webhook**: `allowedHosts` is pinned strictly to `["anchorgenius.com"]`. On publish, `content:afterPublish` verifies the applied edit is still present in the published version before sending a redirect-refusing v2 HMAC-SHA256 webhook to `https://anchorgenius.com/api/v1/webhooks/emdash/{integration_id}`.

See [`example/README.md`](./example/README.md) for a complete Cloudflare Workers + D1 + R2 + Astro + EmDash setup and runnable verification script.

## Install

Install directly from the [EmDash Plugin Registry](https://plugins.emdashcms.com), or install the npm package:

```bash
npm install @anchorgenius/emdash-bridge
```

## Permissions Rationale

`emdash-plugin.jsonc` requests only the minimum capabilities needed for fail-closed proposal staging and editor-controlled apply:

| Capability / Host | Why it is needed |
| --- | --- |
| `content:read` | Inspect published Portable Text or Markdown entries by URL, call `getPublicUrl()`, and verify applied edits before sending publish webhooks. |
| `content:revisions:read` | Check `draftRevisionId` and content versions before applying an editor-approved proposal so human drafts are never overwritten. |
| `content:write` | Apply an approved link proposal back to the content entry when an authenticated editor with `content:edit_any` clicks Apply in EmDash Admin. Public routes never call `ctx.content.update()`. |
| `schema:read` | List collections and verify `supports: ["revisions"]` before accepting link proposals. |
| `network:request` (`allowedHosts: ["anchorgenius.com"]`) | Deliver signed v2 HMAC-SHA256 publish webhooks exclusively to `https://anchorgenius.com/api/v1/webhooks/emdash/{integration_id}` after an admin configures the Integration ID and encrypted webhook secret. |

## Build and Tests

Consuming the compiled package requires Node 20 or newer. Running the TypeScript test suite directly from source requires Node 22.18 or newer:

```bash
npm test
npm run verify:example
npm run build
npx @emdash-cms/plugin-cli validate
npx @emdash-cms/plugin-cli bundle --validate-only
```
