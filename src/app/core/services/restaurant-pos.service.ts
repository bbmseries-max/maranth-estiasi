// src/app/core/services/restaurant-pos.service.ts

import { Injectable, signal, computed, inject, NgZone, effect } from '@angular/core';
import { Router } from '@angular/router';
import { initializeApp, getApps, getApp } from 'firebase/app';
import { environment } from '../../../environments/environments';
import { FiscalSyncService } from './fiscal-sync.service';
import {
  getFirestore,
  collection,
  writeBatch,
  doc,
  orderBy,
  limit,
  setDoc,
  increment,
  getDocs,
  deleteDoc,
  onSnapshot,
  runTransaction,
  serverTimestamp,
  type Firestore,
  query,
  where,
  Unsubscribe
} from 'firebase/firestore';
import { VaultFinancialService } from './vault-financial.service';
import { FiscalMode } from '../modals/fiscal.model';
import { FhmBridgeService, FhmIssueResult } from './fhm-bridge.service';
import { InventoryService } from './inventory.service';
import { AuthShiftService } from './auth-shift.service';
import { TableOrderService } from './table-order.service';
import { TenantContextService } from './tenant-context.service';
import { ThermalPrinterService } from './thermal-printer.service';

import {
  Employee,
  Role,
  Product,
  OrderModifier,
  Table,
  DailyZReportSnapshot,
  AuditLog,
  ModifierGroup,
  WaiterVaultSession,
  SaleRecord,
  UnitOfMeasure,
  GreekVatRate
} from '../modals';

export type VaultLifecycleStatus = 'OPEN' | 'PAUSED' | 'CLOSED';

export interface OpenVaultOptions {
  startingFloat?: number;
  shiftLogId?: string;
  /** True for self-attach/resume; false to hard-block if an OPEN/PAUSED vault exists. */
  reuseExisting?: boolean;
}

export interface MyDataReportBreakdown {
  totalCash: number;
  totalCard: number;
  alp11_1Total: number;
  alp11_1Count: number;
  apy11_2Total: number;
  apy11_2Count: number;
}

export class DuplicateActiveVaultError extends Error {
  public readonly code = 'DUPLICATE_ACTIVE_VAULT';
  public readonly existingVaultId: string;
  public readonly existingStatus: VaultLifecycleStatus;

  constructor(existingVaultId: string, existingStatus: VaultLifecycleStatus) {
    super(`Active vault ${existingVaultId} is already ${existingStatus}`);
    this.existingVaultId = existingVaultId;
    this.existingStatus = existingStatus;
  }
}

