# Cloudflare EmDash + AnchorGenius Example

This example shows how to run Cloudflare EmDash on Cloudflare Workers (with D1 + R2) alongside the sandboxed `@anchorgenius/emdash-bridge` plugin.

## 1. Enable revisions on your EmDash content collections

Ensure every collection AnchorGenius may propose edits for declares `"revisions"` in its `supports` list (for example `posts` and `pages`). The plugin refuses to apply edits to collections without revisions.

## 2. Install and configure the plugin in EmDash Admin

1. Install `@anchorgenius/emdash-bridge` in your EmDash site (with its `emdash-plugin.jsonc` manifest).
2. Open **EmDash Admin -> AnchorGenius Bridge** (`/settings`).
3. Click **Rotate Bridge Token** and copy the one-time `agb_...` token.
4. Set your collection URL patterns if they differ from `/<collection>/[slug]` (for example `{"posts": "/posts/[slug]"}`).
5. Generate or enter a 32-byte **Webhook HMAC Secret** and save your AnchorGenius **Integration ID** after creating the integration below.

## 3. Connect the integration in AnchorGenius

```bash
cat <<'EOF' > /tmp/emdash-creds.json
{"token":"agb_your_token_here"}
EOF

php artisan integrations:create "$ANCHORGENIUS_WEBSITE_ID" \
  --driver=emdash \
  --label="Cloudflare EmDash Production" \
  --config='{"base_url":"https://your-emdash-site.example","plugin_slug":"anchorgenius-bridge"}' \
  --credentials-file=/tmp/emdash-creds.json \
  --webhook-secret-file=/tmp/emdash-webhook-secret.txt

rm -f /tmp/emdash-creds.json /tmp/emdash-webhook-secret.txt
```

Probe health and capabilities:

```bash
php artisan integrations:probe "$ANCHORGENIUS_WEBSITE_ID" "$INTEGRATION_ID"
```

## 4. Inspect, propose, apply in EmDash Admin, publish, and verify

1. Inspect the published document and read its `revision` and Portable Text `link_id`s:
   ```bash
   php artisan pages:cms-document "$ANCHORGENIUS_WEBSITE_ID" "$PAGE_ID"
   ```
2. Propose and open a patch (`internal_link`, `link_update`, `link_remove`, `meta_title`, or `meta_description`).
3. Open **EmDash Admin -> SEO Proposals** (`external_url`).
   - For link edits, click **Apply to Draft Revision**, review the EmDash revision diff, and click **Publish**.
   - For SEO title or meta description proposals (`meta_apply: "manual"`), copy the proposed text into EmDash's native SEO panel and publish.
4. On publish, `content:afterPublish` verifies your applied link edit is present in the published version and sends a signed v2 HMAC webhook to `https://anchorgenius.com/api/v1/webhooks/emdash/<integration_id>`.

## 5. Run the offline verification walkthrough

```bash
node verify-emdash.ts
```
