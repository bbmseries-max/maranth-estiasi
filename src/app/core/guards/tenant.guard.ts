// src/app/core/guards/tenant.guard.ts

import { inject } from '@angular/core';
import { CanActivateFn, Router, ActivatedRouteSnapshot, RouterStateSnapshot } from '@angular/router';
import { getApp, getApps } from 'firebase/app';
import { doc, getDoc, getFirestore, setDoc, type Firestore } from 'firebase/firestore';
import { TenantContextService } from '../services/tenant-context.service';

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

function getModularDb(): Firestore | null {
  return getApps().length > 0 ? getFirestore(getApp()) : null;
}

function applyActiveTenant(tenantContext: TenantContextService, slug: string, storeId: string): void {
  if (tenantContext.currentTenantId() !== slug || tenantContext.currentStoreId() !== storeId) {
    tenantContext.currentTenantId.set(slug);
    tenantContext.currentStoreId.set(storeId);
    if (typeof window !== 'undefined') {
      window.localStorage.setItem('active_tenant_id', slug);
      window.localStorage.setItem('active_store_id', storeId);
    }
  }
  tenantContext.subscribeToTenantProfile(slug);
}

function getOrStartEstiasiDeviceTrialExpiry(slug: string): number {
  const key = `maranth_estiasi_device_trial_until_${slug.toLowerCase()}`;
  const existing = typeof window !== 'undefined' ? window.localStorage.getItem(key) : null;
  if (existing) {
    const parsed = Number(existing);
    if (!Number.isNaN(parsed) && parsed > 0) {
      return parsed;
    }
  }
  const expiryMs = Date.now() + SEVEN_DAYS_MS;
  if (typeof window !== 'undefined') {
    window.localStorage.setItem(key, String(expiryMs));
  }
  return expiryMs;
}

export const tenantGuard: CanActivateFn = async (
  route: ActivatedRouteSnapshot,
  state: RouterStateSnapshot
) => {
  const tenantContext = inject(TenantContextService);

  const tenantId =
    route.paramMap.get('tenantId') ||
    route.paramMap.get('tenantSlug') ||
    route.paramMap.get('slug') ||
    tenantContext.currentTenantId() ||
    'coffee-shop-demo';

  const db = getModularDb();
  if (!db) {
    console.warn('[TenantGuard] Firestore not ready; allowing route to hydrate', {
      tenantId,
      route: state.url,
    });
    return true;
  }

  try {
    await getDoc(doc(db, 'tenants', tenantId));
    return true;
  } catch (err) {
    console.warn(`[TenantGuard] Error verifying /tenants/${tenantId}`, err);
    return true;
  }
};

export const tenantExistsGuard: CanActivateFn = async (route: ActivatedRouteSnapshot) => {
  const router = inject(Router);
  const tenantContext = inject(TenantContextService);

  const rawSlug = route.paramMap.get('tenantSlug') || route.paramMap.get('tenantId');
  const slug = rawSlug ? rawSlug.trim().toLowerCase() : '';

  if (!slug) {
    console.warn('[TenantGuard] No slug provided, redirecting to demo login');
    return router.createUrlTree(['/t', 'coffee-shop-demo', 'login']);
  }

  const builtInStore = tenantContext.registeredStores.find((s) => s.tenantId === slug);
  const db = getModularDb();

  if (db) {
    try {
      const tenantRef = doc(db, 'tenants', slug);
      let timeoutId: ReturnType<typeof setTimeout> | undefined;

      const snap = await Promise.race([
        getDoc(tenantRef),
        new Promise<null>((_, reject) => {
          timeoutId = setTimeout(
            () => reject(new Error('Tenant lookup timed out (3500ms)')),
            3500
          );
        }),
      ]).finally(() => {
        if (timeoutId) clearTimeout(timeoutId);
      });

      if (snap && snap.exists()) {
        const data = snap.data() as Record<string, any>;
        const sub = data['subscription'] || {};
        const effectiveStatus = String(
          sub['status'] || data['status'] || (data['isActive'] === false ? 'SUSPENDED' : 'ACTIVE')
        )
          .trim()
          .toUpperCase();
        const effectiveTier = String(sub['tier'] || data['plan'] || '')
          .trim()
          .toUpperCase();

        let isAllowed =
          data['isActive'] !== false &&
          effectiveStatus !== 'SUSPENDED' &&
          effectiveStatus !== 'EXPIRED' &&
          effectiveStatus !== 'CANCELED' &&
          effectiveStatus !== 'CANCELLED';

        let lockReason = effectiveStatus;

        if (isAllowed) {
          if (effectiveTier === 'PUBLIC_DEMO_7D') {
            const deviceExpiry = getOrStartEstiasiDeviceTrialExpiry(slug);
            if (Date.now() > deviceExpiry) {
              isAllowed = false;
              lockReason = 'DEMO_EXPIRED';
            }
          } else if (sub['trialStartsOnFirstOpen'] && !sub['validUntil']) {
            const nowIso = new Date().toISOString();
            const sevenDaysIso = new Date(Date.now() + SEVEN_DAYS_MS).toISOString();
            try {
              await setDoc(
                tenantRef,
                {
                  subscription: {
                    ...sub,
                    status: 'ACTIVE',
                    activatedAt: nowIso,
                    validUntil: sevenDaysIso,
                    trialStartsOnFirstOpen: false,
                  },
                  updatedAt: nowIso,
                },
                { merge: true }
              );
            } catch (stampErr) {
              console.warn(`[TenantGuard] Could not stamp first-open trial for /tenants/${slug}:`, stampErr);
            }
          } else if (effectiveTier !== 'LIFETIME' && sub['validUntil']) {
            const expiryMs = new Date(sub['validUntil']).getTime();
            if (!Number.isNaN(expiryMs) && Date.now() > expiryMs) {
              isAllowed = false;
              lockReason = 'EXPIRED';
            }
          }
        }

        if (!isAllowed) {
          console.warn(`[TenantGuard] Access denied for tenant "${slug}" (reason: ${lockReason})`);
          return router.createUrlTree(['/t', 'demo-locked', 'login'], {
            queryParams: { lockedTenant: slug, reason: lockReason },
          });
        }

        const resolvedStoreId = String(data['storeId'] || builtInStore?.storeId || slug).trim();
        applyActiveTenant(tenantContext, slug, resolvedStoreId);
        return true;
      }

      if (!builtInStore) {
        console.error(`[Security] Unknown tenant route (not in Firestore): ${slug}`);
        return router.createUrlTree(['/t', 'coffee-shop-demo', 'login'], {
          queryParams: { lockedTenant: slug, reason: 'NOT_FOUND' },
        });
      }
    } catch (err) {
      console.warn(`[TenantGuard] Error verifying /tenants/${slug}; falling back safely:`, err);
      if (!builtInStore) {
        return router.createUrlTree(['/t', 'coffee-shop-demo', 'login']);
      }
    }
  }

  if (builtInStore) {
    if (slug === 'coffee-shop-demo') {
      const deviceExpiry = getOrStartEstiasiDeviceTrialExpiry(slug);
      if (Date.now() > deviceExpiry) {
        return router.createUrlTree(['/t', 'demo-locked', 'login'], {
          queryParams: { lockedTenant: slug, reason: 'DEMO_EXPIRED' },
        });
      }
    }

    applyActiveTenant(tenantContext, slug, builtInStore.storeId);
    return true;
  }

  return router.createUrlTree(['/t', 'coffee-shop-demo', 'login']);
};