function cleanUndefined(obj: any): any {
  if (obj === null || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(cleanUndefined);
  const copy: any = {};
  for (const key of Object.keys(obj)) {
    if (obj[key] !== undefined) {
      copy[key] = cleanUndefined(obj[key]);
    }
  }
  return copy as any;
}

@Injectable({
  providedIn: 'root'
})
export class RestaurantPosService {
  private ngZone = inject(NgZone);
  public tenantContext = inject(TenantContextService);
  public vaultFinancialService = inject(VaultFinancialService);
  public db: any = null;
  private router = inject(Router);
  private fhmBridge = inject(FhmBridgeService);

  private fiscalSync = inject(FiscalSyncService);
  private thermalPrinter = inject(ThermalPrinterService);
  public fiscalMode = signal<FiscalMode>(this.loadInitialFiscalMode());

  // Active Listeners Lifecycle Trackers
  private salesUnsub: Unsubscribe | null = null;
  private zReportsUnsub: Unsubscribe | null = null;
  private auditLogsUnsub: Unsubscribe | null = null;
  private lastBoundScope = '';

  // Sub-Services Injection
  public inventoryService = inject(InventoryService);
  public authShiftService = inject(AuthShiftService);
  public tableOrderService = inject(TableOrderService);

  // Pass-through Signals
  public rawMaterials = this.inventoryService.rawMaterials;
  public categories = this.inventoryService.categories;
  public products = this.inventoryService.products;
  public spoilageLogs = this.inventoryService.spoilageLogs;

  public employees = this.authShiftService.employees;
  public currentEmployee = this.authShiftService.currentEmployee;
  public workShifts = this.authShiftService.workShifts;
  public activeWorkShift = this.authShiftService.activeWorkShift;
  public canManageSystem = this.authShiftService.canManageSystem;

  public tables = this.tableOrderService.tables;
  public activeOrders = this.tableOrderService.activeOrders;
  public unreadReadyNotifications = this.tableOrderService.unreadReadyNotifications;
  public occupiedTables = this.tableOrderService.occupiedTables;

  // Financial & Reporting Signals
  public auditLogs = signal<AuditLog[]>([]);
  public allVaultSessions = this.vaultFinancialService.allVaultSessions;
  public activeVaultSessions = this.vaultFinancialService.activeVaultSessions;
  public activeVaultSession = this.vaultFinancialService.activeVaultSession;
  public zReports = this.vaultFinancialService.zReports;
  public salesHistory = this.vaultFinancialService.salesHistory;
  private creditedSaleIds = new Set<string>();
  private openingVaultPromises = new Map<string, Promise<WaiterVaultSession>>();

  public readonly openVaultModalRequested = signal(false);
public readonly vaultGuardMessage = signal<string | null>(null);

public requestOpenVaultModal(reason?: string): void {
  this.vaultGuardMessage.set(
    reason ?? 'Δεν υπάρχει ανοιχτό ταμείο. Ανοίξτε νέο ταμείο πριν τη χρέωση.'
  );
  this.openVaultModalRequested.set(true);
}

public dismissOpenVaultModal(): void {
  this.openVaultModalRequested.set(false);
}

public async confirmOpenVaultWithFloat(startingFloat: number): Promise<boolean> {
  const emp = this.currentEmployee();
  if (!emp || this.isOpeningVault()) return false;

  this.isOpeningVault.set(true);
  try {
    const safeFloat = Math.max(0, this.roundCents(Number(startingFloat || 0)));
    const vault = await this.openVault(emp, {
      startingFloat: safeFloat,
      reuseExisting: false,
    });

    this.activeVaultSession.set(vault);
    if (vault.status === 'OPEN') {
      this.activeVaultSessions.update(list => [
        vault,
        ...list.filter(v => v.id !== vault.id && v.waiterId !== emp.id),
      ]);
      this.allVaultSessions.update(list => [
        vault,
        ...list.filter(v => v.id !== vault.id),
      ]);
    }

    this.openVaultModalRequested.set(false);
    this.vaultGuardMessage.set(null);
    this.logAudit('VAULT_OPENED', `Άνοιγμα ταμείου (${emp.name}): €${safeFloat.toFixed(2)}`);
    return true;
  } catch (err) {
    if (err instanceof DuplicateActiveVaultError) {
      this.vaultGuardMessage.set(
        `Υπάρχει ήδη ενεργό ταμείο (${err.existingVaultId}) σε κατάσταση ${err.existingStatus}.`
      );
      this.openVaultModalRequested.set(true);
      return false;
    }
    throw err;
  } finally {
    this.isOpeningVault.set(false);
  }
}

  public reserveTable = this.tableOrderService.reserveTable.bind(this.tableOrderService);
  public cancelReservation = this.tableOrderService.cancelReservation.bind(this.tableOrderService);

  private hasHydratedVaults = false;
  private lastWaiterOpenVaultId: string | null = null;
  // Tenant Computations
  public activeTenantId = computed(() => {
    return this.tenantContext.currentTenantId();
  });

  private getTenantSlug(): string {
    return this.activeTenantId() || 'coffee-shop-demo';
  }

  public activeStoreId = computed(() => {
    const tenantId = this.activeTenantId();
    return this.tenantContext.resolveStoreId(tenantId, this.tenantContext.currentStoreId());
  });

  private getVaultLockKey(tenantId: string, storeId: string, waiterId: string): string {
    return `${tenantId}__${storeId}__${waiterId}`;
  }

  // Delegate directly to TableOrderService (single source of truth, split-aware & scope-filtered)
  public occupiedTablesCount = computed(() => this.tableOrderService.occupiedTables().length);
  public totalLiveFloorRevenue = this.tableOrderService.totalLiveFloorRevenue;
  public liveFloorRevenue = this.tableOrderService.totalLiveFloorRevenue;

  // Financial Totals (rounded safely to 2 decimals to prevent IEEE-754 float drift)
  public totalDailyCashInVaults = computed(() =>
    Number(this.activeVaultSessions().reduce((acc, v) => acc + (Number(v.cashCollected) || 0), 0).toFixed(2))
  );

  public totalDailyCardInVaults = computed(() =>
    Number(this.activeVaultSessions().reduce((acc, v) => acc + (Number(v.cardCollected) || 0), 0).toFixed(2))
  );

  public totalDailyStartingFloats = computed(() =>
    Number(this.activeVaultSessions().reduce((acc, v) => acc + (Number(v.startingFloat) || 0), 0).toFixed(2))
  );

  public totalDailyGrossSales = computed(() => {
    const settledSalesTotal = this.currentWindowSales().reduce((acc, s) => acc + (Number(s.grandTotal) || 0), 0);
    return Number((settledSalesTotal + this.totalLiveFloorRevenue()).toFixed(2));
  });

  // Backwards-compatible signal aliases for templates
  public totalCashInVaults = this.totalDailyCashInVaults;
  public totalCardInVaults = this.totalDailyCardInVaults;
  public totalStartingFloats = this.totalDailyStartingFloats;
  public totalGrossSales = this.totalDailyGrossSales;
  public modifierGroups = this.inventoryService.modifierGroups;

  // Safely finds the latest recorded Z-report timestamp regardless of snapshot sort order
  public lastZReportTimestamp = computed<string | null>(() => {
    const list = this.zReports();
    if (list.length === 0) return null;

    let latestIso: string | null = null;
    let latestMs = -Infinity;

    for (const report of list) {
      if (!report?.timestamp) continue;
      const ms = new Date(report.timestamp).getTime();
      if (!Number.isNaN(ms) && ms > latestMs) {
        latestMs = ms;
        latestIso = report.timestamp;
      }
    }
    return latestIso;
  });

  // Sales belonging strictly to the current open business window
  public currentWindowSales = computed<SaleRecord[]>(() => {
    const lastZTime = this.lastZReportTimestamp();
    const allSales = this.salesHistory();
    if (!lastZTime) return allSales;

    const lastZEpoch = new Date(lastZTime).getTime();
    if (Number.isNaN(lastZEpoch)) return allSales;

    return allSales.filter(s => new Date(s.timestamp).getTime() > lastZEpoch);
  });

  // Active business window VAT Breakdown
  public vatBreakdown = computed(() => {
    let gross13 = 0; let net13 = 0; let vat13 = 0;
    let gross24 = 0; let net24 = 0; let vat24 = 0;
    let gross6 = 0;  let net6 = 0;  let vat6 = 0;

    const sales = this.currentWindowSales();

    for (const sale of sales) {
      if (!sale.items || sale.items.length === 0) {
        const gross = sale.grandTotal || 0;
        const net = gross / 1.13;
        gross13 += gross;
        net13 += net;
        vat13 += (gross - net);
        continue;
      }

      for (const item of sale.items) {
        if (item.status === 'VOIDED') continue;

        const itemGross = (item.finalItemPrice || item.unitPrice || 0) * (item.quantity || 1);
        const rate = Number(item.taxRate) || 13;

        if (rate === 24) {
          const net = itemGross / 1.24;
          gross24 += itemGross;
          net24 += net;
          vat24 += (itemGross - net);
        } else if (rate === 6) {
          const net = itemGross / 1.06;
          gross6 += itemGross;
          net6 += net;
          vat6 += (itemGross - net);
        } else {
          const net = itemGross / 1.13;
          gross13 += itemGross;
          net13 += net;
          vat13 += (itemGross - net);
        }
      }
    }

    const totalGross = gross13 + gross24 + gross6;
    const totalNet = net13 + net24 + net6;
    const totalVat = vat13 + vat24 + vat6;

    return {
      totalGross: Number(totalGross.toFixed(2)),
      gross13: Number(gross13.toFixed(2)),
      net13: Number(net13.toFixed(2)),
      vat13: Number(vat13.toFixed(2)),
      gross24: Number(gross24.toFixed(2)),
      net24: Number(net24.toFixed(2)),
      vat24: Number(vat24.toFixed(2)),
      gross6: Number(gross6.toFixed(2)),
      net6: Number(net6.toFixed(2)),
      vat6: Number(vat6.toFixed(2)),
      totalNet: Number(totalNet.toFixed(2)),
      totalVat: Number(totalVat.toFixed(2))
    };
  });

  public vatData = computed(() => this.vatBreakdown());

  

  constructor() {
    try {
      const app = getApps().length > 0 ? getApp() : initializeApp(environment.firebase);
      this.db = getFirestore(app);

      this.hasHydratedVaults = false;
      this.lastWaiterOpenVaultId = null;
      this.lastBoundScope = `${this.activeTenantId()}::${this.activeStoreId()}`;

      this.bindActiveStoreListeners();

      // Rebind listeners only when tenantId or storeId actually changes
      effect(() => {
        const tenantId = this.activeTenantId();
        const storeId = this.activeStoreId();
        const scopeKey = `${tenantId}::${storeId}`;

        if (this.db && tenantId && storeId && scopeKey !== this.lastBoundScope) {
          this.lastBoundScope = scopeKey;
          this.reconnectActiveStoreSync();
        }
      });

      // Force-logout any WAITER if their active shift is closed remotely by a Manager
      effect(() => {
        const emp = this.currentEmployee();
        const shift = this.activeWorkShift();
        const isFloorStaff = (emp?.role || '').toUpperCase() === 'WAITER';

        if (isFloorStaff && shift && (shift.status as string) === 'COMPLETED') {
          console.warn(`[Shift] Active shift closed remotely for ${emp!.name}. Logging out.`);
          this.logoutEmployee();
        }
      });

      // Force-logout any WAITER if their open vault is closed remotely by a Manager
      effect(() => {
        const vaults = this.allVaultSessions();
        const emp = this.currentEmployee();

        if (!this.hasHydratedVaults) {
          if (vaults.length > 0) {
            this.hasHydratedVaults = true;
            this.lastWaiterOpenVaultId = emp
              ? vaults.find(v => v.waiterId === emp.id && v.status === 'OPEN')?.id ?? null
              : null;
          }
          return;
        }

        if (!emp) {
          this.lastWaiterOpenVaultId = null;
          return;
        }

        const currentOpen = vaults.find(v => v.waiterId === emp.id && v.status === 'OPEN') ?? null;
        const isFloorStaff = (emp.role || '').toUpperCase() === 'WAITER';

        if (isFloorStaff && this.lastWaiterOpenVaultId && !currentOpen) {
          const wasClosed = vaults.some(
            v => v.id === this.lastWaiterOpenVaultId && v.status === 'CLOSED'
          );
          if (wasClosed) {
            this.lastWaiterOpenVaultId = null;
            console.warn(`[Vault] Active vault closed for ${emp.name}. Terminating session.`);
            this.logoutEmployee();
            return;
          }
        }

        this.lastWaiterOpenVaultId = currentOpen?.id ?? null;
      });
    } catch (e) {
      console.error('Firebase initialization error:', e);
    }
  }

  public readonly hasOpenVaultForCurrentEmployee = computed(() => {
  const emp = this.currentEmployee();
  if (!emp) return false;

  const tenantId = this.tenantContext.currentTenantId();
  return this.activeVaultSessions().some(
    v =>
      v.status === 'OPEN' &&
      (!tenantId || v.tenantId === tenantId) &&
      (v.waiterId === emp.id || v.waiterName === emp.name)
  );
});

public readonly isOpeningVault = signal(false);

  public teardownListeners(): void {
    this.salesUnsub?.();
    this.salesUnsub = null;

    this.zReportsUnsub?.();
    this.zReportsUnsub = null;

    this.auditLogsUnsub?.();
    this.auditLogsUnsub = null;
  }

  public getActiveTenantAndStore(): { tenantId: string; storeId: string } {
    return this.tableOrderService.getActiveTenantAndStore();
  }

  private bindActiveStoreListeners(): void {
    if (!this.db) return;

    this.inventoryService.initFirestoreSync(this.db);
    this.authShiftService.initFirestoreSync(this.db);
    this.tableOrderService.initFirestoreSync(this.db, () => this.currentEmployee());
    this.initFinancialListeners();
  }

  public reconnectActiveStoreSync(_emp?: Employee): void {
    if (!this.db) return;

    this.hasHydratedVaults = false;
    this.lastWaiterOpenVaultId = null;

    this.teardownListeners();
    this.bindActiveStoreListeners();
  }

  // Financial Listeners (Query-Scoped)
  public initFinancialListeners(): void {
    if (!this.db) return;

    this.auditLogsUnsub?.();
    this.auditLogsUnsub = null;

    const { tenantId, storeId } = this.tableOrderService.getActiveTenantAndStore();

    this.vaultFinancialService.initFirestoreSync(this.db, () => this.currentEmployee());

    const auditQuery = query(
      collection(this.db, 'auditLogs'),
      where('tenantId', '==', tenantId),
      where('storeId', '==', storeId),
      orderBy('timestamp', 'desc'),
      limit(100)
    );

    this.auditLogsUnsub = onSnapshot(
      auditQuery,
      (snap) => {
        const list: AuditLog[] = snap.docs.map((d) => ({
          ...(d.data() as AuditLog),
          id: d.id
        }));
        this.ngZone.run(() => this.auditLogs.set(list));
      },
      (err) => console.error(`[Firestore/Security] Audit logs query error for ${tenantId}:`, err)
    );
  }

  // Notification Delegates
  public clearAllNotifications(): void {
    this.tableOrderService.clearAllNotifications();
  }

  public dismissNotification(idOrIndex: string | number): void {
    this.tableOrderService.dismissNotification(idOrIndex);
  }

  // Staff and Authentication Delegates
  public async loginWithPin(pin: string): Promise<Employee | null> {
    const result: any = await this.authShiftService.loginWithPin(pin);
    const emp: Employee | null = result?.employee || (result?.id ? result : null);
    return emp;
  }

  public async setLoggedInEmployee(emp: Employee, customFloat: number = 0): Promise<void> {
    this.tableOrderService.clearAllNotifications();
    await this.authShiftService.setLoggedInEmployee(emp);

    localStorage.setItem('current_employee', JSON.stringify(emp));
    const scopedTenantId = (emp.tenantId || this.tenantContext.currentTenantId() || 'coffee-shop-demo').trim().toLowerCase();
    localStorage.setItem('active_tenant_id', scopedTenantId);
    localStorage.setItem('active_store_id', scopedTenantId);

    this.reconnectActiveStoreSync(emp);
    this.logAudit('CLOCK_IN', `Είσοδος στο σύστημα (${emp.name} - ${emp.role})`);

    const { tenantId, storeId } = this.getActiveTenantAndStore();

    if (this.db) {
      try {
        const vQuery = query(
          collection(this.db, 'vaults'),
          where('tenantId', '==', tenantId),
          where('storeId', '==', storeId),
          where('waiterId', '==', emp.id),
          where('status', 'in', ['OPEN', 'PAUSED'])
        );
        const vSnap = await getDocs(vQuery);
        if (!vSnap.empty) {
          const existingVaults = vSnap.docs.map(d => ({ ...(d.data() as WaiterVaultSession), id: d.id }));
          existingVaults.sort((a, b) => new Date(b.openedAt).getTime() - new Date(a.openedAt).getTime());
          const primaryVault = existingVaults[0];

          this.activeVaultSession.set(primaryVault);
          if (primaryVault.status === 'OPEN') {
            this.activeVaultSessions.update(list => [
              primaryVault,
              ...list.filter(v => v.id !== primaryVault.id && v.waiterId !== emp.id)
            ]);
          }
          return;
        }
      } catch (err) {
        console.warn('[Vault] Error checking existing OPEN/PAUSED vault:', err);
      }

      try {
        const vault = await this.openVault(emp, {
          startingFloat: Math.max(0, customFloat),
          reuseExisting: true
        });
        this.activeVaultSession.set(vault);
        if (vault.status === 'OPEN') {
          this.activeVaultSessions.update(list => [
            vault,
            ...list.filter(v => v.id !== vault.id && v.waiterId !== emp.id)
          ]);
        }
        return;
      } catch (err) {
        console.warn('[Vault] Transactional openVault fallback on login:', err);
      }
    }

    await this.openWaiterVault(customFloat, emp);
  }

  public logoutEmployee(): void {
    const slug = this.getTenantSlug();
    localStorage.removeItem('current_employee');
    localStorage.removeItem('maranth_pos_employee');
    sessionStorage.clear();

    this.ngZone.run(() => {
      this.authShiftService.currentEmployee.set(null);
      this.authShiftService.activeWorkShift.set(null);
      this.activeVaultSession.set(null);
      this.router.navigate(['/t', slug, 'login'], { replaceUrl: true });
    });
  }

  public clockInShift(notes?: string): void {
    this.authShiftService.clockInShift(notes);
  }

  public getEmployeeActiveShift(empId: string) {
    return this.authShiftService.getEmployeeActiveShift(empId);
  }

  public addEmployee(data: { name: string; pinCode: string; role: Role; hourlyRate: number }) {
    return this.authShiftService.addEmployee(data);
  }

  public updateEmployee(emp: Employee) {
    return this.authShiftService.updateEmployee(emp);
  }

  public toggleEmployeeActiveStatus(id: string, active: boolean) {
    return this.authShiftService.toggleEmployeeActiveStatus(id, active);
  }

  public registerEmployeeBiometrics(emp: Employee) {
    return this.authShiftService.registerEmployeeBiometrics(emp);
  }

  public getRoleLabel(role?: string): string {
    switch (role?.toUpperCase()) {
      case 'MANAGER':
      case 'ADMIN':
      case 'OWNER': return 'Διαχειριστής / Manager';
      case 'WAITER': return 'Σερβιτόρος';
      case 'KITCHEN':
      case 'CHEF': return 'Κουζίνα';
      case 'BAR':
      case 'BARISTA':
      case 'BARMAN': return 'Barista / Μπαρ';
      default: return role || 'Υπάλληλος';
    }
  }

  // Vault Helpers
  public openWaiterVault(startingFloat: number = 0, targetEmp?: Employee | null): void {
    console.trace('[Vault Debug] openWaiterVault called for:', targetEmp?.name || this.currentEmployee()?.name);
    const emp = targetEmp || this.currentEmployee();
    if (!emp) return;

    const { tenantId, storeId } = this.getActiveTenantAndStore();
    const scopedTenant = (tenantId || storeId || emp.tenantId || '').trim();
    const scopedStore = (storeId || scopedTenant).trim();
    const cleanFloat = Math.max(0, startingFloat);

    const existingOpenVault = this.activeVaultSessions().find(
      v => v.waiterId === emp.id && v.status === 'OPEN'
    );

    if (existingOpenVault) {
      this.activeVaultSession.set(existingOpenVault);
      return;
    }

    const vault: WaiterVaultSession = {
      id: `VAULT-${emp.id}-${Date.now()}`,
      tenantId: scopedTenant,
      storeId: scopedStore,
      shiftLogId: `SHIFT-${emp.id}-${Date.now()}`,
      waiterId: emp.id,
      waiterName: emp.name,
      openedAt: new Date().toISOString(),
      startingFloat: cleanFloat,
      cashCollected: 0,
      cardCollected: 0,
      status: 'OPEN'
    };

    this.activeVaultSession.set(vault);
    this.activeVaultSessions.update(list => [vault, ...list.filter(v => v.waiterId !== emp.id)]);
    this.allVaultSessions.update(list => [vault, ...list.filter(v => v.id !== vault.id)]);

    if (this.db) {
      setDoc(doc(this.db, 'vaults', vault.id), cleanUndefined(vault), { merge: true }).catch(err => {
        console.error('Error writing vault to Firestore:', err);
      });
    }

    this.logAudit('VAULT_OPENED', `Άνοιγμα ταμείου (${emp.name}): €${cleanFloat.toFixed(2)}`);
  }

  public updateWaiterVaultFloat(vaultId: string, newStartingFloat: number): void {
    const vault = this.allVaultSessions().find(v => v.id === vaultId);
    if (!vault) return;

    const cleanFloat = Math.max(0, newStartingFloat);
    const updatedVault: WaiterVaultSession = {
      ...vault,
      startingFloat: cleanFloat
    };

    this.allVaultSessions.update(list => list.map(v => v.id === vaultId ? updatedVault : v));
    this.activeVaultSessions.update(list => list.map(v => v.id === vaultId ? updatedVault : v));

    if (this.activeVaultSession()?.id === vaultId) {
      this.activeVaultSession.set(updatedVault);
    }

    if (this.db) {
      setDoc(doc(this.db, 'vaults', vaultId), cleanUndefined(updatedVault), { merge: true }).catch(() => {});
    }

    this.logAudit('VAULT_FLOAT_UPDATED', `Αλλαγή αρχικού ταμείου (${vault.waiterName}): €${cleanFloat.toFixed(2)}`);
  }

  public async findExistingActiveVault(emp: Employee): Promise<WaiterVaultSession | null> {
    const { tenantId, storeId } = this.getActiveTenantAndStore();

    // 1. Check already-hydrated store signals first (matches tenant & store)
    const cached = [...this.activeVaultSessions(), ...this.allVaultSessions()].find((v) => {
      const status = String(v.status ?? '').toUpperCase();
      return (
        v.waiterId === emp.id &&
        (status === 'OPEN' || status === 'PAUSED') &&
        (!v.tenantId || v.tenantId === tenantId) &&
        (!v.storeId || v.storeId === storeId)
      );
    });
    if (cached) return cached;

    // 2. Fallback to Firestore so re-login after idle logout doesn't flash SHIFT_SETUP
    if (!this.db || !tenantId || !storeId) return null;

    try {
      const q = query(
        collection(this.db, 'vaults'),
        where('tenantId', '==', tenantId),
        where('storeId', '==', storeId),
        where('waiterId', '==', emp.id),
        where('status', 'in', ['OPEN', 'PAUSED'])
      );
      const snap = await getDocs(q);
      if (snap.empty) return null;

      const vaults = snap.docs.map((d) => ({
        ...(d.data() as WaiterVaultSession),
        id: d.id,
      }));
      vaults.sort(
        (a, b) => new Date(b.openedAt).getTime() - new Date(a.openedAt).getTime()
      );
      return vaults[0];
    } catch (err) {
      console.warn('[Vault] findExistingActiveVault query failed:', err);
      return null;
    }
  }

  public getEmployeeOpenVault(empIdOrPin: string): WaiterVaultSession | undefined {
    if (!empIdOrPin) return undefined;
    const target = String(empIdOrPin).trim().toLowerCase();

    return this.activeVaultSessions().find(v => {
      if (v.status !== 'OPEN') return false;
      const vWaiterId = String(v.waiterId || '').toLowerCase();
      const vWaiterName = String(v.waiterName || '').toLowerCase();
      return vWaiterId === target || vWaiterName === target || vWaiterId.includes(target);
    });
  }

  public async closeAllOpenVaults(): Promise<void> {
    const nowStr = new Date().toISOString();
    const { tenantId, storeId } = this.getActiveTenantAndStore();

    if (!this.db) {
      this.activeVaultSessions.set([]);
      this.activeVaultSession.set(null);
      this.allVaultSessions.update(list =>
        list.map(v =>
          v.status === 'OPEN'
            ? { ...v, status: 'CLOSED', closedAt: nowStr, notes: 'Admin flush' }
            : v
        )
      );
      return;
    }

    try {
      const q = query(
        collection(this.db, 'vaults'),
        where('tenantId', '==', tenantId),
        where('storeId', '==', storeId),
        where('status', '==', 'OPEN')
      );
      const snap = await getDocs(q);

      if (!snap.empty) {
        const batch = writeBatch(this.db);
        const closedIds = new Set<string>();

        for (const docSnap of snap.docs) {
          closedIds.add(docSnap.id);
          batch.set(
            doc(this.db, 'vaults', docSnap.id),
            { status: 'CLOSED', closedAt: nowStr, notes: 'Admin flush' },
            { merge: true }
          );
        }

        await batch.commit();

        this.activeVaultSessions.update(list =>
          list.filter(v => !closedIds.has(v.id))
        );
        this.allVaultSessions.update(list =>
          list.map(v =>
            closedIds.has(v.id)
              ? { ...v, status: 'CLOSED', closedAt: nowStr, notes: 'Admin flush' }
              : v
          )
        );
      } else {
        this.activeVaultSessions.set([]);
      }

      if (
        this.activeVaultSession() &&
        this.activeVaultSession()?.status === 'OPEN'
      ) {
        this.activeVaultSession.set(null);
      }

      this.logAudit(
        'VAULTS_FLUSHED',
        `Μαζικό κλείσιμο ${snap.size} ανοιχτών ταμείων (Admin flush)`
      );
    } catch (err) {
      console.error('Error flushing open vaults in Firestore:', err);
      throw err;
    }
  }

  public async closeWaiterVaultSession(closedSession: WaiterVaultSession): Promise<void> {
    const nowStr = new Date().toISOString();

    const startFloat = closedSession.startingFloat || 0;
    const cash = closedSession.cashCollected || 0;
    const card = closedSession.cardCollected || 0;
    const expected = Number((startFloat + cash).toFixed(2));
    const handedOver = closedSession.cashHandedOver ?? expected;
    const variance = Number((handedOver - expected).toFixed(2));

    const finalizedVault: WaiterVaultSession = {
      ...closedSession,
      status: 'CLOSED',
      closedAt: nowStr,
      expectedCash: expected,
      cashHandedOver: handedOver,
      cashVariance: variance
    };

    if (this.db && closedSession.id) {
      try {
        await setDoc(
          doc(this.db, 'vaults', closedSession.id),
          cleanUndefined(finalizedVault),
          { merge: true }
        );
      } catch (err) {
        console.error('Error saving closed vault:', err);
        throw err; // Do not mark CLOSED locally or clock out if Firestore rejected the write
      }
    }

    this.activeVaultSessions.update(list => list.filter(v => v.id !== closedSession.id));
    this.allVaultSessions.update(list =>
      list.map(v => (v.id === closedSession.id ? finalizedVault : v))
    );

    if (this.activeVaultSession()?.id === closedSession.id) {
      this.activeVaultSession.set(null);
    }

    await this.authShiftService.clockOutEmployeeShift(
      closedSession.waiterId,
      `Κλείσιμο ταμείου (${closedSession.waiterName})`,
      {
        startingFloat: startFloat,
        cashCollected: cash,
        cardCollected: card,
        expectedCash: expected,
        actualCash: handedOver,
        cashVariance: variance,
        totalSales: Number((cash + card).toFixed(2))
      }
    );

    this.logAudit(
      'VAULT_CLOSED',
      `Κλείσιμο ταμείου (${closedSession.waiterName}): Παράδοση €${handedOver.toFixed(2)}`
    );
  }

  // Inventory & Menu Delegates
  public addCategory(name: string, icon: string = '📁') {
    return this.inventoryService.addCategory(name, icon);
  }

  public deleteCategory(catId: string) {
    return this.inventoryService.deleteCategory(catId);
  }

  public addProduct(prodData: { name: string; categoryId: string; price: number; purchasePrice?: number; taxRate: GreekVatRate; isPinnedToPOS?: boolean }) {
    return this.inventoryService.addProduct(prodData);
  }

  public updateProduct(prodId: string, prodData: Partial<Product>) {
    return this.inventoryService.updateProduct(prodId, prodData);
  }

  public deleteProduct(prodId: string) {
    return this.inventoryService.deleteProduct(prodId);
  }

  public addRawMaterial(data: { name: string; unit: UnitOfMeasure; currentStock: number; minAlertStock: number; costPerUnit: number }) {
    return this.inventoryService.addRawMaterial(data);
  }

  public updateRawMaterial(id: string, data: Partial<any>) {
    return this.inventoryService.updateRawMaterial(id, data);
  }

  public adjustRawMaterialStock(id: string, count: number, reason?: string) {
    return this.inventoryService.adjustRawMaterialStock(id, count, reason);
  }

  public deleteRawMaterial(id: string) {
    return this.inventoryService.deleteRawMaterial(id);
  }

  public recordGoodsReceiving(data: any) {
    return this.inventoryService.recordGoodsReceiving(data);
  }

  public logSpoilage(data: any) {
    return this.inventoryService.logSpoilage(data, this.currentEmployee());
  }

  public deductRecipeIngredients(prod: Product, mult?: number) {
    return this.inventoryService.deductRecipeIngredients(prod, mult);
  }

  public async seedDefaultMenuForCurrentStore(): Promise<void> {
    const { tenantId, storeId } = this.getActiveTenantAndStore();

    const starterCategories = [
      { id: `${storeId}_cat_coffee`, name: 'Καφέδες & Ροφήματα', code: 'COFFEE', icon: '☕', order: 1, tenantId, storeId },
      { id: `${storeId}_cat_drinks`, name: 'Αναψυκτικά & Χυμοί', code: 'DRINKS', icon: '🥤', order: 2, tenantId, storeId },
      { id: `${storeId}_cat_food`, name: 'Σνακ & Φαγητό', code: 'FOOD', icon: '🥪', order: 3, tenantId, storeId },
      { id: `${storeId}_cat_bar`, name: 'Μπύρες & Ποτά', code: 'BAR', icon: '🍺', order: 4, tenantId, storeId }
    ];

    const sweetnessGroupId = `${storeId}_modgrp_sweetness`;
    const milkGroupId = `${storeId}_modgrp_milk`;
    const coffeeExtrasGroupId = `${storeId}_modgrp_coffee_extras`;
    const breadGroupId = `${storeId}_modgrp_bread`;
    const toastExtrasGroupId = `${storeId}_modgrp_toast_extras`;

    const starterModifierGroups: ModifierGroup[] = [
      {
        id: sweetnessGroupId,
        tenantId,
        storeId,
        name: 'Γλυκύτητα',
        required: true,
        minSelect: 1,
        maxSelect: 1,
        minSelections: 1,
        maxSelections: 1,
        options: [
          { id: `${storeId}_opt_sketos`, tenantId, storeId, name: 'Σκέτος', priceExtra: 0, available: true },
          { id: `${storeId}_opt_metrios`, tenantId, storeId, name: 'Μέτριος', priceExtra: 0, available: true },
          { id: `${storeId}_opt_glykos`, tenantId, storeId, name: 'Γλυκός', priceExtra: 0, available: true },
          { id: `${storeId}_opt_stevia`, tenantId, storeId, name: 'Με Στέβια', priceExtra: 0, available: true }
        ]
      },
      {
        id: milkGroupId,
        tenantId,
        storeId,
        name: 'Είδος Γάλακτος',
        required: false,
        minSelect: 0,
        maxSelect: 1,
        minSelections: 0,
        maxSelections: 1,
        options: [
          { id: `${storeId}_opt_regular_milk`, tenantId, storeId, name: 'Κανονικό Γάλα', priceExtra: 0, available: true },
          { id: `${storeId}_opt_oat_milk`, tenantId, storeId, name: 'Βρώμης (Oat)', priceExtra: 0.50, available: true },
          { id: `${storeId}_opt_almond_milk`, tenantId, storeId, name: 'Αμυγδάλου', priceExtra: 0.50, available: true }
        ]
      },
      {
        id: coffeeExtrasGroupId,
        tenantId,
        storeId,
        name: 'Επιπλέον Καφέ',
        required: false,
        minSelect: 0,
        maxSelect: 3,
        minSelections: 0,
        maxSelections: 3,
        options: [
          { id: `${storeId}_opt_decaf`, tenantId, storeId, name: 'Decaf', priceExtra: 0, available: true },
          { id: `${storeId}_opt_extra_shot`, tenantId, storeId, name: 'Extra Shot Espresso', priceExtra: 0.60, available: true },
          { id: `${storeId}_opt_syrup_vanilla`, tenantId, storeId, name: 'Σιρόπι Βανίλια', priceExtra: 0.40, available: true },
          { id: `${storeId}_opt_syrup_caramel`, tenantId, storeId, name: 'Σιρόπι Καραμέλα', priceExtra: 0.40, available: true }
        ]
      },
      {
        id: breadGroupId,
        tenantId,
        storeId,
        name: 'Είδος Ψωμιού',
        required: true,
        minSelect: 1,
        maxSelect: 1,
        minSelections: 1,
        maxSelections: 1,
        options: [
          { id: `${storeId}_opt_bread_white`, tenantId, storeId, name: 'Λευκό Ψωμί', priceExtra: 0, available: true },
          { id: `${storeId}_opt_bread_dark`, tenantId, storeId, name: 'Ψωμί Ολικής', priceExtra: 0, available: true },
          { id: `${storeId}_opt_bread_brioche`, tenantId, storeId, name: 'Brioche', priceExtra: 0.50, available: true }
        ]
      },
      {
        id: toastExtrasGroupId,
        tenantId,
        storeId,
        name: 'Extra Προσθήκες',
        required: false,
        minSelect: 0,
        maxSelect: 4,
        minSelections: 0,
        maxSelections: 4,
        options: [
          { id: `${storeId}_opt_extra_bacon`, tenantId, storeId, name: 'Extra Μπέικον', priceExtra: 0.60, available: true },
          { id: `${storeId}_opt_extra_cheese`, tenantId, storeId, name: 'Extra Τυρί', priceExtra: 0.50, available: true },
          { id: `${storeId}_opt_mayo`, tenantId, storeId, name: 'Μαγιονέζα', priceExtra: 0.30, available: true },
          { id: `${storeId}_opt_egg`, tenantId, storeId, name: 'Αυγό Τηγανητό', priceExtra: 0.80, available: true }
        ]
      }
    ];

    const coffeeGroupIds = [sweetnessGroupId, milkGroupId, coffeeExtrasGroupId];
    const foodGroupIds = [breadGroupId, toastExtrasGroupId];

    const starterProducts: Product[] = [
      { id: `${storeId}_prod_1`, name: 'Espresso', price: 1.80, categoryId: `${storeId}_cat_coffee`, station: 'BAR', taxRate: 13, isActive: true, tenantId, storeId, modifierGroupIds: coffeeGroupIds },
      { id: `${storeId}_prod_2`, name: 'Espresso Double', price: 2.20, categoryId: `${storeId}_cat_coffee`, station: 'BAR', taxRate: 13, isActive: true, tenantId, storeId, modifierGroupIds: coffeeGroupIds },
      { id: `${storeId}_prod_3`, name: 'Freddo Espresso', price: 2.20, categoryId: `${storeId}_cat_coffee`, station: 'BAR', taxRate: 13, isActive: true, tenantId, storeId, modifierGroupIds: coffeeGroupIds },
      { id: `${storeId}_prod_4`, name: 'Cappuccino', price: 2.50, categoryId: `${storeId}_cat_coffee`, station: 'BAR', taxRate: 13, isActive: true, tenantId, storeId, modifierGroupIds: coffeeGroupIds },
      { id: `${storeId}_prod_5`, name: 'Freddo Cappuccino', price: 2.50, categoryId: `${storeId}_cat_coffee`, station: 'BAR', taxRate: 13, isActive: true, tenantId, storeId, modifierGroupIds: coffeeGroupIds },
      { id: `${storeId}_prod_6`, name: 'Ελληνικός Διπλός', price: 2.00, categoryId: `${storeId}_cat_coffee`, station: 'BAR', taxRate: 13, isActive: true, tenantId, storeId, modifierGroupIds: [sweetnessGroupId] },
      { id: `${storeId}_prod_7`, name: 'Φυσικός Χυμός Πορτοκάλι', price: 3.50, categoryId: `${storeId}_cat_drinks`, station: 'BAR', taxRate: 13, isActive: true, tenantId, storeId },
      { id: `${storeId}_prod_8`, name: 'Τοστ Γαλοπούλα Τυρί', price: 2.50, categoryId: `${storeId}_cat_food`, station: 'KITCHEN', taxRate: 13, isActive: true, tenantId, storeId, modifierGroupIds: foodGroupIds },
      { id: `${storeId}_prod_9`, name: 'Club Sandwich Classic', price: 6.50, categoryId: `${storeId}_cat_food`, station: 'KITCHEN', taxRate: 13, isActive: true, tenantId, storeId, modifierGroupIds: foodGroupIds },
      { id: `${storeId}_prod_10`, name: 'Μπύρα Alfa 330ml', price: 3.50, categoryId: `${storeId}_cat_drinks`, station: 'BAR', taxRate: 24, isActive: true, tenantId, storeId },
      { id: `${storeId}_prod_11`, name: 'Aperol Spritz', price: 7.50, categoryId: `${storeId}_cat_drinks`, station: 'BAR', taxRate: 24, isActive: true, tenantId, storeId },
      { id: `${storeId}_prod_12`, name: 'Νερό 500ml', price: 0.50, categoryId: `${storeId}_cat_drinks`, station: 'BAR', taxRate: 13, isActive: true, tenantId, storeId }
    ];

    if ((this.inventoryService as any).categories?.set) {
      (this.inventoryService as any).categories.set(starterCategories);
    }
    if ((this.inventoryService as any).modifierGroups?.set) {
      (this.inventoryService as any).modifierGroups.set(starterModifierGroups);
    }
    this.products.update(list => [...list.filter(p => p.storeId !== storeId), ...starterProducts]);

    if (this.db) {
      for (const cat of starterCategories) {
        await setDoc(doc(this.db, 'categories', cat.id), cleanUndefined(cat), { merge: true }).catch(() => {});
      }
      for (const group of starterModifierGroups) {
        await setDoc(doc(this.db, 'modifier_groups', group.id), cleanUndefined(group), { merge: true }).catch(() => {});
      }
      for (const prod of starterProducts) {
        await setDoc(doc(this.db, 'products', prod.id), cleanUndefined(prod), { merge: true }).catch(() => {});
      }
    }
  }

  // Table & Floor Plan Delegates
  public addTable(data: { number: string | number; seats?: number; section?: string; zone?: string }) {
    return this.tableOrderService.addTable(data);
  }

  public updateTable(tableId: string, data: Partial<Table>) {
    return this.tableOrderService.updateTable(tableId, data);
  }

  public deleteTable(tableId: string) {
    return this.tableOrderService.deleteTable(tableId);
  }

  public addProductToTableOrder(tableId: string, product: Product, modifiers: OrderModifier[] = [], notes: string = ''): void {
    this.tableOrderService.addOrderItemToTable(tableId, product, modifiers, notes, this.currentEmployee());
  }

  public removeOrderItem(tableId: string, itemId: string): void {
    this.tableOrderService.removeOrderItem(tableId, itemId);
  }

  public updateOrderItemQuantity(tableId: string, itemId: string, delta: number): void {
    this.tableOrderService.updateTableOrderItemQuantity(tableId, itemId, delta);
  }

  public voidOrderItem(tableId: string, itemId: string, reason?: string): void {
    this.tableOrderService.voidTableOrderItem(tableId, itemId, reason);
  }

  public bumpOrderItemStatus(tableId: string, itemId: string) {
    return this.tableOrderService.bumpOrderItemStatus(tableId, itemId);
  }

  public updateOrderNotes(tableId: string, notes: string): void {
    const table = this.tables().find(t => t.id === tableId);
    if (table && table.activeOrder) {
      this.tableOrderService.updateTable(tableId, {
        activeOrder: { ...table.activeOrder, notes }
      });
    }
  }

  public printTableBill(tableId: string): void {
    this.tableOrderService.markTableBillPrinted(tableId);
  }

  public sendOrderToKitchen(tableId: string) {
    return this.tableOrderService.sendOrderToKitchen(tableId);
  }

  public moveOrMergeTable(sourceTableId: string, targetTableId: string) {
    return this.tableOrderService.moveOrMergeTable(sourceTableId, targetTableId, this.currentEmployee());
  }

  // Helper: Resolves the active vault for checkout (Personal -> Store Register -> NO_OPEN_VAULT)
  private async resolveTargetVaultForCheckout(
    currentEmp: Employee,
    targetWaiterVaultId?: string
  ): Promise<WaiterVaultSession> {
    const tenantId = this.tenantContext.currentTenantId();
    const activeVaults = this.activeVaultSessions().filter(
      v => v.status === 'OPEN' && (!tenantId || v.tenantId === tenantId)
    );

    let chosen: WaiterVaultSession | null = null;

    if (targetWaiterVaultId) {
      chosen = activeVaults.find(v => v.id === targetWaiterVaultId) || null;
    }

    if (!chosen) {
      chosen = activeVaults.find(v => v.waiterId === currentEmp.id) || null;
    }

    if (!chosen) {
      const fallback = this.activeVaultSession();
      if (fallback?.status === 'OPEN' && (!tenantId || fallback.tenantId === tenantId)) {
        chosen = fallback;
      }
    }

    if (!chosen && activeVaults.length > 0) {
      chosen = activeVaults[0];
    }

    if (!chosen) {
      throw new Error(
        'NO_OPEN_VAULT: Δεν υπάρχει ανοιχτό ταμείο. Ανοίξτε νέο ταμείο πριν τη χρέωση.'
      );
    }

    console.log('[TEST 2 - VAULT PICKED]', {
      vaultId: chosen.id,
      waiterName: chosen.waiterName,
      cashBefore: chosen.cashCollected,
      cardBefore: chosen.cardCollected
    });

    return chosen;
  }

  // Helper: Persist vault increment with guaranteed tenant/store scope
  private roundCents(value: number): number {
    return Math.round((Number(value) || 0) * 100) / 100;
  }

  private async creditVaultAmount(
    targetVault: WaiterVaultSession | null,
    currentEmp: Employee,
    method: 'CASH' | 'CARD',
    amount: number,
    saleId?: string,
    bucket: 'RETAIL' | 'B2B' = 'RETAIL'
  ): Promise<void> {
    const safeAmount = this.roundCents(amount);

    if (!this.db || !targetVault || safeAmount <= 0 || bucket === 'B2B') {
      console.warn('[VaultCredit SKIPPED]', {
        reason: !this.db
          ? 'NO_DB'
          : !targetVault
          ? 'NO_VAULT'
          : bucket === 'B2B'
          ? 'B2B_OUTSIDE_RETAIL_VAULT'
          : 'AMOUNT_LE_ZERO',
        method,
        amount: safeAmount,
        saleId,
        bucket
      });
      return;
    }

    if (saleId && this.creditedSaleIds.has(saleId)) {
      console.warn('[VaultCredit DEDUPED]', { saleId, vaultId: targetVault.id, amount: safeAmount });
      return;
    }

    if (saleId) {
      this.creditedSaleIds.add(saleId);
    }

    const { tenantId } = this.getActiveTenantAndStore();
    const scopedTenantId = (targetVault.tenantId || currentEmp.tenantId || tenantId).trim();
    const addedCash = method === 'CASH' ? safeAmount : 0;
    const addedCard = method === 'CARD' ? safeAmount : 0;

    const vaultRef = doc(this.db, 'vaults', targetVault.id);
    const payload: Record<string, unknown> = {
      id: targetVault.id,
      tenantId: scopedTenantId,
      storeId: scopedTenantId,
      waiterId: targetVault.waiterId || currentEmp.id,
      waiterName: targetVault.waiterName || currentEmp.name,
      openedAt: targetVault.openedAt || new Date().toISOString(),
      startingFloat: this.roundCents(targetVault.startingFloat ?? 0),
      cashCollected: increment(addedCash),
      cardCollected: increment(addedCard)
    };

    try {
      await setDoc(vaultRef, payload, { merge: true });
    } catch (e) {
      if (saleId) {
        this.creditedSaleIds.delete(saleId);
      }
      console.error('[TEST 4 - FIRESTORE ERROR]', {
        path: vaultRef.path,
        error: e,
        saleId
      });
      throw e;
    }
  }

  // 1. Partial Item Settlement (Connected directly to Vault & Audit Log)
  public async settlePartialItems(
    tableId: string,
    itemIdsToSettle: string[],
    method: 'CASH' | 'CARD'
  ): Promise<{ success: boolean; remainingTotal: number }> {
    const table = this.tables().find(t => t.id === tableId);
    const currentTotal = Number(table?.activeOrder?.grandTotal ?? table?.currentTotal ?? 0);

    const targetVault = await this.requireOpenVaultOrPrompt();
    if (!targetVault) {
      return { success: false, remainingTotal: currentTotal };
    }

    const currentEmp = this.currentEmployee()!;

    return this.tableOrderService.settlePartialItems(
      tableId,
      itemIdsToSettle,
      method,
      currentEmp,
      async (sale: SaleRecord) => {
        await this.creditVaultAmount(targetVault, currentEmp, method, sale.grandTotal || 0, sale.id);

        this.logAudit(
          'PARTIAL_PAYMENT_RECEIVED',
          `Μερική Είσπραξη €${sale.grandTotal.toFixed(2)} (${method}) - Τραπέζι #${sale.tableNumber}`,
          sale.tableNumber
        );
        await this.issueAndPrintFiscalSale(sale);
      },
      { vaultId: targetVault.id, shiftLogId: targetVault.shiftLogId }
    );
  }

  public async requireOpenVaultOrPrompt(
    targetWaiterVaultId?: string
  ): Promise<WaiterVaultSession | null> {
    const emp = this.currentEmployee();
    if (!emp) {
      alert('⚠️ Δεν υπάρχει συνδεδεμένος χρήστης. Παρακαλώ συνδεθείτε.');
      this.logoutEmployee();
      return null;
    }

    const guard = this.ensureOpenVaultForCheckout();
    if (!guard.ok) {
      this.requestOpenVaultModal(
        guard.reason || 'Δεν υπάρχει ανοιχτό ταμείο. Ανοίξτε νέο ταμείο πριν τη χρέωση.'
      );
      return null;
    }

    try {
      return await this.resolveTargetVaultForCheckout(emp, targetWaiterVaultId);
    } catch (err: any) {
      if (String(err?.message || '').includes('NO_OPEN_VAULT')) {
        this.requestOpenVaultModal(
          'Δεν υπάρχει ανοιχτό ταμείο. Ανοίξτε νέο ταμείο πριν τη χρέωση.'
        );
        return null;
      }
      throw err;
    }
  }

  public async creditB2BInvoiceDrawer(
    vault: { id: string; shiftLogId?: string } | null,
    employee: Employee,
    method: 'CASH' | 'CARD',
    amount: number,
    invoiceId: string
  ): Promise<void> {
    return;
  }

  // 1b. Equal Split Amount Settlement (Connected directly to Vault, Sales & Table Balance)
  public async settleEqualSplitAmount(
    tableId: string,
    amountToSettle: number,
    method: 'CASH' | 'CARD'
  ): Promise<{ success: boolean; remainingTotal: number }> {
    const table = this.tables().find(t => t.id === tableId);
    const activeOrder = table?.activeOrder;
    if (!table || !activeOrder) {
      return { success: false, remainingTotal: 0 };
    }

    const currentTotal = Number(activeOrder.grandTotal ?? table.currentTotal ?? 0);

    const targetVault = await this.requireOpenVaultOrPrompt();
    if (!targetVault) {
      return { success: false, remainingTotal: currentTotal };
    }

    const currentEmp = this.currentEmployee()!;
    const settledAmount = this.roundCents(Math.min(currentTotal, Math.max(0, amountToSettle)));
    if (settledAmount <= 0) {
      return { success: false, remainingTotal: currentTotal };
    }

    const remainingTotal = this.roundCents(Math.max(0, currentTotal - settledAmount));
    const { tenantId, storeId } = this.getActiveTenantAndStore();
    const nowIso = new Date().toISOString();

    const activeItems = (activeOrder.items || []).filter(i => i.status !== 'VOIDED');
    const itemsGross = activeItems.reduce(
      (sum, i) => sum + (Number(i.finalItemPrice ?? i.unitPrice ?? 0) * Number(i.quantity || 1)),
      0
    );
    const itemsNet = activeItems.reduce((sum, i) => {
      const gross = Number(i.finalItemPrice ?? i.unitPrice ?? 0) * Number(i.quantity || 1);
      const rate = Number(i.taxRate ?? 13);
      return sum + gross / (1 + rate / 100);
    }, 0);
    const ratio = itemsGross > 0 ? settledAmount / itemsGross : 1;
    const subtotalNet = this.roundCents(itemsNet * ratio);
    const totalTax = this.roundCents(settledAmount - subtotalNet);
    const parsedTableNum = Number(table.number ?? table.tableNumber ?? 0);
    const isTakeaway =
      table.id === 'takeaway-counter' ||
      String(table.id || '').endsWith('takeaway-counter') ||
      String(table.section || '').toUpperCase() === 'TAKEAWAY' ||
      parsedTableNum === 99;

    const saleRecord: SaleRecord = {
      id: `SALE-SPLIT-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      orderId: activeOrder.orderId || `ORDER-${Date.now()}`,
      tenantId: tenantId || currentEmp.tenantId,
      storeId: storeId,
      tableId: table.id,
      tableNumber: Number.isFinite(parsedTableNum) ? parsedTableNum : 0,
      waiterId: currentEmp.id,
      waiterName: currentEmp.name,
      paymentMethod: method,
      subtotalNet,
      totalTax,
      grandTotal: settledAmount,
      timestamp: nowIso,
      items: [],
      ...(targetVault.id ? { vaultId: targetVault.id } : {}),
      ...(targetVault.shiftLogId ? { shiftLogId: targetVault.shiftLogId } : {}),
      serviceType: isTakeaway ? 'TAKEAWAY' : 'DINE_IN',
      mydataInvoiceType: isTakeaway ? '11.1' : '11.2',
      mydataIncomeClassification: isTakeaway ? 'category1_1' : 'category1_3'
    } as SaleRecord;

    try {
      if (this.db) {
        await setDoc(doc(this.db, 'sales', saleRecord.id), cleanUndefined(saleRecord));
        await this.creditVaultAmount(targetVault, currentEmp, method, settledAmount, saleRecord.id);
      }

      if (remainingTotal <= 0.01) {
        if (activeOrder.items) {
          activeOrder.items
            .filter(orderItem => orderItem.status !== 'VOIDED')
            .forEach(orderItem => {
              const matchingProd = this.products().find(p => p.id === orderItem.productId);
              if (matchingProd) {
                this.deductRecipeIngredients(matchingProd, orderItem.quantity);
              }
            });
        }

        // Explicitly clears activeOrder: null and status: 'FREE' in Firestore
        await this.tableOrderService.clearTableWithoutSale(tableId);
      } else {
        const nextPaidSoFar = this.roundCents(
          Number((activeOrder as any).amountPaidSoFar || 0) + settledAmount
        );
        const remRatio = itemsGross > 0 ? remainingTotal / itemsGross : 1;
        const remNet = this.roundCents(itemsNet * remRatio);
        const remTax = this.roundCents(remainingTotal - remNet);

        await this.tableOrderService.updateTable(tableId, {
          currentTotal: remainingTotal,
          activeOrder: {
            ...activeOrder,
            amountPaidSoFar: nextPaidSoFar,
            grandTotal: remainingTotal,
            subtotalNet: remNet,
            totalTax: remTax
          } as any
        });
      }

      this.logAudit(
        'EQUAL_SPLIT_PAYMENT',
        `Εξόφληση Μεριδίου €${settledAmount.toFixed(2)} (${method}) - Τραπέζι #${saleRecord.tableNumber} (Υπόλοιπο: €${remainingTotal.toFixed(2)})`,
        saleRecord.tableNumber
      );

      await this.issueAndPrintFiscalSale(saleRecord);

      return { success: true, remainingTotal };
    } catch (err: any) {
      const msg = String(err?.message || '');
      if (msg.includes('NO_OPEN_VAULT')) {
        this.requestOpenVaultModal('Δεν υπάρχει ανοιχτό ταμείο. Ανοίξτε νέο ταμείο πριν τη χρέωση.');
      } else {
        console.error('Error settling equal split share:', err);
      }
      return { success: false, remainingTotal: currentTotal };
    }
  }

  public ensureOpenVaultForCheckout(): { ok: boolean; reason?: string } {
  const emp = this.currentEmployee();
  if (!emp) {
    return { ok: false, reason: 'Απαιτείται σύνδεση χρήστη πριν την ολοκλήρωση πώλησης.' };
  }

  const tenantId = this.tenantContext.currentTenantId();
  const hasOpenVault = this.activeVaultSessions().some(
    v =>
      v.status === 'OPEN' &&
      v.tenantId === tenantId &&
      (v.waiterId === emp.id || v.waiterName === emp.name)
  );

  if (!hasOpenVault) {
    return {
      ok: false,
      reason: 'Δεν υπάρχει ανοιχτό ταμείο. Ανοίξτε νέο ταμείο πριν τη χρέωση / πώληση.'
    };
  }

  return { ok: true };
}

  // 2. Full Table Settlement (Atomic Increment + Deductions)
  public async settleTablePayment(
    tableId: string,
    paymentMethod: 'CASH' | 'CARD',
    targetWaiterVaultId?: string
  ): Promise<void> {
    const currentEmp = this.currentEmployee();
    console.warn('[CheckoutTrace]', {
  tableId,
  emp: this.currentEmployee()?.id,
  tenantId: this.tenantContext.currentTenantId(),
  vaults: this.activeVaultSessions().map(v => ({ id: v.id, status: v.status, tenantId: v.tenantId, waiterId: v.waiterId }))
});

    if (!currentEmp) {
      alert('⚠️ Δεν υπάρχει συνδεδεμένος χρήστης. Παρακαλώ συνδεθείτε.');
      this.logoutEmployee();
      return;
    }

    const guard = this.ensureOpenVaultForCheckout();
    if (!guard.ok) {
      this.requestOpenVaultModal(guard.reason);
      return;
    }

    const table = this.tables().find(t => t.id === tableId);
    const activeOrder = table?.activeOrder;

    if (activeOrder?.items?.some(item => item.status === 'PENDING')) {
      const unsentCount = activeOrder.items.filter(item => item.status === 'PENDING').length;
      alert(`⚠️ Υπάρχουν ${unsentCount} προϊόντα που δεν έχουν σταλεί στην κουζίνα!`);
      return;
    }

    let targetVault: WaiterVaultSession;
    try {
      targetVault = await this.resolveTargetVaultForCheckout(currentEmp, targetWaiterVaultId);
    } catch (err: any) {
      if (String(err?.message || '').includes('NO_OPEN_VAULT')) {
        this.requestOpenVaultModal('Δεν υπάρχει ανοιχτό ταμείο. Ανοίξτε νέο ταμείο πριν τη χρέωση.');
        return;
      }
      throw err;
    }

    return this.tableOrderService.settleTablePayment(
      tableId,
      paymentMethod,
      currentEmp,
      async (sale) => {
        if (activeOrder?.items) {
          activeOrder.items.forEach(orderItem => {
            const matchingProd = this.products().find(p => p.id === orderItem.productId);
            if (matchingProd) {
              this.deductRecipeIngredients(matchingProd, orderItem.quantity);
            }
          });
        }

        await this.creditVaultAmount(targetVault, currentEmp, paymentMethod, sale.grandTotal || 0, sale.id);

        this.logAudit(
          'PAYMENT_RECEIVED',
          `Εξόφληση €${sale.grandTotal.toFixed(2)} (${paymentMethod}) - Τραπέζι #${sale.tableNumber} [Ταμείο: ${targetVault.waiterName}]`,
          sale.tableNumber
        );
        await this.issueAndPrintFiscalSale(sale);
      },
      { vaultId: targetVault.id, shiftLogId: targetVault.shiftLogId }
    );
  }

  public async clearTableForB2BInvoice(
    tableId: string,
    paymentMethod: 'CASH' | 'CARD' = 'CARD'
  ): Promise<void> {
    const currentEmp = this.currentEmployee();
    if (!currentEmp) {
      alert('⚠️ Δεν υπάρχει συνδεδεμένος χρήστης. Παρακαλώ συνδεθείτε.');
      this.logoutEmployee();
      return;
    }

    const table = this.tables().find(t => t.id === tableId);
    const activeOrder = table?.activeOrder;
    const invoiceTotal = this.roundCents(activeOrder?.grandTotal ?? table?.currentTotal ?? 0);
    const targetVault = await this.resolveTargetVaultForCheckout(currentEmp);

    if (activeOrder?.items) {
      activeOrder.items
        .filter(item => item.status !== 'VOIDED')
        .forEach(orderItem => {
          const matchingProd = this.products().find(p => p.id === orderItem.productId);
          if (matchingProd) {
            this.deductRecipeIngredients(matchingProd, orderItem.quantity);
          }
        });
    }

    if (invoiceTotal > 0) {
      await this.creditVaultAmount(
        targetVault,
        currentEmp,
        paymentMethod,
        invoiceTotal,
        `B2B-${activeOrder?.orderId || tableId}`,
        'B2B'
      );
    }

    await this.tableOrderService.clearTableWithoutSale(tableId);

    this.logAudit(
      'B2B_INVOICE_HANDOFF',
      `Αποστολή στο Maranth Timologio (B2B) €${invoiceTotal.toFixed(2)} (${paymentMethod}) - Τραπέζι #${table?.number || table?.tableNumber || tableId}`,
      Number(table?.number || table?.tableNumber || 0)
    );
  }

  public computeMyDataReportBreakdown(
    sales: ReadonlyArray<Record<string, any>> = this.currentWindowSales() as any[]
  ): MyDataReportBreakdown {
    let totalCash = 0;
    let totalCard = 0;
    let alp11_1Total = 0;
    let alp11_1Count = 0;
    let apy11_2Total = 0;
    let apy11_2Count = 0;

    for (const sale of sales) {
      const gross = Number(sale['grandTotal'] || 0);
      const method = sale['paymentMethod'];

      if (method === 'CASH') {
        totalCash += gross;
      } else if (method === 'CARD') {
        totalCard += gross;
      } else if (method === 'SPLIT') {
        totalCash += Number(sale['cashAmount'] ?? sale['splitCash'] ?? 0);
        totalCard += Number(sale['cardAmount'] ?? sale['splitCard'] ?? 0);
      }

      const explicitType = sale['mydataInvoiceType'];
      const tableNumber = sale['tableNumber'];
      const serviceType = sale['serviceType'];
      const isTakeaway =
        explicitType === '11.1' ||
        serviceType === 'TAKEAWAY' ||
        String(tableNumber || '').toUpperCase() === 'TAKEAWAY' ||
        String(tableNumber || '') === '99';

      if (isTakeaway) {
        alp11_1Total += gross;
        alp11_1Count++;
      } else {
        apy11_2Total += gross;
        apy11_2Count++;
      }
    }

    return {
      totalCash: Number(totalCash.toFixed(2)),
      totalCard: Number(totalCard.toFixed(2)),
      alp11_1Total: Number(alp11_1Total.toFixed(2)),
      alp11_1Count,
      apy11_2Total: Number(apy11_2Total.toFixed(2)),
      apy11_2Count
    };
  }

  public async closeDayAndGenerateZReport(): Promise<
  DailyZReportSnapshot & {
    alp11_1Total?: number;
    apy11_2Total?: number;
    alp11_1Count?: number;
    apy11_2Count?: number;
  }
> {
  const emp = this.currentEmployee();
  const { tenantId } = this.getActiveTenantAndStore();
  const scopedTenantId = (emp?.tenantId || tenantId).trim();
  const vat = this.vatBreakdown();
  const activeWindow = this.currentWindowSales();
  const nowIso = new Date().toISOString();
  const dateDisplay = new Date().toLocaleDateString('el-GR');

  let totalCash = 0;
  let totalCard = 0;
  let alp11_1Total = 0;
  let alp11_1Count = 0;
  let apy11_2Total = 0;
  let apy11_2Count = 0;

  for (const sale of activeWindow) {
    const gross = Number(sale.grandTotal || 0);
    const saleAny = sale as any;

    if (sale.paymentMethod === 'CASH') {
      totalCash += gross;
    } else if (sale.paymentMethod === 'CARD') {
      totalCard += gross;
    } else if (sale.paymentMethod === 'SPLIT') {
      totalCash += Number(saleAny.cashAmount ?? saleAny.splitCash ?? 0);
      totalCard += Number(saleAny.cardAmount ?? saleAny.splitCard ?? 0);
    }

    const explicitType = saleAny.mydataInvoiceType;
    const isTakeaway =
      explicitType === '11.1' ||
      saleAny.serviceType === 'TAKEAWAY' ||
      String(sale.tableNumber || '').toUpperCase() === 'TAKEAWAY' ||
      String(sale.tableNumber || '') === '99';

    if (isTakeaway) {
      alp11_1Total += gross;
      alp11_1Count++;
    } else {
      apy11_2Total += gross;
      apy11_2Count++;
    }
  }

  const myData = this.computeMyDataReportBreakdown(activeWindow);

const snapshot = {
  id: `Z-REPORT-${Date.now()}`,
  tenantId: scopedTenantId,
  storeId: scopedTenantId,
  dateStr: dateDisplay,
  timestamp: nowIso,
  closedByEmployeeId: emp?.id || 'SYSTEM',
  closedByEmployeeName: emp?.name || 'Manager',
  totalCash: myData.totalCash,
  totalCard: myData.totalCard,
  totalGrossRevenue: vat.totalGross,
  net13: vat.net13,
  vat13: vat.vat13,
  net24: vat.net24,
  vat24: vat.vat24,
  totalNetRevenue: vat.totalNet,
  totalVatLiability: vat.totalVat,
  alp11_1Total: myData.alp11_1Total,
  alp11_1Count: myData.alp11_1Count,
  apy11_2Total: myData.apy11_2Total,
  apy11_2Count: myData.apy11_2Count
};

  if (this.db) {
    await setDoc(doc(this.db, 'z_reports', snapshot.id), cleanUndefined(snapshot));
  }

  this.zReports.update(list => {
  const map = new Map(list.map(item => [item.id, item]));
  map.set(snapshot.id, snapshot);
  return Array.from(map.values());
});

  await this.authShiftService.closeAllActiveShifts();
  return snapshot;
}

  // Safe Guarded Reset
  public async resetDatabaseToDefaults(): Promise<void> {
    if (!this.db) return;

    const { tenantId, storeId } = this.getActiveTenantAndStore();

    if (tenantId !== 'coffee-shop-demo') {
      console.error('[Security] Master reset is restricted to demo environments.');
      alert('⛔ Ο ολικός μηδενισμός επιτρέπεται μόνο σε δοκιμαστικό λογαριασμό (Demo).');
      return;
    }

    try {
      const collectionsToWipe = ['tables', 'shifts', 'vaults', 'auditLogs', 'spoilageLogs', 'z_reports', 'sales'];

      for (const colName of collectionsToWipe) {
        const q = query(
          collection(this.db, colName),
          where('tenantId', '==', tenantId),
          where('storeId', '==', storeId)
        );
        const snap = await getDocs(q);
        for (const docSnap of snap.docs) {
          await deleteDoc(doc(this.db, colName, docSnap.id));
        }
      }

      this.workShifts.set([]);
      this.allVaultSessions.set([]);
      this.activeVaultSessions.set([]);
      this.activeWorkShift.set(null);
      this.activeVaultSession.set(null);
      this.auditLogs.set([]);
      this.zReports.set([]);
      this.salesHistory.set([]);

      this.logAudit('MASTER_RESET', '🔥 Μηδενισμός Demo Βάσης');
    } catch (e) {
      console.error('Database reset error:', e);
    }
  }

  // Audit Logging
  public logAudit(action: string, details: string, tableContext?: string | number | any): void {
    const emp = this.currentEmployee();
    const { tenantId } = this.getActiveTenantAndStore();
    const scopedTenantId = (emp?.tenantId || tenantId).trim();

    let resolvedTableNumber: string | number | undefined = undefined;
    if (typeof tableContext === 'string' || typeof tableContext === 'number') {
      resolvedTableNumber = tableContext;
    } else if (tableContext && typeof tableContext === 'object') {
      const idMatch = String(tableContext.id || '').match(/_t(\d+)$/i)?.[1];
      const rawNum = Number(tableContext.tableNumber ?? tableContext.number ?? idMatch);
      resolvedTableNumber =
        Number.isFinite(rawNum) && rawNum > 0
          ? rawNum
          : (tableContext.tableNumber ?? tableContext.number ?? tableContext.id);
    }

    const newLog: AuditLog = {
      id: `AUDIT-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      tenantId: scopedTenantId,
      storeId: scopedTenantId,
      timestamp: new Date().toISOString(),
      employeeId: emp?.id || 'SYSTEM',
      employeeName: emp?.name || 'Σύστημα',
      action,
      tableNumber: resolvedTableNumber,
      details
    };

    this.auditLogs.update(list => [newLog, ...list]);

    if (this.db) {
      setDoc(doc(this.db, 'auditLogs', newLog.id), cleanUndefined(newLog)).catch((err) => {
        console.error('[AuditLog] Failed to persist log:', err);
      });
    }
  }

  private mapEstiasiVatCode(ratePercent: number): number {
    // 1 = 6%, 2 = 13%, 3 = 24%, 4 = 0%
    if (ratePercent === 6) return 1;
    if (ratePercent === 24) return 3;
    if (ratePercent === 0) return 4;
    return 2; // Default 13% for Estiasi
  }

  private printingSaleIds = new Set<string>();

  private async issueAndPrintFiscalSale(sale: SaleRecord): Promise<void> {
    if (sale?.id && this.printingSaleIds.has(sale.id)) {
      console.warn('[FiscalPrint] Skipped duplicate print for sale:', sale.id);
      return;
    }
    if (sale?.id) {
      this.printingSaleIds.add(sale.id);
    }

    try {
      const isTakeaway =
        sale.tableId === 'takeaway-counter' ||
        String(sale.tableId || '').endsWith('takeaway-counter') ||
        Number(sale.tableNumber) === 99;
      const receiptType = isTakeaway ? '11.1' : '11.2';
      const currentMode = this.fiscalMode();
      const isExs2Mode = currentMode === 'FISCAL_EXS2';

      const vatMap = new Map<number, { net: number; vat: number }>();
      const items = (sale.items || [])
        .filter((i: any) => i.status !== 'VOIDED')
        .map((i: any) => {
          const qty = Number(i.quantity || 1);
          const unitGross = Number(i.finalItemPrice ?? i.unitPrice ?? i.price ?? 0);
          const rate = Number(i.taxRate ?? 13);
          const lineGross = unitGross * qty;
          const lineNet = Number((lineGross / (1 + rate / 100)).toFixed(2));
          const lineVat = Number((lineGross - lineNet).toFixed(2));

          const prev = vatMap.get(rate) || { net: 0, vat: 0 };
          vatMap.set(rate, {
            net: Number((prev.net + lineNet).toFixed(2)),
            vat: Number((prev.vat + lineVat).toFixed(2)),
          });

          return {
            name: i.productName || i.name || 'Είδος',
            quantity: qty,
            price: unitGross,
            vatRate: rate,
          };
        });

      const isEqualSplit =
        vatMap.size === 0 ||
        Math.abs(items.reduce((s, x) => s + x.price * x.quantity, 0) - sale.grandTotal) >= 0.05;

      const vatAmounts = !isEqualSplit
        ? Array.from(vatMap.entries()).map(([rate, v]) => ({ rate, net: v.net, vat: v.vat }))
        : [{ rate: 13, net: sale.subtotalNet, vat: sale.totalTax }];

      const effectiveItems =
        !isEqualSplit && items.length > 0
          ? items
          : [{ name: 'Μερίδιο Λογαριασμού', quantity: 1, price: sale.grandTotal, vatRate: 13 }];

      if (isExs2Mode) {
        const bridgeResult = await this.fhmBridge.issueReceipt({
          paymentMethod: sale.paymentMethod === 'CARD' ? 'CARD' : 'CASH',
          totalAmount: Number(sale.grandTotal.toFixed(2)),
          items: effectiveItems.map((item) => ({
            name: item.name,
            quantity: item.quantity,
            price: Number(item.price.toFixed(2)),
            vatRate: this.mapEstiasiVatCode(item.vatRate),
          })),
        });

        if (!bridgeResult.ok) {
          throw new Error(bridgeResult.error || 'Ο φορολογικός μηχανισμός (eXS II) δεν απάντησε.');
        }
      }

      const tx = await this.fiscalSync.processSale({
        localOrderId: sale.id,
        storeCode: sale.storeId || 'coffee-shop-demo',
        timestamp: Date.now(),
        fiscalMode: (isExs2Mode ? 'FISCAL_EXS2' : 'NONE') as any,
        receiptType,
        paymentMethod: sale.paymentMethod,
        totalGross: sale.grandTotal,
        vatAmounts,
        items: effectiveItems,
      });

      if (!isExs2Mode) {
        const rawTableNum = Number(sale.tableNumber);
const parsedFromId = String(sale.tableId || '').match(/_t(\d+)$/i)?.[1];
const resolvedTableNum =
  Number.isFinite(rawTableNum) && rawTableNum > 0
    ? rawTableNum
    : parsedFromId
      ? Number(parsedFromId)
      : null;

const tableLabel = isTakeaway
  ? 'Takeaway #99'
  : resolvedTableNum !== null
    ? `Τραπέζι #${resolvedTableNum}`
    : sale.tableId || 'Ταμείο';
        this.thermalPrinter.printFiscalReceipt(tx, tableLabel, sale.waiterName);
      }
    } finally {
      if (sale?.id) {
        setTimeout(() => this.printingSaleIds.delete(sale.id), 1500);
      }
    }
  }

  private loadInitialFiscalMode(): FiscalMode {
    const storeMode = (this as any).tenantContext?.activeStore?.()?.fiscalMode;
    if (storeMode) return storeMode;

    if (typeof window !== 'undefined') {
      const saved = window.localStorage.getItem('maranth_estiasi_fiscal_mode') as FiscalMode | null;
      if (saved) return saved;
    }
    return 'NONE';
  }

  public setFiscalMode(mode: FiscalMode): void {
    this.fiscalMode.set(mode);
    if (typeof window !== 'undefined') {
      window.localStorage.setItem('maranth_estiasi_fiscal_mode', mode);
    }
  }

  public async ensureTakeawayTableExists(targetStoreId?: string): Promise<Table> {
    const { tenantId, storeId } = this.tableOrderService.getActiveTenantAndStore();
    const resolvedStoreId = targetStoreId?.trim() || storeId;
    const takeawayId = this.tableOrderService.buildCanonicalTableId(resolvedStoreId, '99');

    const existing = this.tables().find(
      (t) =>
        t.tenantId === tenantId &&
        t.storeId === resolvedStoreId &&
        (t.id === takeawayId || t.section === 'TAKEAWAY' || String(t.number) === '99')
    );
    if (existing) return existing;

    const takeawayTable: Table = {
      id: takeawayId,
      tenantId,
      storeId: resolvedStoreId,
      number: '99',
      tableNumber: '99',
      name: '🛍️ Takeaway / Πακέτο',
      zone: 'Takeaway',
      section: 'TAKEAWAY',
      seats: 1,
      capacity: 1,
      status: 'FREE',
      currentTotal: 0
    };

    // Optimistically add to local signal so order-terminal opens immediately
    this.tableOrderService.tables.update((list) => [
      ...list.filter((t) => t.id !== takeawayId),
      takeawayTable
    ]);

    if (this.db) {
      try {
        await setDoc(doc(this.db, 'tables', takeawayId), takeawayTable, { merge: true });
      } catch (err) {
        console.error('[RestaurantPosService] Error creating takeaway table:', err);
      }
    }

    return takeawayTable;
  }

  public async openVault(
  employee: Employee,
  options: OpenVaultOptions = {}
): Promise<WaiterVaultSession> {
  if (!this.db) {
    throw new Error('FIRESTORE_NOT_INITIALIZED');
  }

  const { tenantId: activeTenant } = this.getActiveTenantAndStore();
  const scopedTenantId = (employee.tenantId || activeTenant || '').trim().toLowerCase();
  const scopedStoreId = scopedTenantId; // 1-shop-per-tenant lock; ignore stale employee.storeId
  const waiterId = employee.id;

  if (!scopedTenantId || !scopedStoreId || !waiterId) {
    throw new Error('MISSING_VAULT_SCOPE');
  }

  const lockKey = this.getVaultLockKey(scopedTenantId, scopedStoreId, waiterId);
  const inflight = this.openingVaultPromises.get(lockKey);
  if (inflight) {
    return inflight;
  }

  const task = this.runOpenVaultTransaction(
    this.db,
    employee,
    scopedTenantId,
    scopedStoreId,
    lockKey,
    options
  ).finally(() => {
    this.openingVaultPromises.delete(lockKey);
  });

  this.openingVaultPromises.set(lockKey, task);
  return task;
}

