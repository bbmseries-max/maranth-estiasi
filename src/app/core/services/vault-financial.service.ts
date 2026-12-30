// src/app/core/services/vault-financial.service.ts

import {
  DestroyRef,
  EnvironmentInjector,
  Injectable,
  NgZone,
  computed,
  inject,
  runInInjectionContext,
  signal,
} from '@angular/core';
import { 
  Firestore, 
  collection, 
  doc, 
  setDoc, 
  onSnapshot,
  runTransaction,
  Transaction,
  query,
  where,
  Unsubscribe 
} from 'firebase/firestore';
import { TenantContextService } from './tenant-context.service';

// 👈 Central barrel export
import { 
  WaiterVaultSession, 
  DailyZReportSnapshot, 
  SaleRecord, 
  Employee 
} from '../modals';

function cleanUndefined(obj: any): any {
  if (obj === null || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(cleanUndefined);
  const copy: any = {};
  for (const key of Object.keys(obj)) {
    if (obj[key] !== undefined) {
      copy[key] = cleanUndefined(obj[key]);
    }
  }
  return copy;
}

@Injectable({
  providedIn: 'root'
})
export class VaultFinancialService {
  private readonly envInjector = inject(EnvironmentInjector);
  private readonly ngZone = inject(NgZone);
  private readonly destroyRef = inject(DestroyRef);
  private syncEpoch = 0;
  private tenantContext = inject(TenantContextService);
  private db: Firestore | null = null;

  // Lifecycle listeners
  private vaultsUnsub: Unsubscribe | null = null;
  private salesUnsub: Unsubscribe | null = null;
  private zReportsUnsub: Unsubscribe | null = null;

  // Signals
  public allVaultSessions = signal<WaiterVaultSession[]>([]);
  public activeVaultSessions = signal<WaiterVaultSession[]>([]);
  public activeVaultSession = signal<WaiterVaultSession | null>(null);
  public salesHistory = signal<SaleRecord[]>([]);
  public zReports = signal<DailyZReportSnapshot[]>([]);

  // Financial Calculations
  public totalDailyCashInVaults = computed(() => 
    this.allVaultSessions().reduce((acc, v) => acc + (v.cashCollected || 0), 0)
  );

  public totalDailyCardInVaults = computed(() => 
    this.allVaultSessions().reduce((acc, v) => acc + (v.cardCollected || 0), 0)
  );

  public totalDailyStartingFloats = computed(() => 
    this.allVaultSessions().reduce((acc, v) => acc + (v.startingFloat || 0), 0)
  );

  public totalDailyGrossSales = computed(() => {
    return this.salesHistory().reduce((acc, s) => acc + (s.grandTotal || 0), 0);
  });

  public vatBreakdown = computed(() => {
    const totalGross = this.salesHistory().reduce((acc, s) => acc + (s.grandTotal || 0), 0);
    const totalNet = totalGross / 1.13;
    const totalVat = totalGross - totalNet;

    return {
      totalGross: Number(totalGross.toFixed(2)),
      net13: Number(totalNet.toFixed(2)),
      vat13: Number(totalVat.toFixed(2)),
      net24: 0,
      vat24: 0,
      totalNet: Number(totalNet.toFixed(2)),
      totalVat: Number(totalVat.toFixed(2))
    };
  });

  constructor() {
    this.destroyRef.onDestroy(() => this.stopFirestoreSync());
  }

  public stopFirestoreSync(): void {
    this.syncEpoch++;
    this.vaultsUnsub?.();
    this.salesUnsub?.();
    this.zReportsUnsub?.();
    this.vaultsUnsub = null;
    this.salesUnsub = null;
    this.zReportsUnsub = null;
  }

  public initFirestoreSync(
    dbInstance: Firestore | null,
    currentEmpSupplier?: () => Employee | null
  ): void {
    if (!dbInstance) return;
    this.db = dbInstance;

    this.stopFirestoreSync();
    const epoch = ++this.syncEpoch;
    const { tenantId, storeId } = this.getActiveTenantAndStore();

    runInInjectionContext(this.envInjector, () => {
      // 1. Vaults Sync (Store-Scoped)
      const vaultsQuery = query(
        collection(dbInstance, 'vaults'),
        where('tenantId', '==', tenantId),
        where('storeId', '==', storeId)
      );
      this.vaultsUnsub = onSnapshot(
        vaultsQuery,
        (snap) => {
          if (epoch !== this.syncEpoch) return;

          const vaultList: WaiterVaultSession[] = snap.docs.map((docSnap) => {
  const data = docSnap.data() as Omit<WaiterVaultSession, 'id'>;
  return {
    ...data,
    id: docSnap.id,
  };
});
          vaultList.sort(
            (a, b) => new Date(b.openedAt).getTime() - new Date(a.openedAt).getTime()
          );

          const activeOnly = vaultList.filter((v) => v.status === 'OPEN');
          const emp = currentEmpSupplier ? currentEmpSupplier() : null;
          const myActiveVault = emp
            ? activeOnly.find((v) => v.waiterId === emp.id) ?? null
            : null;

          this.ngZone.run(() => {
            this.allVaultSessions.set(vaultList);
            this.activeVaultSessions.set(activeOnly);
            this.activeVaultSession.set(myActiveVault);
          });
        },
        (err) => {
          if (epoch !== this.syncEpoch) return;
          console.error('[VaultFinancialService] vaults onSnapshot error:', err);
        }
      );

      // 2. Sales History Sync (Store-Scoped)
      const salesQuery = query(
        collection(dbInstance, 'sales'),
        where('tenantId', '==', tenantId),
        where('storeId', '==', storeId)
      );
      this.salesUnsub = onSnapshot(
        salesQuery,
        (snap) => {
          if (epoch !== this.syncEpoch) return;
          const sales: SaleRecord[] = snap.docs.map(
            (docSnap) => docSnap.data() as SaleRecord
          );
          sales.sort(
            (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
          );
          this.ngZone.run(() => this.salesHistory.set(sales));
        },
        (err) => {
          if (epoch !== this.syncEpoch) return;
          console.error('[VaultFinancialService] sales onSnapshot error:', err);
        }
      );

      // 3. Z-Reports Sync (Store-Scoped)
      const zReportsQuery = query(
        collection(dbInstance, 'z_reports'),
        where('tenantId', '==', tenantId),
        where('storeId', '==', storeId)
      );
      this.zReportsUnsub = onSnapshot(
        zReportsQuery,
        (snap) => {
          if (epoch !== this.syncEpoch) return;
          const reports: DailyZReportSnapshot[] = snap.docs.map(
            (docSnap) => docSnap.data() as DailyZReportSnapshot
          );
          reports.sort(
            (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
          );
          this.ngZone.run(() => this.zReports.set(reports));
        },
        (err) => {
          if (epoch !== this.syncEpoch) return;
          console.error('[VaultFinancialService] z_reports onSnapshot error:', err);
        }
      );
    });
  }

  private getActiveTenantAndStore(): { tenantId: string; storeId: string } {
  const tenantId = (
    this.tenantContext.currentTenantId?.() ||
    localStorage.getItem('active_tenant_id') ||
    'coffee-shop-demo'
  ).trim();

  // 100% tenant isolation: storeId is always locked to tenantId.
  return { tenantId, storeId: tenantId };
}
  // --- VAULT OPERATIONS ---

  private roundCents(value: number): number {
    return Math.round((Number(value) || 0) * 100) / 100;
  }

  public openWaiterVault(emp: Employee, startingFloat: number = 50): void {
    if (!emp) return;

    const { tenantId } = this.getActiveTenantAndStore();
    const scopedTenantId = (emp.tenantId || tenantId).trim();
    const cleanFloat = this.roundCents(Math.max(0, startingFloat));
    const existingOpenVault = this.activeVaultSessions().find(
      v => v.waiterId === emp.id && v.status === 'OPEN'
    );

    if (existingOpenVault) {
      // Never overwrite an existing open vault's float on resume/re-entry.
      this.activeVaultSession.set(existingOpenVault);
      return;
    }

    const vault: WaiterVaultSession = {
      id: `VAULT-${emp.id}-${Date.now()}`,
      tenantId: scopedTenantId,
      storeId: scopedTenantId,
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
      setDoc(doc(this.db, 'vaults', vault.id), cleanUndefined(vault)).catch(err => {
        console.error('Error opening vault in Firestore:', err);
      });
    }
  }

  public async settleOrderAtomically(params: {
  orderId: string;
  saleDocId: string;
  vaultId: string;
  tableDocId: string;
  paymentMethod: 'CASH' | 'CARD' | 'SPLIT';
  amount: number;
  cashDelta?: number;
  cardDelta?: number;
  isFinalShare: boolean;
  salePayload: Omit<SaleRecord, 'id' | 'tenantId' | 'storeId' | 'paymentMethod'> & {
    paymentMethod: 'CASH' | 'CARD' | 'SPLIT';
  };
}): Promise<{ alreadySettled: boolean }> {
  if (!this.db) {
    throw new Error('Firestore is not initialized.');
  }

  const { tenantId } = this.getActiveTenantAndStore();
  const saleRef = doc(this.db, 'sales', params.saleDocId);
  const vaultRef = doc(this.db, 'vaults', params.vaultId);
  const tableRef = doc(this.db, 'tables', params.tableDocId);

  const cashDelta = this.roundCents(
    params.cashDelta ?? (params.paymentMethod === 'CASH' ? params.amount : 0)
  );
  const cardDelta = this.roundCents(
    params.cardDelta ?? (params.paymentMethod === 'CARD' ? params.amount : 0)
  );

  const db = this.db;
if (!db) {
  throw new Error('Firestore is not initialized.');
}

return runTransaction(db, async (tx: Transaction) => {
  const existingSale = await tx.get(saleRef);
  if (existingSale.exists()) {
    return { alreadySettled: true };
    }

    const vaultSnap = await tx.get(vaultRef);
    if (!vaultSnap.exists() || vaultSnap.data()?.['status'] !== 'OPEN') {
      throw new Error('Vault is missing or not OPEN.');
    }

    const tableSnap = await tx.get(tableRef);
    if (!tableSnap.exists()) {
      throw new Error(`Canonical table missing: ${params.tableDocId}`);
    }

    const currentRemaining = Number(tableSnap.data()?.['remainingBalance'] ?? params.amount);
    const nextRemaining = Math.max(0, this.roundCents(currentRemaining - params.amount));
    const shouldFree = params.isFinalShare || nextRemaining === 0;

    tx.set(
      saleRef,
      cleanUndefined({
        ...params.salePayload,
        id: params.saleDocId,
        orderId: params.orderId,
        tenantId,
        storeId: tenantId,
        vaultId: params.vaultId,
        paymentMethod: params.paymentMethod,
        timestamp: params.salePayload.timestamp || new Date().toISOString(),
      })
    );

    tx.update(vaultRef, {
      cashCollected: this.roundCents(Number(vaultSnap.data()?.['cashCollected'] ?? 0) + cashDelta),
      cardCollected: this.roundCents(Number(vaultSnap.data()?.['cardCollected'] ?? 0) + cardDelta),
    });

    tx.update(tableRef, {
      remainingBalance: nextRemaining,
      status: shouldFree ? 'FREE' : 'OCCUPIED',
      currentTotal: shouldFree ? 0 : nextRemaining,
    });

    return { alreadySettled: false };
  });
}

  public closeWaiterVault(vaultId: string, actualCashCounted: number, notes: string = ''): void {
    const vault = this.allVaultSessions().find(v => v.id === vaultId);
    if (!vault) return;

    const counted = this.roundCents(actualCashCounted);
    const expectedTotalCash = this.roundCents((vault.startingFloat || 0) + (vault.cashCollected || 0));
    const variance = this.roundCents(counted - expectedTotalCash);

    const closedVault: WaiterVaultSession = {
      ...vault,
      status: 'CLOSED',
      closedAt: new Date().toISOString(),
      expectedCash: expectedTotalCash,
      cashHandedOver: counted,
      cashVariance: variance,
      notes
    };

    this.activeVaultSessions.update(list => list.filter(s => s.id !== closedVault.id));
    this.allVaultSessions.update(list => list.map(s => s.id === closedVault.id ? closedVault : s));

    if (this.activeVaultSession()?.id === closedVault.id) {
      this.activeVaultSession.set(null);
    }

    if (this.db) {
      setDoc(doc(this.db, 'vaults', closedVault.id), cleanUndefined(closedVault), { merge: true }).catch(err => {
        console.error('Error closing vault in Firestore:', err);
      });
    }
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
  }

  // --- REPORTING ---

  public generateZReport(closedBy: Employee): DailyZReportSnapshot {
    const vat = this.vatBreakdown();
    const { tenantId} = this.getActiveTenantAndStore();
    const scopedTenantId = (closedBy.tenantId || tenantId).trim();
    const todayStr = new Date().toLocaleDateString('el-GR');

    const snapshot: DailyZReportSnapshot = {
      id: `Z-REPORT-${Date.now()}`,
      tenantId: scopedTenantId,
  storeId: scopedTenantId,
      dateStr: todayStr,
      timestamp: new Date().toISOString(),
      closedByEmployeeId: closedBy.id,
      closedByEmployeeName: closedBy.name,
      totalCash: this.totalDailyCashInVaults(),
      totalCard: this.totalDailyCardInVaults(),
      totalGrossRevenue: vat.totalGross,
      net13: vat.net13,
      vat13: vat.vat13,
      net24: vat.net24,
      vat24: vat.vat24,
      totalNetRevenue: vat.totalNet,
      totalVatLiability: vat.totalVat
    };

    if (this.db) {
      setDoc(doc(this.db, 'z_reports', snapshot.id), cleanUndefined(snapshot)).catch(() => {});
    }

    this.zReports.update(list => [snapshot, ...list]);
    return snapshot;
  }
}