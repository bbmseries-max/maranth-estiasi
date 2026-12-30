// src/app/core/services/tenant-context.service.ts

import { Injectable, signal, NgZone, computed, inject, OnDestroy } from '@angular/core';
import { FiscalMode } from '../modals/fiscal.model';
import { getApp, getApps } from 'firebase/app';
import {
  doc as rawDoc,
  onSnapshot as rawOnSnapshot,
  type FirestoreError,
  type Unsubscribe,
  getFirestore,
} from 'firebase/firestore';

export interface StoreSubscriptionSnapshot {
  tier?: string;
  status?: string;
  activatedAt?: string | null;
  validUntil?: string | null;
  trialStartsOnFirstOpen?: boolean;
}

export interface StoreProfile {
  tenantId: string;
  storeId: string;
  name: string;
  badge: string;
  city: string;
  icon: string;
  themeColor: string;
  afm?: string;
  doy?: string;
  address?: string;
  phone?: string;
  isDemo?: boolean;
  isActive?: boolean;
  subscription?: StoreSubscriptionSnapshot;
  fiscalMode?: FiscalMode;
  fhmEndpoint?: string;
  fhmPayloadFormat?: 'json' | 'form';
}

@Injectable({
  providedIn: 'root'
})
export class TenantContextService implements OnDestroy {
  private readonly ngZone = inject(NgZone);
  private fiscalSettingsVersion = signal<number>(0);
  private tenantDocUnsub: Unsubscribe | null = null;
  private subscribedTenantId: string | null = null;

  private static readonly DEFAULT_FISCAL = {
    fiscalMode: 'NONE' as FiscalMode,
    fhmEndpoint: 'http://127.0.0.1:18080/fhm/issue',
    fhmPayloadFormat: 'json' as const,
  };

  public readonly registeredStores: StoreProfile[] = [
    {
      tenantId: 'coffee-shop-demo',
      storeId: 'coffee-shop-demo',
      name: 'Coffee shop demo',
      badge: 'DEMO',
      city: 'Athens',
      icon: '☕',
      themeColor: 'sky',
      isDemo: true,
      isActive: true,
      subscription: {
        tier: 'ENTERPRISE',
        status: 'ACTIVE',
        trialStartsOnFirstOpen: false
      }
    },
    {
      tenantId: 'caffe-one',
      storeId: 'caffe-one',
      name: 'Caffe one',
      badge: 'CO',
      city: 'Athens',
      icon: '✨',
      themeColor: 'emerald',
      isActive: true,
      subscription: {
        tier: 'PAID_ANNUAL',
        status: 'ACTIVE',
        validUntil: '2027-11-29T23:59:59Z',
        trialStartsOnFirstOpen: false
      }
    }
  ];

  // Safe Showcase Demo fallback (index 0 = coffee-shop-demo)
  private readonly defaultStore = this.registeredStores[0];

  public currentTenantId = signal<string>(
    (this.readStorage('active_tenant_id') || this.defaultStore.tenantId).trim().toLowerCase()
  );

  // Strictly derived from currentTenantId so stale 'store-1' in localStorage cannot override it
  public currentStoreId = signal<string>(
    this.resolveStoreId(this.currentTenantId())
  );

  // Live Firestore tenant profile fetched from /tenants/{tenantId}
  public firestoreTenantProfile = signal<StoreProfile | null>(this.loadCachedProfile());

  public activeStore = computed<StoreProfile>(() => {
    this.fiscalSettingsVersion(); // track local updates
    const tenant = this.currentTenantId();
    const store = this.resolveStoreId(tenant);
    const fiscal = this.loadLocalFiscalSettings(tenant, store);

    const liveProfile = this.firestoreTenantProfile();
    if (liveProfile && liveProfile.tenantId === tenant) {
      return { ...liveProfile, storeId: store, ...fiscal };
    }

    const staticMatch = this.registeredStores.find(s => s.tenantId === tenant);
    if (staticMatch) {
      return { ...staticMatch, storeId: store, ...fiscal };
    }

    const cleanTitle = tenant
      .split('-')
      .map(w => (w ? w[0].toUpperCase() + w.slice(1) : ''))
      .join(' ');

    return {
      tenantId: tenant,
      storeId: store,
      name: cleanTitle || this.defaultStore.name,
      badge: (tenant.slice(0, 2) || 'ST').toUpperCase(),
      city: '',
      icon: '🏪',
      themeColor: 'emerald',
      afm: '',
      doy: '',
      address: '',
      phone: '',
      ...fiscal,
    };
  });