private async runOpenVaultTransaction(
  db: Firestore,
  employee: Employee,
  tenantId: string,
  storeId: string,
  lockKey: string,
  options: OpenVaultOptions
): Promise<WaiterVaultSession> {
  const lockRef = doc(db, 'activeVaultLocks', lockKey);
  const reuseExisting = options.reuseExisting ?? false;

  return runTransaction(db, async (tx) => {
    const lockSnap = await tx.get(lockRef);

    if (lockSnap.exists()) {
      const lockData = lockSnap.data() as { vaultId?: string; status?: VaultLifecycleStatus };
      if (lockData.vaultId) {
        const existingVaultRef = doc(db, 'vaults', lockData.vaultId);
        const existingVaultSnap = await tx.get(existingVaultRef);

        if (existingVaultSnap.exists()) {
          const existingVault = existingVaultSnap.data() as WaiterVaultSession;
          const status = existingVault.status as VaultLifecycleStatus;

          if (status === 'OPEN' || status === 'PAUSED') {
            if (reuseExisting) {
              return existingVault;
            }
            throw new DuplicateActiveVaultError(existingVault.id, status);
          }
        }
      }
    }

    const scopedTenantId = (tenantId || '').trim().toLowerCase();
    const scopedStoreId = scopedTenantId;

    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const vaultId = `VAULT-${employee.id}-${now}`;
    const shiftLogId = options.shiftLogId ?? `SHIFT-${employee.id}-${now}`;
    const startingFloat = Number(options.startingFloat ?? 0);

    const newVault: WaiterVaultSession = {
      id: vaultId,
      shiftLogId,
      tenantId: scopedTenantId,
      storeId: scopedStoreId,
      waiterId: employee.id,
      waiterName: employee.name,
      status: 'OPEN',
      openedAt: nowIso,
      startingFloat,
      cashCollected: 0,
      cardCollected: 0
    };

    const vaultRef = doc(db, 'vaults', vaultId);
    tx.set(vaultRef, cleanUndefined(newVault));
    tx.set(lockRef, {
      vaultId,
      tenantId: scopedTenantId,
      storeId: scopedStoreId,
      waiterId: employee.id,
      status: 'OPEN',
      updatedAt: serverTimestamp()
    });

    return newVault;
  });
}

}