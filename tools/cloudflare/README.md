# Moving speeksnet.com from GitHub Pages to Cloudflare Pages

Written 2026-12-05 (security review). Why: GitHub's free plan only serves a
site from a **public** repo, and the repo needs to be private. Cloudflare
Pages serves from a private repo for free, and speeksnet.com is already on
Cloudflare (DNS + **Access**: app "SPEEKSNET", policy Staff Whitelist; app
"SPEEKSNET Public Icons" bypasses `icons/*` and `manifest.json` for iOS).

Access keeps working unchanged: it sits in front of the hostname, not the
host behind it.

## Steps (Cloudflare dashboard + GitHub, in this order)

1. **Create the Pages project.** Workers & Pages → Create → Pages → Connect
   to Git → `SPEEKS-Technology/speeksnet` (grant the Cloudflare GitHub app
   access to that repo only).
   - Production branch: `main`
   - Build command: `bash tools/cloudflare/build.sh`
   - Build output directory: `dist`
2. **Check the preview.** Open the `*.pages.dev` address it gives you and sign
   in. It talks to the same Supabase, so it is the real site.
   - Protect that `*.pages.dev` address too: Pages project → Settings →
     enable Access policy for preview deployments, and add the production
     `*.pages.dev` hostname to the "SPEEKSNET" Access app. Otherwise it is a
     second, unguarded copy of the front end.
3. **Move the domain.** Pages project → Custom domains → add `speeksnet.com`.
   Cloudflare swaps the DNS record from GitHub to Pages. Expect a minute or
   two of switch-over.
4. **Turn GitHub Pages off.** Repo → Settings → Pages → Unpublish. Then delete
   the `CNAME` file from the repo (only GitHub Pages reads it).
5. **Make the repo private.** Repo → Settings → General → Danger Zone →
   Change visibility → Private. Only after step 3 — before it, the site
   goes down.

## Keeping it right

- `build.sh` is an **allow-list**. A new page, image folder or download the
  browser loads has to be added there or it 404s on the live site; the build
  fails if a listed file goes missing.
- `_headers` sets security headers (HSTS, nosniff, frame and feature limits).
- Go live still merges `pre-release` → `main`; Pages deploys `main` on push,
  as GitHub Pages did.