  // Remaining days for active 7-day public demo (per-device) or named client 7-day trial
  public readonly trialDaysRemaining = computed<number | null>(() => {
    const store = this.activeStore();
    const slug = store.tenantId?.toLowerCase();
    if (!slug) return null;

    const sub = store.subscription;
    const tier = String(sub?.tier || '').toUpperCase();

    // 1. Per-device 7-day clock (PUBLIC_DEMO_7D or coffee-shop-demo)
    if (tier === 'PUBLIC_DEMO_7D' || slug === 'coffee-shop-demo') {
      const raw = this.readStorage(`maranth_estiasi_device_trial_until_${slug}`);
      if (raw) {
        const expiryMs = Number(raw);
        if (!Number.isNaN(expiryMs) && expiryMs > 0) {
          return Math.max(0, Math.ceil((expiryMs - Date.now()) / (1000 * 60 * 60 * 24)));
        }
      }
      return 7;
    }

    // 2. Server-stored 7-day trial validUntil
    if (sub?.validUntil) {
      const expiryMs = new Date(sub.validUntil).getTime();
      if (!Number.isNaN(expiryMs)) {
        const days = Math.ceil((expiryMs - Date.now()) / (1000 * 60 * 60 * 24));
        return days <= 7 ? Math.max(0, days) : null;
      }
    }

    return null;
  });

  constructor() {
    const initialTenant = this.currentTenantId();
    const alignedStore = this.resolveStoreId(initialTenant);

    // Self-heal any legacy 'store-1' value cached in localStorage on boot
    this.currentStoreId.set(alignedStore);
    this.writeStorage('active_tenant_id', initialTenant);
    this.writeStorage('active_store_id', alignedStore);

    if (initialTenant) {
      this.subscribeToTenantProfile(initialTenant);
    }
  }

  /**
   * 1-shop-per-tenant isolation: storeId is locked to normalized tenantId.
   * Second optional parameter kept only for call-site compatibility.
   */
  public resolveStoreId(tenantId: string, _ignoredLegacyStoreId?: string): string {
    return (tenantId || this.defaultStore.tenantId).trim().toLowerCase();
  }

  private readStorage(key: string): string | null {
    return typeof window !== 'undefined' ? window.localStorage.getItem(key) : null;
  }

