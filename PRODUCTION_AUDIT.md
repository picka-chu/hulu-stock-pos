# Production Readiness Audit — Hulu Stock POS

Date: 2026-12-04
Scope: backend (FastAPI/Supabase), frontend PWA (POS, OCR scan, offline queue),
database migrations, and deployment/security posture.

This pass focused on the two shipped features that must not regress:
1. OCR-first AI product scan (local OCR/barcode → text-only Gemini).
2. Offline-capable barcode selling (local queue → automatic replay).

---

## Fixes applied in this pass

| # | Severity | Issue | Fix |
|---|----------|-------|-----|
| 1 | **Critical** | Offline/retried sales were only de-duplicated by an in-memory registry (10 min, single process). A response lost to a timeout/cold start could be replayed after a restart and create a **duplicate sale**. | Invoice number is now derived deterministically from `(organization_id, idempotency_key)`. Retries look the sale up by that invoice **before stock validation**, so a committed-but-unacknowledged sale is returned instead of re-sold. Concurrent retries are caught by the existing `UNIQUE (organization_id, invoice_number)` index (migration 032) and converted into the original sale response. |
| 2 | **High** | On replay, the stock check ran before any durable lookup. After the first attempt had deducted stock, the retry could fail with "Insufficient stock" and be marked **failed** in the offline queue even though the sale existed. | Durable lookup moved ahead of branch/stock validation. |
| 3 | **High** | `Permissions-Policy: camera=()` was sent on responses. Any page served from the API origin (and some embedded/proxied setups) would have `getUserMedia` disabled, breaking barcode/OCR scanning. | Now `camera=(self), microphone=(self), geolocation=()`. |
| 4 | **High** | CSRF origin check used `origin.startswith(allowed)`, so `https://app.example.com.evil.com` passed. | Exact origin comparison; `Referer` is reduced to its origin before comparison. |
| 5 | **High** | Rate limiter trusted the **leftmost** `X-Forwarded-For` value (client-controlled) and never pruned unused IP keys. Spoofing bypassed login throttling and could grow memory without bound. | Uses the rightmost (nearest-proxy) hop; idle keys are evicted above 10k entries. |
| 6 | **Medium** | Superadmin email/password compared with `!=` (timing side channel). | `hmac.compare_digest` for both fields. |
| 7 | **Medium** | `/api/ai/identify-from-text` had **no per-org AI quota**, unlike `/vision/scan`, so a loop could burn Gemini quota. | Reuses the shared `ai_usage` daily limit (fails open if the usage table is unavailable). |
| 8 | **Medium** | Stored XSS sinks: category/branch/supplier/user names and `image_url`/external source were interpolated into `innerHTML` without escaping. | Applied the existing `esc()` helper to those fields. |
| 9 | **Low** | `backend/.env.example` was git-ignored, so deployments had no documented env template. | Added `backend/.env.example` (no secrets) and un-ignored it. |

Verification run after the fixes:
- `python -m compileall -q backend` — passed.
- `node --check` on `app.js`, `api.js`, `offline-store.js`, `ocr-scan.js`, `sw.js` — passed.

---

## Remaining findings (not changed in this pass)

### High / needs infrastructure
- **Migrations are manual.** `process_sale` COGS correctness lives entirely in
  `migration_030`/`migration_033`. If the database has not run them in order,
  the profit report will keep using legacy `cost_price` semantics. This is the
  most likely reason the multi-batch COGS test still looks wrong.
- **No automated tests or CI.** There is no test suite, Dockerfile, or
  pipeline. The money path (`process_sale`, returns, offline replay) has no
  regression coverage.
- **Unpinned Python dependencies.** Most `requirements.txt` entries use `>=`,
  so a rebuild can silently pull a breaking/compromised version. Pin exact
  versions and add a lock/audit step.

### Medium
- **Multi-instance rate limiting** is still per-process. With more than one
  Render instance, limits are per instance; use Redis (or a DB-backed counter)
  when scaling out.
- **Offline queue is user-agnostic.** A queued sale is replayed with whichever
  user/token is active on the device. If staff switch accounts before sync,
  the sale is attributed to the new cashier. Store `user_id` on the queue
  record and block/warn on mismatch.
- **No Content-Security-Policy** on the static frontend. The app relies on
  multiple CDNs (Tailwind, Chart.js, Tesseract, html5-qrcode). Add a CSP at the
  static host/CDN level; this is the main remaining defense-in-depth gap for
  the XSS class above.
- **Frontend CDN scripts have no SRI hashes.** A compromised CDN could inject
  code into the POS. Add `integrity` attributes where the CDN supports it.

### Low
- `X-XSS-Protection` is deprecated and ignored by modern browsers; harmless but
  can be removed.
- Legacy sales keep their historical stamped `cost_price` forever. Reporting
  correctly treats pre-batch rows differently, but historical COGS cannot be
  made batch-exact retroactively.
- `fast_scan.batch_process` reads an item's `branch_id` by id without an
  `organization_id` filter (the subsequent update is org-scoped). No data is
  returned to the caller, but adding the filter is cheap hardening.

---

## Multi-batch COGS report — status and retest

Expected for a FEFO sale of 10 units @ cost 3 + 5 units @ cost 4, sold at 5:
revenue **75**, COGS **50**, gross profit **25**.

The application code is correct **given correct `sale_items` rows**:
- `reports._row_cogs()` = `cost_price × base_quantity` for batch rows.
- `migration_033` writes one `sale_items` row per batch with the split
  `base_quantity` and that batch's `unit_cost`.
- `/reports/profit` and the dashboard both scale line revenue by
  `net_amount / total_amount`.

So if the report is still wrong, the database is still producing legacy rows.
Retest procedure:

1. In Supabase SQL Editor run migrations **030 → 031 → 032 → 033** in order
   (033 must be last; it redefines `process_sale`).
2. Create a **new** sale (old sales keep their stamped cost and cannot change).
3. Verify the rows:
   ```sql
   select si.item_name, si.quantity, si.base_quantity, si.unit_price,
          si.cost_price, si.total, si.batch_id, si.batch_number
   from sale_items si
   where si.sale_id = '<NEW_SALE_ID>';
   ```
   Expect two rows for the item: `(10, cost 3, total 50)` and
   `(5, cost 4, total 25)`.
4. Re-open Reports → Profit for today.

If step 3 shows a single row, `process_sale` is still the old definition
(migration 033 not applied). If it shows two rows but the report differs, send
the rows and the `/api/reports/profit` response.
