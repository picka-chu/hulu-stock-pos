# Ardi integration contract

## Status

This is the implementation contract for a future first-party Ardi integration. Adding this document does not expose a new API or grant Ardi access to any tenant.

## Security boundary

Ardi must not use a shared global key with caller-supplied organization IDs. Every integration credential must be independently revocable and bound server-side to exactly one organization and one branch. The server must derive tenant scope from the credential, not trust organization/branch IDs supplied in request bodies or query parameters.

Credential issuance must happen only after an authenticated Hulustock admin/manager explicitly authorizes the integration for a selected branch. Credential material is shown once, stored hashed on the Hulustock side, and rotated/revoked through the owner-controlled integration settings. Requests use TLS and constant-time credential verification. Never log credential values.

## Required API capabilities

The first API version should expose only the minimum capabilities required by Ardi:

- Verify the integration credential and return its bound organization/branch metadata.
- Read active catalog entries for the bound branch, including stable item ID, name, SKU/barcode when present, sale price, unit, availability, and current stock.
- Create/import an item only after a preview/confirmation flow; preserve the existing organization, branch, category, and unit constraints.
- Receive opening stock through the existing batch/stock movement business logic. Never update item current_stock directly from an integration.
- Create a sale through the same validated transaction path used by the POS UI, with an external idempotency key and the bound branch enforced server-side.
- Return the original sale for duplicate idempotency keys. A retry after a timeout must never deduct stock twice.

## Data and audit

- Persist an integration installation record with tenant/branch scope, credential hash, status, created/revoked timestamps, and last-used timestamp.
- Persist an external reference for Ardi order IDs on sales or in a dedicated idempotency table with a database uniqueness constraint scoped to the installation.
- Audit credential issuance/revocation, item imports, stock receipts, and externally created sales with the integration identity.
- All reads and writes must remain tenant-scoped and use the existing inventory ledger and sale validation logic.

## Rollout

The API is inert until an organization admin explicitly creates an installation. Existing users, sales, products, and inventory remain unchanged. No Supabase service-role secret is ever shared with Ardi.
