# InvoiceDesk

## What it is

InvoiceDesk is a small accounts-payable demo. It reads an invoice PDF or image with an AI reader, checks the extracted values against vendor, purchase-order, and invoice history rules, and records an auditable decision: `approved`, `needs_review`, `needs_info`, or `rejected`. A live run view shows each check as it happens.

The bundled reference records are labeled **Demo data**. Configure the private vendor and purchase-order files below to run against company data. The Reference view is read-only; the source label and counts reflect the currently loaded dataset. The edge-case tour always uses isolated bundled demo fixtures and never reads or changes configured client history or PO balances.

## Database

By default, InvoiceDesk uses local SQLite at `data/invoicedesk.db`. Set both `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` to use Turso for the live app (for example, on Render Free). The token must grant read/write access because InvoiceDesk creates its schema and persists invoices, evidence, and reviewer actions. The two settings are all-or-nothing: a partial configuration or a failed connection stops startup and does not fall back to local SQLite. Keep the token in the deployment's environment settings; never commit it. `DB_FILE` is used only when Turso is not configured. Tests and the demo tour explicitly use isolated local stores.

The schema is created and migrated on startup. If configured vendor and PO files are present, both are validated and synced as reference data. Repeating startup does not create invoice runs, clear invoice history, or reset approved PO consumption. Uploaded document bytes, extracted evidence, decisions, reviewer actions, and revision links are stored in the same database.

The existing store interface is synchronous, so each Turso query pauses the calling server thread until its remote response arrives. This keeps transactions and current store callers intact, though concurrent request throughput is lower than it would be with a fully asynchronous store API.

## Run locally

Requirements: Node.js 22.5 or newer.

```sh
npm install
cp .env.example .env
# Add OPENAI_API_KEY to .env to use the AI reader. Without a key, the app uses the offline reader.
npm start
```

Open `http://localhost:3000`. To use the deliberate offline mode, set `EXTRACTOR=offline`. The dashboard data is stored in `data/invoicedesk.db` by default. The server uses `better-sqlite3` when available and falls back to Node's built-in `node:sqlite`.

## Configure vendor and purchase-order files

Keep client files outside `public/`. The root-level `vendors.csv` and `purchase_orders.csv` names are ignored by Git; you can also store them in a private directory. Copy `config/data-sources.example.json` to the ignored `config/data-sources.json` and set each path relative to that config file (absolute paths are also accepted). For XLSX, set `vendor_sheet` and/or `purchase_orders_sheet` to the exact worksheet name; omit the key to use the first worksheet.

```json
{
  "vendors": "./private/vendors.xlsx",
  "vendor_sheet": "Vendors",
  "purchase_orders": "./private/purchase-orders.csv"
}
```

Run the explicit validation and atomic import command:

```sh
npm run import-data
```

Both files are fully validated before SQLite is changed. Errors name the file, row, column, and reason. CSV and XLSX are supported; identifiers and bank digits must be stored as text in spreadsheets, or use a zero-only Excel number format such as `000000` (which the reader preserves). Supported vendor columns are `vendor_id` (also `id`), `name`, `approval_status` (also `approved`), and `active_status` (also `active`). Optional columns: `bank_last4`, `aliases` (separate aliases with `|` or `;`), and `payment_terms`. Approval values must be explicit (`approved`, `not_approved`, `unapproved`, `pending`, booleans, or yes/no); activity must be `active`/`inactive`, boolean, or yes/no. The PO columns are `po_number` (also `po`), `vendor_id`, `authorized_amount` (also `amount`), `currency`, and `status` (`open` or `closed`); `description` is optional.

An identical import replaces the active rows without duplicating them, clearing invoice history, or resetting recorded approved PO consumption. A later import replaces the full active master: omitted vendors and POs are removed from Reference, while past invoice records remain. Approved invoices against an imported PO number continue to count against that PO. If either file is invalid, the last valid dataset stays active. On server startup, a configured dataset is validated and loaded; a failed startup import logs the reason and keeps the previous valid database contents.

## Architecture

1. `src/server.js` receives uploads or sample requests and streams job updates over Server-Sent Events.
2. `src/extract.js` reads invoice fields with the AI reader or the backup reader.
3. `src/rules.js` applies deterministic checks and assigns a decision. Fraud signals always prevent auto-approval.
4. `src/store.js` records the decision, source document, and audit history in SQLite.
5. `public/index.html` is the single-file browser app.

See [docs/DESIGN.md](docs/DESIGN.md) for the process map and decision details.

## Deploy

The backend runs on Render and the static frontend runs on Vercel. There is no frontend build step.