  private writeStorage(key: string, value: string): void {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(key, value);
    }
  }

  private removeStorage(key: string): void {
    if (typeof window !== 'undefined') {
      window.localStorage.removeItem(key);
    }
  }

  private loadLocalFiscalSettings(tenantId: string, storeId: string) {
    try {
      const raw = this.readStorage(`maranth_estiasi_fiscal_${tenantId}_${storeId}`);
      if (!raw) return { ...TenantContextService.DEFAULT_FISCAL };
      const parsed = JSON.parse(raw);
      return {
        fiscalMode: parsed.fiscalMode || TenantContextService.DEFAULT_FISCAL.fiscalMode,
        fhmEndpoint: parsed.fhmEndpoint || TenantContextService.DEFAULT_FISCAL.fhmEndpoint,
        fhmPayloadFormat: parsed.fhmPayloadFormat || TenantContextService.DEFAULT_FISCAL.fhmPayloadFormat,
      };
    } catch {
      return { ...TenantContextService.DEFAULT_FISCAL };
    }
  }

  public updateActiveStoreFiscal(settings: {
    fiscalMode: FiscalMode;
    fhmEndpoint: string;
    fhmPayloadFormat: 'json' | 'form';
  }): void {
    const tenant = this.currentTenantId();
    const store = this.resolveStoreId(tenant);
    this.writeStorage(`maranth_estiasi_fiscal_${tenant}_${store}`, JSON.stringify(settings));
    this.fiscalSettingsVersion.update((v) => v + 1);
  }

  private loadCachedProfile(): StoreProfile | null {
    try {
      const expectedTenant = this.readStorage('active_tenant_id')?.trim().toLowerCase();
      const raw = this.readStorage('active_tenant_profile');
      if (!raw) return null;
      const parsed = JSON.parse(raw) as StoreProfile;
      if (expectedTenant && parsed?.tenantId && parsed.tenantId !== expectedTenant) {
        return null;
      }
      if (parsed?.tenantId) {
        parsed.storeId = parsed.tenantId.trim().toLowerCase();
      }
      return parsed;
    } catch {
      return null;
    }
  }

  /**
   * Subscribes to /tenants/{tenantId} in maranth-hub Firestore for live Z-Report & receipt branding
   */
  public subscribeToTenantProfile(tenantId: string): void {
    const cleanTenant = (tenantId || '').trim().toLowerCase();
    if (this.tenantDocUnsub && this.subscribedTenantId === cleanTenant) {
      return;
    }

    this.teardownTenantSubscription();
    if (!cleanTenant) return;

    try {
      const db = getApps().length > 0 ? getFirestore(getApp()) : null;
      if (!db) return;

      this.subscribedTenantId = cleanTenant;
      const tenantRef = rawDoc(db, 'tenants', cleanTenant);

      this.tenantDocUnsub = rawOnSnapshot(
        tenantRef,
        (snap) => {
          if (!snap.exists()) return;
          this.ngZone.run(() => {
            const data = snap.data() as Record<string, any>;
            const resolvedName = String(data['name'] || data['clientName'] || cleanTenant).trim();
            const resolvedStoreId = this.resolveStoreId(cleanTenant);
            const words = resolvedName.split(/\s+/).filter(Boolean);
            const badge = words.length >= 2
              ? `${words[0][0]}${words[1][0]}`.toUpperCase()
              : resolvedName.slice(0, 2).toUpperCase();

            const profile: StoreProfile = {
              tenantId: cleanTenant,
              storeId: resolvedStoreId,
              name: resolvedName,
              badge,
              city: String(data['city'] || '').trim(),
              icon: '🏪',
              themeColor: 'emerald',
              afm: String(data['afm'] || data['taxNumber'] || '').trim(),
              doy: String(data['doy'] || '').trim(),
              address: String(data['address'] || '').trim(),
              phone: String(data['phone'] || data['contactPhone'] || '').trim(),
              isDemo: cleanTenant === 'coffee-shop-demo',
              isActive: data['isActive'] !== false,
              subscription: data['subscription'] || undefined
            };

            this.firestoreTenantProfile.set(profile);
            this.writeStorage('active_tenant_profile', JSON.stringify(profile));

            if (this.currentStoreId() !== resolvedStoreId) {
              this.currentStoreId.set(resolvedStoreId);
              this.writeStorage('active_store_id', resolvedStoreId);
            }
          });
        },
        (err: FirestoreError) => {
          console.warn(`[TenantContextService] Could not stream /tenants/${cleanTenant}:`, err);
        }
      );
    } catch (err) {
      console.error('[TenantContextService] Failed to attach tenant listener:', err);
    }
  }

  private teardownTenantSubscription(): void {
    this.tenantDocUnsub?.();
    this.tenantDocUnsub = null;
    this.subscribedTenantId = null;
  }

  ngOnDestroy(): void {
    this.teardownTenantSubscription();
  }

  /**
   * Sets tenant and store context for both built-in stores and Dashboard-provisioned tenants
   */
  public setTenantAndStore(tenantId: string, _storeId?: string): void {
    const cleanTenant = tenantId.trim().toLowerCase();
    if (!cleanTenant) return;

    const resolvedStoreId = this.resolveStoreId(cleanTenant);
    const changed = this.currentTenantId() !== cleanTenant;

    this.currentTenantId.set(cleanTenant);
    this.currentStoreId.set(resolvedStoreId);

    this.writeStorage('active_tenant_id', cleanTenant);
    this.writeStorage('active_store_id', resolvedStoreId);

    if (changed) {
      this.removeStorage('current_employee');
      this.removeStorage('maranth_pos_employee');
    }

    this.subscribeToTenantProfile(cleanTenant);
  }

  public resetToDefault(): void {
    this.setTenantAndStore(this.defaultStore.tenantId, this.defaultStore.storeId);
  }
}