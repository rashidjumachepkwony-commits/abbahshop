# ABBAH SHOP cloud server

This server provides the owner dashboard and cloud-sync API for one ABBAH SHOP business. It is not multi-tenant. Use a separate server deployment, PostgreSQL database, `SYNC_API_TOKEN`, and `OWNER_SESSION_SECRET` for each business; never reuse RITCHI or another shop's backend credentials or database.

## Configure

1. Copy `.env.example` to `.env`.
2. Set `DATABASE_URL` to a dedicated PostgreSQL database.
3. Generate unique, random values of at least 32 characters for `SYNC_API_TOKEN` and `OWNER_SESSION_SECRET`. Keep them outside source control and do not send them in chat.
4. Configure the production service to use HTTPS and set `NODE_ENV=production`.

## Cloudflare + Neon Free deployment

The no-subscription deployment serves the read-only owner dashboard and desktop sync API from one Cloudflare Worker, with a separate Neon PostgreSQL database:

- Cloudflare Workers serves `src/cloudflare-worker.mjs` and the static owner dashboard in `public`. The generated `*.workers.dev` URL hosts the dashboard at `/online` and the API at `/api/*`; no custom domain or DNS change is required.
- A dedicated Neon Free PostgreSQL project stores only Abbah data. Create a Cloudflare Hyperdrive binding named `HYPERDRIVE` for its direct (not Neon-pooled) connection string. The connection string is held by Hyperdrive, not in this repository.
- Set `SYNC_API_TOKEN` and `OWNER_SESSION_SECRET` as encrypted Worker secrets. Set `NODE_ENV=production` in the Worker variables. Do not put secret values in `wrangler.jsonc`, source control, or chat.
- The Worker supports health checks, desktop cloud sync, owner activation/sign-in, and the read-only owner dashboard. It does not host browser POS operations (`/api/business/*`) or the Node server's M-Pesa API. The installed desktop POS remains local/offline.

The configured Free plans have strict limits rather than a production SLA. Current published Cloudflare Free limits include 100,000 Worker requests/day, 100,000 Hyperdrive database statements/day, 10 ms CPU/request, and 128 MB memory; static asset requests are free and unlimited. Neon Free currently includes 100 CU-hours and 1 GB storage per project. If a limit is reached, sync/dashboard requests may fail or the database may suspend until capacity is available. Review provider limits before relying on this for important records. See [Cloudflare Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/), [Hyperdrive pricing](https://developers.cloudflare.com/hyperdrive/platform/pricing/), and [Neon pricing](https://neon.com/pricing).

Owner passwords are PBKDF2-SHA-256-derived in the dashboard browser (310,000 iterations); the Worker stores a peppered verifier and never receives the new password itself. Existing scrypt-based owner passwords must be reset using a fresh one-time activation code before signing in through this Worker.

### Prepare and deploy

1. Create a separate Neon Free project for Abbah Shop. Do not reuse another shop's database.
2. Apply `migrations/001_initial.sql` through `migrations/005_tenant_schema.sql` in order to the new Neon database using its database owner account. The Worker database role (`abbah_worker`) is intentionally not granted schema-creation privileges. Alternatively, use `npm run migrate` with the database owner's `DATABASE_URL` supplied only in a local environment.
3. Create a Hyperdrive configuration for that Neon database, then copy `wrangler.jsonc.example` to `wrangler.jsonc` and replace its placeholder with the generated Hyperdrive configuration ID. The local config is gitignored.
4. Sign in with `wrangler login`. Add `SYNC_API_TOKEN` and `OWNER_SESSION_SECRET` through Cloudflare's encrypted Worker secret settings. Each value must be unique and at least 32 characters.
5. Install dependencies and verify the bundle before deployment:

   ```powershell
   npm install
   npm test
   npm run cloudflare:dry-run
   npm run cloudflare:deploy
   ```

6. Use the generated HTTPS Worker URL in the desktop app's owner-only cloud-sync settings, with the matching sync token. First test with synthetic data. Do not sync shop records until the owner has reviewed and approved the cloud-sync disclosure in the desktop app.

The health endpoint checks database connectivity. Verify `https://<worker-url>/health` returns `{"status":"ok"}` and `/online` loads before configuring the desktop app. Then create the one-time owner activation code from the desktop app and complete owner activation in `/online`.

The database owner applies additive SQL migrations; the Worker verifies the required schema and does not create tables at request time. The first desktop sync uploads shop records such as customers, sales, payments, stock, purchases, repairs, and audit history. Password hashes, local licensing/recovery data, device configuration, and local receipt files are excluded. Review the disclosure in the desktop cloud-sync panel before enabling sync. Cloud hosting is not a guaranteed backup.

## Run and test

From this directory:

```powershell
npm test
npm start
```

The desktop app continues to use its existing local database at `%APPDATA%\ABBAH SHOP\abbah-shop.sqlite`. Configure the cloud API URL and token in its owner-only cloud-sync settings only after a dedicated ABBAH SHOP server has been deployed.
