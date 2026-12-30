# POS Operational Resilience & Concurrency Architecture

### Fix 1: Touchscreen Gesture Route Protection (pendingOrderGuard)
- **Problem:** Accidental edge-swiping or browser-back navigation on mobile tablets dismissed open orders, silently discarding unsent items.
- **Solution:** Implemented `CanDeactivateFn` on `/order/:tableId`. It detects `hasPendingItems()` and halts navigation until the waiter explicitly dispatches or cancels.

### Fix 2: Atomic Concurrency & Double-Settlement Lock (runTransaction)
- **Problem:** Two waiters or cashiers settling the same table at the exact same millisecond generated duplicate sales records, corrupted cash vault totals, and double-deducted inventory.
- **Solution:** Encapsulated settlement inside an atomic Firestore `runTransaction()`. The table document is locked; once cleared, any concurrent attempt safely aborts with an `ALREADY_SETTLED` notification.

### Fix 3: Shift-Windowed Z-Report Aggregation (Midnight Crossing Safe)
- **Problem:** Calculating daily revenue via calendar date strings (`toLocaleDateString()`) broke late-night bars operating past midnight (00:00–04:00 AM), splitting shifts and misallocating tax liability across two separate dates.
- **Solution:** Anchored revenue and VAT calculation to the active business window (`timestamp > lastZReportTimestamp`). Printing a Z-report establishes an immutable boundary and resets the calculation window to zero.

### Fix 4: Real-Time Network & Offline Disconnect Guard
- **Problem:** Outdoor beach bar and patio tablets intermittently drop Wi-Fi, leaving staff unaware that kitchen tickets and payments failed to reach the server.
- **Solution:** Built a reactive `ConnectionStatusService` with immediate visual warning banners and defensive pre-flight guards on critical write operations (`sendOrder`, `settlePayment`).

# POS Vault, Tenant Scope & Checkout Reference

**Date:** 2026-12-30  
**Scope:** Multi-tenant "one-shop-per-tenant" model (`tenantId === storeId`)

## Summary of Changes
- **Tenant-scoped vault creation:** Locked `openVault()`, `confirmOpenVaultWithFloat()`, and login `localStorage` writes (`active_tenant_id` / `active_store_id`) to the resolved `tenantId` so stale demo `employee.storeId` (`store-1`) values cannot leak into new `vaults` or `activeVaultLocks` documents.
- **Single transactional open path:** `confirmOpenVaultWithFloat()` routes through `openVault(..., { reuseExisting: false })` instead of bypassing lock checks.
- **Global open-vault modal:** Extracted `<app-open-vault-modal />` into `AppComponent` and removed the duplicate modal block from `shift-reports.component.html`.
- **Checkout navigation & stock guards:** `OrderTerminalComponent` settlement handlers (`settlePayment()`, `settleSplitItems()`, and equal-split flows) stay on the terminal and skip false alerts/deductions/redirects when `openVaultModalRequested()` is active.
- **Retail vs. B2B isolation:** `PaymentMethod` remains `'CASH' | 'CARD' | 'SPLIT'` (no `DEBT`), and `clearTableForB2BInvoice()` excludes `'B2B'` handoffs from retail vault credits.

## Verified Smoke Test
- Closed vault math: `€50.00` float + `€15.30` cash = `€65.30` expected/handed over (`€0.00` variance), `€7.50` card, Z-report `€22.80` (`11.2 ΑΠΥ`).
- Post-Z blocked checkout opened the global modal, created a fresh `€20.00` vault with `tenantId` and `storeId` both set to `coffee-shop-demo`, and settled the follow-up sale cleanly.

## Deferred Items
- FHM / `FISCAL_EXS2` bridge and thermal printer edge cases.
- Optional cleanup of temporary `[CheckoutTrace]` / `[Vault Debug]` logs and the `creditB2BInvoiceDrawer()` no-op stub.