# Maranth Ecosystem — B2B Invoicing Bridge (`maranth-estiasi` → `maranth-timologio`)

## 1. Architecture Overview
To prevent duplicate B2C/B2B tax reporting in Greek accounting (AADE myDATA), **Maranth Estiasi POS** (`maranth-estiasi`) and **Maranth Timologio** (`maranth-timologio`) operate with a clean fiscal separation:

* **Maranth Estiasi POS (B2C Retail & Floor Operations):**
  * Handles table orders, kitchen/bar routing, inventory recipe deductions, waiter vaults, and B2C retail receipts (`11.1` ΑΛΠ / `11.2` ΑΠΥ) inside the daily Z-Report.
  * When a customer requests a B2B Sales Invoice (`1.1` Τιμολόγιο Πώλησης), Estiasi POS hands off the active cart to **Maranth Timologio**, deducts inventory ingredients, logs an audit entry, and resets the table to `FREE` **without** writing a B2C sale to `sales` or crediting B2C Z-Report / ΦΠΑ totals.
* **Maranth Timologio (B2B Invoicing & AADE myDATA):**
  * Local-first IndexedDB (Dexie) invoicing app authenticated via Cloudflare Worker KV (AFM-scoped) with local AADE myDATA API credentials.
  * Receives the pre-filled cart via `CartBridgeService` (`?handover=<url-safe-base64>` + `postMessage` handshake), captures the counterparty's 9-digit **ΑΦΜ**, transmits directly to **AADE myDATA**, and prints/exports the invoice.

---

## 2. Changes in `maranth-estiasi` (POS App)

### A. `src/app/core/services/invoice-bridge.service.ts` *(Created)*
* Encodes active table items into the `ExternalDocumentHandover` contract (`documentType: '1.1'`, `measurementUnit: 1`, `vatRate: 13 | 24`, and 4-decimal net unit prices `grossUnit / (1 + vatRate / 100)`).
* Serializes the payload into UTF-8 URL-safe Base64 and opens `https://maranth-timologio.vercel.app/?handover=<encoded>`.
* Sends a redundant `MARANTH_HANDOVER_REQUEST` `window.postMessage` handshake until `MARANTH_HANDOVER_ACK` is received.

### B. `src/app/features/pos/order-terminal.component.ts` & `.html` *(Updated)*
* Added the **🧾 Τιμολόγιο (B2B)** action button and confirmation modal (`showB2BConfirmModal`, `b2bPaymentMethod`).
* Implemented `confirmAndSendB2BInvoice()`:
  1. Filters out `VOIDED` items and dispatches the payload via `InvoiceBridgeService.launchB2BInvoice(...)`.
  2. Calls `posService.clearTableForB2BInvoice(tableId)` to free the table without generating a B2C Z-Report sale.
  3. Navigates cleanly back to the floor plan (`/t/:slug/floor-plan`).

### C. `src/app/core/services/restaurant-pos.service.ts` *(Updated)*
* Added `clearTableForB2BInvoice(tableId: string)`:
  * Deducts raw material recipe stock (`deductRecipeIngredients`) for all non-voided items.
  * Delegates table reset to `tableOrderService.clearTableWithoutSale(tableId)`.
  * Writes a `B2B_INVOICE_HANDOFF` record to `auditLogs` for manager traceability.
  * Excludes the transaction from `sales`, `vaults`, and Z-Report `vatBreakdown` (ΦΠΑ).

### D. `src/app/core/services/table-order.service.ts` *(Updated)*
* Added `clearTableWithoutSale(tableId: string)`:
  * Immediately updates the reactive `tables` signal to `status: 'FREE'`, `currentTotal: 0`, and clears `activeOrder` and waiter assignment.
  * Persists the freed table state to Firestore (`tables/{tableId}`) without creating a `/sales` document.

---

## 3. Changes in `maranth-timologio` (Invoicing App)

### A. `src/app/core/services/cart-bridge.service.ts` *(Updated)*
* Added `https://maranth-estiasi.vercel.app` to `allowedOrigins` inside `initWindowListener()` so `postMessage` handovers from Estiasi POS are accepted alongside the Market POS (`maranth.vercel.app`).
* Verified `checkUrlPayload()` decodes `?handover=...` and forwards `ExternalDocumentHandover` directly into `TenantIntegrationService` → `InvoiceBuilderComponent`.

### B. Cleanup *(Removed Unused Files)*
* Removed redundant `pos-bridge.service.ts` (and any Firebase/Firestore dependency), keeping `maranth-timologio` 100% Dexie + Cloudflare Worker + AADE myDATA native.

---

## 4. Verified End-to-End Behavior
* Multi-item orders (e.g. `1x €0.50`, `1x €2.20`, `1x €2.50` at 13% VAT) transfer with exact net unit prices (`0.4425`, `1.9469`, `2.2124`), summing to **€4.60 Net + €0.60 VAT = €5.20 Gross**.
* Estiasi POS Z-Report widgets (**Ζωντανός Τζίρος Σάλας**, **Cash**, **Card**, **ΦΠΑ**) reflect strictly B2C retail receipts, while B2B invoices flow directly from Timologio into AADE myDATA for the accountant.