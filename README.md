# @anchorgenius/emdash-bridge

Sandboxed Cloudflare EmDash plugin implementing AnchorGenius Bridge Protocol v2.0 for Cloudflare's open-source Astro-based CMS (`emdash-cms/emdash`).

## Security and Architecture Highlights

- **Real EmDash sandbox compatibility**: EmDash blocks `Authorization` and `Cookie` headers on sandboxed plugin routes (`FORBIDDEN_REQUEST_HEADERS`). Public bridge endpoints authenticate via `X-Bridge-Token` over HTTPS using Web Crypto `crypto.subtle` constant-time verification with zero KV writes on failed auth attempts.
- **Proposal-only public routes**: Public bridge endpoints never call `ctx.content.update()`. They validate matching in memory and queue idempotent proposals in `ctx.storage.proposals`.
- **Editor-controlled Apply in EmDash Admin**: Logged-in editors with `content:edit_any` review proposals under **Admin -> SEO Proposals**. Applying a body link proposal checks that the collection enables `revisions`, refuses if an editor draft (`draftRevisionId`) already exists, re-matches live Portable Text or Markdown, and verifies `version === beforeVersion + 1` to detect concurrent edits.
- **Native Portable Text AST support**: Counts adjacent formatted spans (`strong`/`em`) sharing one link `markDef` as a single link, clones shared `markDef` keys on update, preserves `blank`, removes unused `markDef` entries on unlink, and refuses unsupported `rel` attributes cleanly.
- **Manual SEO metadata apply**: Sandboxed EmDash plugins cannot write `_emdash_seo` directly, so SEO proposals report `meta_apply: "manual"` and display copy-ready title and description fields in EmDash Admin.
- **O(1) URL indexing**: Maintains `ctx.storage.url_index` via `content:afterPublish`, `content:afterUnpublish`, `content:afterDelete`, and bounded `cron` backfill so large multilingual sites resolve URLs without scanning `ctx.content.list()`.
- **Pinned v2 publish webhook**: `allowedHosts` is pinned strictly to `["anchorgenius.com"]`. On publish, `content:afterPublish` verifies the applied edit is still present in the published version before sending a redirect-refusing v2 HMAC-SHA256 webhook to `https://anchorgenius.com/api/v1/webhooks/emdash/{integration_id}`.

See [`example/README.md`](./example/README.md) for a complete Cloudflare Workers + D1 + R2 + Astro + EmDash setup and runnable verification script.

## Running Tests

```bash
npm test
npm run verify:example
```
