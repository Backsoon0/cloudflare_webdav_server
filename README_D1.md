# D1-backed WebDAV deployment

D1 is the only lock backend.
Files live in R2. The `src/index.ts` entrypoint requires both Basic Auth credentials.
D1 request logging and authenticated debug routes remain available.
The Durable Object live log stream is optional and disabled when `LOG_DO` is not bound.
When upgrading a former KV deployment, apply the D1 lock migration before deploying and ensure there are no active KV locks; existing KV locks are not imported.

## Deploy to your Cloudflare account

1. Install dependencies with `pnpm install --frozen-lockfile` and sign in with `npx wrangler login`.
2. Create resources:

   ```sh
   npx wrangler d1 create webdav-d1
   npx wrangler r2 bucket create webdav-d1-files
   ```

3. Set the returned `database_id` in `wrangler.d1.jsonc`. Adjust the database and
   bucket names there if you chose different names. This configuration deliberately
   contains no existing account resource IDs or production credentials.
4. Apply the lock schema before deployment:

   ```sh
   npm run db:migrate:d1 -- --remote
   ```

5. Set credentials securely:

   ```sh
   npx wrangler secret put WEBDAV_USERNAME --config wrangler.d1.jsonc
   npx wrangler secret put WEBDAV_PASSWORD --config wrangler.d1.jsonc
   ```

6. Run `npm run deploy:d1` and connect your WebDAV client to the returned URL.

For local development, apply migrations with `npm run db:migrate:d1 -- --local`,
put test credentials in an untracked `.dev.vars`, and run `npm run dev:d1`.
Requests return 503 if either credential is missing and 401 if authentication fails.

## Sites

For Sites hosting, select `src/index.ts` as the Worker entrypoint, bundle it to
`dist/server/index.js`, and declare logical bindings `d1: "DB"` and `r2: "BUCKET"`
in `.openai/hosting.json`. Sites provisions new storage; the Wrangler resource
names above are not used for Sites hosting. The Sites project ID must be supplied
by Sites, not copied from a different deployment.

The `webdav_locks` and `webdav_properties` schemas must be applied as deployment migrations. Sites expects
its migration metadata and SQL in the project's `drizzle/` directory; use the
Sites workflow to generate/package that migration. Set both credentials as Sites
runtime secrets before publishing. For Finder or other ordinary WebDAV clients,
make the hosting audience public and keep Basic Auth enabled: private Sites
require an additional ChatGPT sign-in or service-access header.

## Tests and storage behavior

Run `pnpm run test:d1` for local R2/D1 integration checks covering file upload,
download, listing, lock enforcement, unlock, move, delete, authentication, missing
credentials, expiry, and persistence across adapter instances. The existing
`pnpm exec vitest run` suite exercises the default D1-backed entrypoint.

D1 retains the existing lock table and JSON format. Expiry is enforced on reads; D1 does not
automatically delete expired rows. Periodically delete expired rows if many unique
paths are locked. The D1 lock manager uses atomic conditional SQL for acquisition, refresh, and release,
including checks for overlapping directory locks. The R2 operation remains separate
from the D1 lock check; see [current limitations](./README.md#current-limitations). Native Finder
mounting is not part of the automated tests. Both suites contain 280 automated tests in total.
