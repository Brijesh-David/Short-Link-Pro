# Short Link Pro

Short links on [nano-url.org](https://nano-url.org).

| Part | Files | Goes live through |
| --- | --- | --- |
| Website | `index.html`, `style.css`, `app.js`, `vendor/` | GitHub Pages, on every merge to `main` |
| Engine (redirects and API) | `engine/` | Cloudflare Worker `shortlink-engine`, on every merge to `main` |

Links are stored in Workers KV (`LINKS_KV`), click counts in a Durable Object.

## Connect the engine to GitHub (once)

In Cloudflare, open **Workers & Pages → shortlink-engine → Settings**.

1. Under **Variables and Secrets**, add these as type **Secret**:
   - `ADMIN_EMAIL`: the account that may create direct links such as `nano-url.org/w3t`
   - `SHEET_WEBHOOK_URL` (optional): the Google Apps Script address that logs new links
2. Under **Build**, connect this repository with production branch `main`, root directory `engine`
   and deploy command `npx wrangler deploy`. Turn off builds for other branches.

Never commit either secret: this repository is public.

## Admin

Sign in with the `ADMIN_EMAIL` account. **All links** lists and deletes anyone's links. **Users** sets how
many links a person may keep, including direct links (`nano-url.org/<code>`), which are 0 by default.
It can also give someone a name without a number, rename them (old links keep working) or block them.
**Reports** shows links that visitors have flagged.

## Test the engine

```bash
cd engine && npm install && npm test
```