1. Push the repository to GitHub.
2. In Render, choose **New**, then **Blueprint**, and select the repository. Set `OPENAI_API_KEY` and a long random `ADMIN_KEY`; leave `CORS_ORIGIN` empty for now. Copy the Render service URL.
3. Edit `public/config.js` and set `window.INVOICEDESK_API` to the Render service URL, for example `https://invoicedesk-api.onrender.com`. Commit and push the change.
4. In Vercel, import the same repository. Set Root Directory to `public`, Framework Preset to **Other**, Build Command to empty, and Output Directory to `.` (or the default). Deploy and copy the Vercel URL.
5. In Render, set `CORS_ORIGIN` to the exact Vercel URL with no trailing slash, then redeploy. Separate multiple exact origins with commas. A single host wildcard such as `https://*.vercel.app` is supported for preview deployments; exact origins are preferred.
6. Open the Vercel URL, wait for the wake-up banner to clear, and run the 4-case tour.
7. Set a monthly spend cap in the OpenAI dashboard.
8. Before a demo, open the site 2 to 3 minutes early because free instances sleep when idle.

| Variable | Purpose | Default |
| --- | --- | --- |
| `OPENAI_API_KEY` | Backend-only key for AI reading and explanations | unset, offline reader |
| `OPENAI_MODEL` | OpenAI model name | `gpt-4o-mini` |
| `PORT` | HTTP server port | `3000` |
| `EXTRACTOR` | Set to `offline` to force the backup reader | AI when configured |
| `PACE_MS` | Delay between live stages in milliseconds | `300` |
| `ADMIN_KEY` | Header key required for administrative edits | unset, unlocked |
| `DB_FILE` | SQLite database path | `data/invoicedesk.db` |
| `TURSO_DATABASE_URL` | Turso database URL; set with `TURSO_AUTH_TOKEN` | unset, local SQLite |
| `TURSO_AUTH_TOKEN` | Token for the Turso database | unset, local SQLite |
| `CORS_ORIGIN` | Comma-separated browser origins allowed to call the API | unset |
| `TRUST_PROXY` | Trust the last `X-Forwarded-For` entry when set to `1` | `0` |
| `RATE_LIMIT_PER_MIN` | Process requests per client IP per rolling minute | `10` |
| `GLOBAL_RUNS_PER_HOUR` | Process requests across all clients per rolling hour | `120` |
| `AI_TIMEOUT_MS` | Maximum wait for AI extraction | `45000` |
| `EXPLAIN_TIMEOUT_MS` | Maximum wait for AI explanation | `15000` |

For local development only, setting `CORS_ORIGIN=*` allows every origin. Do not use that setting on a public deployment.

Render's free plan has an ephemeral filesystem and no persistent disk. The database resets on every redeploy and whenever the instance is rebuilt. The 4-case tour uses an in-memory copy, so it does not change the saved database. If a paid disk is added later, set `DB_FILE=/var/data/invoicedesk.db` and remove `USER node` from the Dockerfile or chown that path at startup.

## Demo script

1. Open the Process tab and show the 12 sample invoices.
2. Run a clean sample and point out the live extraction and rule checks.
3. Run the 4-case tour: changed bank details, split-PO overage, reformatted duplicate, and hidden instruction text. Setup invoices run in a throwaway tour database.
4. Open History and show the saved decisions and audit trail. Use Reference to inspect vendors and purchase orders.
5. Review Reference for the active data source and counts. Vendor and PO edits happen through the private file import command, not the dashboard.

## Verification commands

```sh
npm test
npm run smoke
npm run eval
```

The offline reader parses text-based PDFs. With a configured vision reader, scan-only PDFs are rendered page by page (up to five pages and 12 MB of rendered images); the run records the pages read. When vision is unavailable or a limit blocks a complete read, the case is held or routed to a person. Bundled sample scans in offline mode use a recorded reading and are labeled as such. If live AI extraction fails, the backup reading is sent to human review.

Replay re-evaluates the stored extracted invoice fields under the current rules and settings; it does not reread the stored documents or call the extraction model. Metrics describe recorded runs only and are not ROI estimates.

## Assumptions

- The reader extracts fields; deterministic rules make all payment decisions.
- Vendor identity, approval, bank digits, and PO balances come from the local reference data.
- The app is a demo, not an accounting-system integration or payment processor.
- `TRUST_PROXY=1` is enabled in the Render Blueprint. Check the actual forwarded-header shape in Render logs before using it elsewhere.

## Known limits

- Render free instances can take time to wake after idle periods. The page polls the health endpoint and keeps run controls disabled while it waits.
- Free-instance storage is temporary as described above.
- The AI reader can make extraction errors. Key fields with low confidence are held, and backup-reader results require a person to confirm them.
- Sample images are recognized by their bundled file hashes; arbitrary offline scans are not read.
- A corrected invoice can be linked to a case waiting for information in the upload form. The original and correction remain separate audit records. Material amount, currency, or bank changes need review; settlement guards prevent an older copy from consuming the PO after a corrected revision is approved.
- In-memory rate limits reset when the backend restarts.

## Security notes

- Anyone with the frontend link can list runs and open uploaded source documents. Use sample or fake invoices only.
- `ADMIN_KEY` protects changes to master data, settings, history, and human decisions. It is sent only in the `x-admin-key` header and is never placed in a URL.
- `CORS_ORIGIN` controls which browser origins may read API responses. CORS is not authentication; do not treat it as a user access control.
- The OpenAI key stays on the backend. Set an OpenAI monthly spend cap before public demos.
- Per-client and global hourly limits protect the public demo link from excessive runs.
