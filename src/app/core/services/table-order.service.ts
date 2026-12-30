// src/app/core/services/table-order.service.ts

import { Injectable, signal, computed, inject, OnDestroy } from '@angular/core';
import {
  Firestore,
  collection,
  doc,
  setDoc,
  deleteDoc,
  onSnapshot,
  query,
  where,
  Timestamp,
  Unsubscribe,
  runTransaction
} from 'firebase/firestore';
import { TenantContextService } from './tenant-context.service';

import {
  Table,
  ActiveOrder,
  TableOrderItem,
  ItemPreparationStatus,
  TableReservationInfo,
  Product,
  OrderModifier,
  SaleRecord,
  ReadyNotification,
  SelectedModifier,
  Employee
} from '../modals';

export interface CartItem {
  product: Product;
  selectedModifiers: SelectedModifier[];
  price: number;
  quantity: number;
}

function safeFirestorePayload(obj: any): any {
  if (obj === null || obj === undefined) return obj;
  if (typeof obj === 'number') return isNaN(obj) ? 0 : obj;
  if (typeof obj !== 'object') return obj;

  if (obj.constructor?.name === 'FieldValue' || obj instanceof Timestamp) {
    return obj;
  }

  if (Array.isArray(obj)) {
    return obj.map(safeFirestorePayload).filter(v => v !== undefined);
  }

  const copy: Record<string, any> = {};
  for (const key of Object.keys(obj)) {
    const val = safeFirestorePayload(obj[key]);
    if (val !== undefined) {
      copy[key] = val;
    }
  }
  return copy;
}

@Injectable({
  providedIn: 'root'
})
export class TableOrderService implements OnDestroy {
  private readonly tenantContext = inject(TenantContextService);
  private db: Firestore | null = null;
  private activeTablesUnsub: Unsubscribe | null = null;
  private subscribedScopeKey: string | null = null;
  private isSeedingDefaults = false;

  public cartItems = signal<CartItem[]>([]);
  public tables = signal<Table[]>([]);
  public activeOrders = signal<ActiveOrder[]>([]);
  public unreadReadyNotifications = signal<ReadyNotification[]>([]);

  private knownItemStatusMap = new Map<string, ItemPreparationStatus>();
  private isInitialTablesSync = true;

  public occupiedTables = computed(() =>
    this.tables().filter(t => {
      const hasActiveItems = Boolean(
        t.activeOrder?.items &&
        t.activeOrder.items.some(i => (i as any).status !== 'VOIDED')
      );
      const isMarkedOccupied = t.status === 'OCCUPIED' || t.status === 'BILL_PRINTED';
      const hasTotal = Number(t.currentTotal || t.activeOrder?.grandTotal || 0) > 0;

      return (isMarkedOccupied || hasActiveItems || hasTotal) && t.status !== 'FREE';
    })
  );

  public totalLiveFloorRevenue = computed(() =>
    Number(
      this.tables().reduce((acc, t) => {
        if (t.status === 'FREE') return acc;
        const items = t.activeOrder?.items || [];
        const paidSoFar = Number((t.activeOrder as any)?.amountPaidSoFar || 0);
        const { itemsGross, grandTotal } = this.computeOrderFinancials(items, paidSoFar);

        const recordedTotal = Number(t.activeOrder?.grandTotal ?? t.currentTotal ?? 0);
        const effectiveTotal = itemsGross > 0
          ? (paidSoFar > 0 ? grandTotal : (recordedTotal > 0 && recordedTotal < itemsGross ? recordedTotal : itemsGross))
          : recordedTotal;

        return acc + (effectiveTotal > 0 ? effectiveTotal : 0);
      }, 0).toFixed(2)
    )
  );

  ngOnDestroy(): void {
    this.stopFirestoreSync();
  }

  public stopFirestoreSync(): void {
    if (this.activeTablesUnsub) {
      this.activeTablesUnsub();
      this.activeTablesUnsub = null;
    }
    this.subscribedScopeKey = null;
  }

  public getActiveTenantAndStore(): { tenantId: string; storeId: string } {
    const tenantId = this.tenantContext.currentTenantId();
    const storeId = this.tenantContext.resolveStoreId(tenantId, this.tenantContext.currentStoreId());
    return { tenantId, storeId };
  }

  public buildCanonicalTableId(storeId: string, identifier: string | number): string {
    const raw = String(identifier).trim().toLowerCase();
    if (raw === '99' || raw.includes('takeaway')) {
      return `${storeId}_takeaway-counter`;
    }
    const safeSlug = raw
      .replace(/[^a-z0-9α-ωάέήίόύώ]+/gi, '-')
      .replace(/^-+|-+$/g, '') || Date.now().toString();
    return `${storeId}_t${safeSlug}`;
  }

  private normalizeTableId(tableId: string, storeId: string): string {
    if (tableId === 'takeaway-counter') {
      return `${storeId}_takeaway-counter`;
    }
    return tableId;
  }

  private sortTables(list: Table[]): Table[] {
    return [...list].sort((a, b) => {
      const valA = String(a.number ?? a.tableNumber ?? '');
      const valB = String(b.number ?? b.tableNumber ?? '');
      return valA.localeCompare(valB, undefined, { numeric: true, sensitivity: 'base' });
    });
  }

  private buildFallbackWaiter(tenantId: string, storeId: string): Employee {
    return {
      id: 'EMP-SYSTEM',
      name: 'Σερβιτόρος',
      pin: '0000',
      role: 'WAITER',
      hourlyRate: 0,
      isActive: true,
      tenantId,
      storeId
    };
  }

  private buildFreedTableRecord(
    table: Partial<Table> | undefined,
    tableId: string,
    tenantId: string,
    storeId: string
  ): { firestorePayload: Record<string, any>; signalPayload: Table } {
    const isTakeaway = tableId.endsWith('takeaway-counter') || table?.section === 'TAKEAWAY';
    const tableIdentifier = table?.number ?? table?.tableNumber ?? (isTakeaway ? '99' : '1');
    const seats = table?.seats || table?.capacity || (isTakeaway ? 1 : 4);

    const firestorePayload = {
      id: tableId,
      number: tableIdentifier,
      tableNumber: tableIdentifier,
      name: table?.name || (isTakeaway ? '🛍️ Takeaway / Πακέτο' : `Τραπέζι ${tableIdentifier}`),
      seats,
      capacity: seats,
      section: table?.section || (isTakeaway ? 'TAKEAWAY' : 'INDOOR'),
      zone: table?.zone || (isTakeaway ? 'Takeaway' : 'Σάλα'),
      tenantId: table?.tenantId || tenantId,
      storeId: table?.storeId || storeId,
      status: 'FREE' as const,
      currentTotal: 0,
      activeOrder: null,
      activeOrderId: null,
      waiterId: null,
      waiterName: null,
      assignedWaiterId: null,
      assignedWaiterName: null,
      reservation: null
    };

    const signalPayload: Table = {
      ...(table as Table),
      ...firestorePayload,
      activeOrder: undefined,
      activeOrderId: undefined,
      waiterId: undefined,
      waiterName: undefined,
      assignedWaiterId: undefined,
      assignedWaiterName: undefined,
      reservation: undefined
    };

    return { firestorePayload, signalPayload };
  }

  public getInitialDefaultTables(tenantId: string, storeId: string): Table[] {
    return [
      { id: this.buildCanonicalTableId(storeId, '1'), tenantId, storeId, number: '1', tableNumber: '1', seats: 4, section: 'INDOOR', zone: 'Σάλα', status: 'FREE', currentTotal: 0 },
      { id: this.buildCanonicalTableId(storeId, '2'), tenantId, storeId, number: '2', tableNumber: '2', seats: 2, section: 'INDOOR', zone: 'Σάλα', status: 'FREE', currentTotal: 0 },
      { id: this.buildCanonicalTableId(storeId, '3'), tenantId, storeId, number: '3', tableNumber: '3', seats: 6, section: 'INDOOR', zone: 'Σάλα', status: 'FREE', currentTotal: 0 },
      { id: this.buildCanonicalTableId(storeId, '4'), tenantId, storeId, number: '4', tableNumber: '4', seats: 4, section: 'OUTDOOR', zone: 'Αυλή', status: 'FREE', currentTotal: 0 },
      { id: this.buildCanonicalTableId(storeId, '5'), tenantId, storeId, number: '5', tableNumber: '5', seats: 4, section: 'OUTDOOR', zone: 'Αυλή', status: 'FREE', currentTotal: 0 },
      { id: this.buildCanonicalTableId(storeId, '6'), tenantId, storeId, number: '6', tableNumber: '6', seats: 2, section: 'BAR', zone: 'Bar', status: 'FREE', currentTotal: 0 },
      { id: this.buildCanonicalTableId(storeId, '99'), tenantId, storeId, number: '99', tableNumber: '99', name: '🛍️ Takeaway / Πακέτο', seats: 1, section: 'TAKEAWAY', zone: 'Takeaway', status: 'FREE', currentTotal: 0 }
    ];
  }

  /**
   * Initializes real-time sync with strict server-side Firestore query constraints
   * and idempotent scope protection.
   */
  public initFirestoreSync(dbInstance: Firestore | null, getCurrentEmployeeFn: () => Employee | null): void {
    if (!dbInstance) return;
    this.db = dbInstance;

    const { tenantId, storeId } = this.getActiveTenantAndStore();
    const scopeKey = `${tenantId}::${storeId}`;

    if (this.activeTablesUnsub && this.subscribedScopeKey === scopeKey) {
      return;
    }

    this.stopFirestoreSync();
    this.subscribedScopeKey = scopeKey;
    this.isInitialTablesSync = true;
    this.knownItemStatusMap.clear();

    const tablesQuery = query(
      collection(this.db, 'tables'),
      where('tenantId', '==', tenantId),
      where('storeId', '==', storeId)
    );

    this.activeTablesUnsub = onSnapshot(tablesQuery, async (snap) => {
      const tableList: Table[] = [];
      const newlyServedItems: { tableId: string; tableNumber: any; zone: string; itemSummary: string }[] = [];
      const extractedActiveOrders: ActiveOrder[] = [];

      snap.forEach(docSnap => {
        const rawTable = docSnap.data() as any;
        const tableId = docSnap.id;

        const hasActiveOrderItems = Boolean(
          rawTable.activeOrder?.items &&
          rawTable.activeOrder.items.some((i: any) => i.status !== 'VOIDED')
        );
        const hasPositiveTotal = Number(rawTable.currentTotal || rawTable.activeOrder?.grandTotal || 0) > 0;
        const isExplicitlyFree = rawTable.status === 'FREE' && !hasActiveOrderItems && !hasPositiveTotal;

        const activeStatus = isExplicitlyFree
          ? 'FREE'
          : (rawTable.status === 'BILL_PRINTED' ? 'BILL_PRINTED' : (rawTable.status === 'RESERVED' ? 'RESERVED' : 'OCCUPIED'));

        const t: Table = {
          ...rawTable,
          id: tableId,
          tenantId: rawTable.tenantId || tenantId,
          storeId: rawTable.storeId || storeId,
          number: rawTable.number ?? rawTable.tableNumber ?? '1',
          tableNumber: rawTable.number ?? rawTable.tableNumber ?? '1',
          status: activeStatus,
          currentTotal: isExplicitlyFree ? 0 : Number(rawTable.currentTotal || rawTable.activeOrder?.grandTotal || 0),
          activeOrder: isExplicitlyFree ? undefined : rawTable.activeOrder,
          activeOrderId: isExplicitlyFree ? undefined : rawTable.activeOrderId,
          waiterId: isExplicitlyFree ? undefined : rawTable.waiterId,
          waiterName: isExplicitlyFree ? undefined : rawTable.waiterName,
          assignedWaiterId: isExplicitlyFree ? undefined : rawTable.assignedWaiterId,
          assignedWaiterName: isExplicitlyFree ? undefined : rawTable.assignedWaiterName,
          reservation: rawTable.reservation || undefined
        };

        tableList.push(t);

        if (t.activeOrder) {
          extractedActiveOrders.push(t.activeOrder);
        }

        if (rawTable.activeOrder?.items) {
          for (const item of rawTable.activeOrder.items) {
            const prevStatus = this.knownItemStatusMap.get(item.id);
            this.knownItemStatusMap.set(item.id, item.status);

            if (!this.isInitialTablesSync && prevStatus && prevStatus !== 'SERVED' && item.status === 'SERVED') {
              newlyServedItems.push({
                tableId,
                tableNumber: rawTable.number ?? rawTable.tableNumber ?? 0,
                zone: rawTable.zone || rawTable.section || 'Σάλα',
                itemSummary: `${item.quantity}x ${item.productName || item.name || 'Προϊόν'}`
              });
            }
          }
        }
      });

      // Soft-provision default table group only when server confirms 0 tables exist for this shop
      if (tableList.length === 0 && this.db && !this.isSeedingDefaults && !snap.metadata.fromCache) {
        this.isSeedingDefaults = true;
        const defaultTables = this.getInitialDefaultTables(tenantId, storeId);
        this.tables.set(defaultTables);

        try {
          await Promise.all(
            defaultTables.map(tbl =>
              setDoc(doc(this.db!, 'tables', tbl.id), safeFirestorePayload(tbl), { merge: true })
            )
          );
        } catch (err) {
          console.error('[TableOrderService] Error seeding default tables:', err);
        } finally {
          this.isSeedingDefaults = false;
        }
      } else if (tableList.length > 0) {
        this.tables.set(this.sortTables(tableList));
      }

      this.activeOrders.set(extractedActiveOrders);

      if (this.isInitialTablesSync) {
        this.isInitialTablesSync = false;
      } else if (newlyServedItems.length > 0 && getCurrentEmployeeFn()) {
        for (const notif of newlyServedItems) {
          this.addReadyNotification(notif);
        }
      }
    }, (err) => console.error(`[Firestore/Security] Tables sync error for ${tenantId}:`, err));
  }

  private addReadyNotification(notif: { tableId: string; tableNumber: any; zone: string; itemSummary: string }): void {
    const { storeId } = this.getActiveTenantAndStore();

    const fullNotif: ReadyNotification = {
      ...notif,
      id: `NOTIF-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
      storeId,
      readyAt: new Date().toLocaleTimeString('el-GR', { hour: '2-digit', minute: '2-digit' })
    };

    this.unreadReadyNotifications.update(list => [fullNotif, ...list]);

    setTimeout(() => {
      this.dismissNotification(fullNotif.id);
    }, 4000);
  }

  public clearAllNotifications(): void {
    this.unreadReadyNotifications.set([]);
  }

  public dismissNotification(idOrIndex: string | number): void {
    this.unreadReadyNotifications.update(list =>
      list.filter((item, index) => item.id !== idOrIndex && index !== idOrIndex)
    );
  }

  public addTable(data: { number: string | number; seats?: number; section?: string; zone?: string }): { success: boolean; message: string; table?: Table } {
    const identifier = String(data.number ?? '').trim();
    if (!identifier) {
      return { success: false, message: 'Παρακαλώ εισάγετε όνομα ή αριθμό τραπεζιού (π.χ. 1, A1, B2).' };
    }

    const { tenantId, storeId } = this.getActiveTenantAndStore();
    const canonicalId = this.buildCanonicalTableId(storeId, identifier);

    const existing = this.tables().find(t =>
      (t.id === canonicalId ||
       String(t.number).toLowerCase() === identifier.toLowerCase() ||
       String(t.tableNumber).toLowerCase() === identifier.toLowerCase()) &&
      !t.id.endsWith('takeaway-counter')
    );

    if (existing) {
      return { success: false, message: `Υπάρχει ήδη τραπέζι με αριθμό/όνομα "${identifier}"!` };
    }

    const seats = Number(data.seats) || 4;
    const section = (data.section || 'INDOOR') as any;

    const newTable: Table = {
      id: canonicalId,
      tenantId,
      storeId,
      number: identifier as any,
      tableNumber: identifier as any,
      name: `Τραπέζι ${identifier}`,
      seats,
      capacity: seats,
      section,
      zone: data.zone || (section === 'OUTDOOR' ? 'Αυλή' : section === 'BAR' ? 'Bar' : 'Σάλα'),
      status: 'FREE',
      currentTotal: 0
    };

    this.tables.set(this.sortTables([...this.tables(), newTable]));

    if (this.db) {
      setDoc(doc(this.db, 'tables', newTable.id), safeFirestorePayload(newTable)).catch(err => console.error(err));
    }

    return { success: true, message: 'Το τραπέζι δημιουργήθηκε επιτυχώς', table: newTable };
  }

  public updateTable(tableId: string, data: Partial<Table>): void {
    const existing = this.tables().find(t => t.id === tableId);
    if (!existing) return;

    const num = data.number ?? data.tableNumber ?? existing.number ?? existing.tableNumber;
    const seats = data.seats ?? data.capacity ?? existing.seats ?? existing.capacity;

    const updatedTable: Table = {
      ...existing,
      ...data,
      number: num,
      tableNumber: num,
      name: data.name || `Τραπέζι ${num}`,
      seats,
      capacity: seats
    };

    this.tables.update(list => list.map(t => t.id === existing.id ? updatedTable : t));

    if (this.db) {
      setDoc(doc(this.db, 'tables', existing.id), safeFirestorePayload(updatedTable), { merge: true }).catch(err => console.error(err));
    }
  }

  public deleteTable(tableId: string): { success: boolean; message: string } {
    const target = this.tables().find(t => t.id === tableId);
    if (!target) return { success: false, message: 'Το τραπέζι δεν βρέθηκε.' };

    if (target.status === 'OCCUPIED' || target.status === 'BILL_PRINTED') {
      return { success: false, message: 'Δεν μπορείτε να διαγράψετε τραπέζι με ενεργή παραγγελία!' };
    }

    this.tables.update(list => list.filter(t => t.id !== target.id));

    if (this.db) {
      deleteDoc(doc(this.db, 'tables', target.id)).catch(err => console.error(err));
    }

    return { success: true, message: 'Το τραπέζι διαγράφηκε επιτυχώς.' };
  }

  public computeOrderFinancials(items: TableOrderItem[], amountPaidSoFar = 0): {
    itemsGross: number;
    grandTotal: number;
    subtotalNet: number;
    totalTax: number;
  } {
    const activeItems = (items || []).filter(i => i.status !== 'VOIDED');
    let itemsGross = 0;
    let rawNet = 0;

    for (const item of activeItems) {
      const unitGross = Number(item.finalItemPrice ?? item.unitPrice ?? 0);
      const qty = Number(item.quantity || 1);
      const rate = Number(item.taxRate ?? 13);
      const lineGross = unitGross * qty;
      itemsGross += lineGross;
      rawNet += lineGross / (1 + rate / 100);
    }

    itemsGross = Number(itemsGross.toFixed(2));
    const paid = Math.max(0, Number(amountPaidSoFar || 0));
    const grandTotal = Number(Math.max(0, itemsGross - paid).toFixed(2));

    const ratio = itemsGross > 0 ? grandTotal / itemsGross : 0;
    const subtotalNet = Number((rawNet * ratio).toFixed(2));
    const totalTax = Number((grandTotal - subtotalNet).toFixed(2));

    return { itemsGross, grandTotal, subtotalNet, totalTax };
  }

  // --- ORDER MANAGEMENT ---
  public addOrderItemToTable(
    tableId: string,
    product: Product,
    modifiers: OrderModifier[] = [],
    notes: string = '',
    waiter?: Employee | null
  ): void {
    const { tenantId, storeId } = this.getActiveTenantAndStore();
    const resolvedTableId = this.normalizeTableId(tableId, storeId);

    let table = this.tables().find(t => t.id === resolvedTableId);
    const isVirtualTakeaway = !table && resolvedTableId.endsWith('takeaway-counter');

    if (isVirtualTakeaway) {
      table = {
        id: resolvedTableId,
        tenantId,
        storeId,
        number: '99',
        tableNumber: '99',
        name: '🛍️ Takeaway / Πακέτο',
        seats: 1,
        capacity: 1,
        section: 'TAKEAWAY',
        zone: 'Takeaway',
        status: 'FREE',
        currentTotal: 0
      };
    }

    if (!table) {
      console.error('[TableOrderService] Table not found for tableId:', resolvedTableId);
      return;
    }

    const actualModifiers = modifiers.length > 0 ? modifiers : ((product as any).selectedModifiers || []);
    const pPrice = Number(product.price) || 0;
    const extraCost = actualModifiers.reduce((acc: number, m: any) => acc + (Number(m.priceExtra || m.price) || 0), 0);
    const finalPrice = Number((pPrice + extraCost).toFixed(2));

    const activeWaiter = waiter || this.buildFallbackWaiter(tenantId, storeId);

    const existingOrder = table.activeOrder || {
      orderId: `ORD-${Date.now()}`,
      openedAt: new Date().toISOString(),
      items: [],
      subtotalNet: 0,
      totalTax: 0,
      grandTotal: 0
    };

    const currentItems = [...(existingOrder.items || [])];
    const getModKey = (mods: OrderModifier[] = []) =>
      mods.map(m => String(m.optionId || m.id || m.name || m.optionName || '')).sort().join('|');

    const incomingModKey = getModKey(actualModifiers);
    const cleanNotes = (notes || '').trim();

    const existingIndex = currentItems.findIndex(i =>
      i.productId === product.id &&
      i.status === 'PENDING' &&
      getModKey(i.modifiers || []) === incomingModKey &&
      (i.itemNotes || '').trim() === cleanNotes
    );

    let updatedItems: TableOrderItem[];

    if (existingIndex > -1) {
      const existing = currentItems[existingIndex];
      const newQty = Number(existing.quantity || 1) + 1;
      updatedItems = currentItems.map((item, idx) =>
        idx === existingIndex ? { ...existing, quantity: newQty } : item
      );
    } else {
      const newItem: TableOrderItem = {
        id: `ITEM-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
        storeId,
        tenantId,
        productId: product.id,
        productName: product.name,
        unitPrice: pPrice,
        quantity: 1,
        taxRate: product.taxRate || 13,
        modifiers: actualModifiers,
        finalItemPrice: finalPrice,
        itemNotes: cleanNotes,
        orderedByWaiterId: activeWaiter.id,
        orderedByWaiterName: activeWaiter.name,
        timestamp: new Date().toISOString(),
        status: 'PENDING'
      };
      updatedItems = [...currentItems, newItem];
    }

    const paidSoFar = Number((existingOrder as any).amountPaidSoFar || 0);
    const { grandTotal, subtotalNet, totalTax } = this.computeOrderFinancials(updatedItems, paidSoFar);

    const updatedT: Table = {
      ...table,
      status: 'OCCUPIED',
      waiterId: activeWaiter.id,
      assignedWaiterId: activeWaiter.id,
      waiterName: activeWaiter.name,
      assignedWaiterName: activeWaiter.name,
      currentTotal: grandTotal,
      activeOrder: { ...existingOrder, items: updatedItems, subtotalNet, totalTax, grandTotal }
    };

    const existsInList = this.tables().some(t => t.id === table!.id);
    this.tables.update(list =>
      existsInList ? list.map(t => t.id === table!.id ? updatedT : t) : [...list, updatedT]
    );

    if (this.db) {
      const payload = safeFirestorePayload(updatedT);
      setDoc(doc(this.db, 'tables', table.id), payload, { merge: true })
        .catch(err => console.error('Firebase Save Error in addOrderItemToTable:', err));
    }
  }

  private async commitUpdatedTableItems(table: Table, updatedItems: TableOrderItem[]): Promise<void> {
    if (!table.activeOrder) return;

    const activeItems = updatedItems.filter(i => i.status !== 'VOIDED');
    const paidSoFar = Number((table.activeOrder as any)?.amountPaidSoFar || 0);

    if (activeItems.length === 0 && paidSoFar <= 0) {
      await this.clearTableWithoutSale(table.id);
      return;
    }

    const { grandTotal, subtotalNet, totalTax } = this.computeOrderFinancials(updatedItems, paidSoFar);
    const updatedTable: Table = {
      ...table,
      currentTotal: grandTotal,
      activeOrder: {
        ...table.activeOrder,
        items: updatedItems,
        subtotalNet,
        totalTax,
        grandTotal
      }
    };

    this.tables.update(list => list.map(t => t.id === table.id ? updatedTable : t));

    if (this.db) {
      try {
        await setDoc(doc(this.db, 'tables', table.id), safeFirestorePayload(updatedTable));
      } catch (e) {
        console.error('[TableOrderService] Failed to save updated items:', e);
      }
    }
  }

  public async updateTableOrderItemQuantity(tableId: string, itemId: string, delta: number): Promise<void> {
    const { storeId } = this.getActiveTenantAndStore();
    const resolvedId = this.normalizeTableId(tableId, storeId);
    const table = this.tables().find(t => t.id === resolvedId);
    if (!table || !table.activeOrder) return;

    const existingItems = table.activeOrder.items;
    const targetItem = existingItems.find(i => i.id === itemId);
    if (!targetItem) return;

    const newQty = Number(targetItem.quantity) + delta;
    let updatedItems: TableOrderItem[];

    if (newQty <= 0) {
      updatedItems = targetItem.status === 'PENDING'
        ? existingItems.filter(i => i.id !== itemId)
        : existingItems.map(i => i.id === itemId ? { ...i, status: 'VOIDED' as ItemPreparationStatus } : i);
    } else {
      updatedItems = existingItems.map(i => i.id === itemId ? { ...i, quantity: newQty } : i);
    }

    await this.commitUpdatedTableItems(table, updatedItems);
  }

  public async removeOrderItem(tableId: string, itemId: string): Promise<void> {
    const { storeId } = this.getActiveTenantAndStore();
    const resolvedId = this.normalizeTableId(tableId, storeId);
    const table = this.tables().find(t => t.id === resolvedId);
    if (!table || !table.activeOrder) return;

    const updatedItems = table.activeOrder.items.filter(item => item.id !== itemId);
    await this.commitUpdatedTableItems(table, updatedItems);
  }

  public async voidTableOrderItem(tableId: string, itemId: string, _reason: string = 'Ακύρωση από σερβιτόρο'): Promise<void> {
    const { storeId } = this.getActiveTenantAndStore();
    const resolvedId = this.normalizeTableId(tableId, storeId);
    const table = this.tables().find(t => t.id === resolvedId);
    if (!table || !table.activeOrder) return;

    const targetItem = table.activeOrder.items.find(i => i.id === itemId);
    if (!targetItem) return;

    const updatedItems = targetItem.status === 'PENDING'
      ? table.activeOrder.items.filter(i => i.id !== itemId)
      : table.activeOrder.items.map(i =>
          i.id === itemId ? { ...i, status: 'VOIDED' as ItemPreparationStatus } : i
        );

    await this.commitUpdatedTableItems(table, updatedItems);
  }

  public sendOrderToKitchen(tableId: string): void {
    const { storeId } = this.getActiveTenantAndStore();
    const resolvedId = this.normalizeTableId(tableId, storeId);
    const table = this.tables().find(t => t.id === resolvedId);
    if (!table || !table.activeOrder) return;

    const updatedItems = table.activeOrder.items.map(i =>
      i.status === 'PENDING' ? { ...i, status: 'SENT_TO_KITCHEN' as const } : i
    );

    const updatedT: Table = {
      ...table,
      status: 'OCCUPIED',
      activeOrder: { ...table.activeOrder, items: updatedItems }
    };
    this.tables.update(list => list.map(t => t.id === table.id ? updatedT : t));

    if (this.db) {
      setDoc(doc(this.db, 'tables', table.id), safeFirestorePayload(updatedT)).catch(e => console.error(e));
    }
  }

  public async updateOrderItemStatus(orderId: string, itemId: string, newStatus: ItemPreparationStatus): Promise<void> {
    const targetTable = this.tables().find(t => t.activeOrder?.orderId === orderId);
    if (!targetTable || !targetTable.activeOrder) return;

    const updatedItems = targetTable.activeOrder.items.map(item =>
      item.id === itemId ? { ...item, status: newStatus } : item
    );

    const updatedTable: Table = {
      ...targetTable,
      activeOrder: {
        ...targetTable.activeOrder,
        items: updatedItems
      }
    };

    this.tables.update(list => list.map(t => t.id === targetTable.id ? updatedTable : t));

    if (this.db) {
      try {
        await setDoc(doc(this.db, 'tables', targetTable.id), safeFirestorePayload(updatedTable), { merge: true });
      } catch (e) {
        console.error(e);
      }
    }
  }

  public bumpOrderItemStatus(tableId: string, itemId: string): void {
    const { storeId } = this.getActiveTenantAndStore();
    const resolvedId = this.normalizeTableId(tableId, storeId);
    const table = this.tables().find(t => t.id === resolvedId);
    if (!table || !table.activeOrder) return;

    const updatedItems = table.activeOrder.items.map(item => {
      if (item.id === itemId) {
        const nextStatus: ItemPreparationStatus = item.status === 'PREPARING' ? 'SERVED' : 'PREPARING';
        return { ...item, status: nextStatus };
      }
      return item;
    });

    const updatedT: Table = { ...table, activeOrder: { ...table.activeOrder, items: updatedItems } };
    this.tables.update(list => list.map(t => t.id === table.id ? updatedT : t));

    if (this.db) {
      setDoc(doc(this.db, 'tables', table.id), safeFirestorePayload(updatedT)).catch(e => console.error(e));
    }
  }

  public async markTableBillPrinted(tableId: string): Promise<void> {
    const { storeId } = this.getActiveTenantAndStore();
    const resolvedId = this.normalizeTableId(tableId, storeId);
    const table = this.tables().find(t => t.id === resolvedId);
    if (!table) return;

    const updatedT: Table = { ...table, status: 'BILL_PRINTED' };
    this.tables.update(list => list.map(t => t.id === table.id ? updatedT : t));

    if (this.db) {
      try {
        await setDoc(doc(this.db, 'tables', table.id), {
          status: 'BILL_PRINTED',
          updatedAt: Timestamp.now()
        }, { merge: true });
      } catch (e) {
        console.error(e);
      }
    }
  }

  private resolveTableNumber(tableId: string, rawNumber: unknown): number {
    const idMatch = String(tableId || '').match(/_t(\d+)$/i)?.[1];
    if (String(rawNumber ?? '').trim() === '99' || String(tableId || '').endsWith('takeaway-counter')) {
      return 99;
    }
    const leadingMatch = String(rawNumber ?? '').match(/^\s*(\d+)/)?.[1];
    const parsed = Number(leadingMatch ?? idMatch ?? NaN);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }

  public async settleTablePayment(
    tableId: string,
    paymentMethod: 'CASH' | 'CARD',
    currentEmp: Employee | null,
    onPaymentSuccessFn?: (saleRecord: SaleRecord) => void | Promise<void>,
    vaultMeta?: { vaultId?: string; shiftLogId?: string }
  ): Promise<void> {
    if (!this.db) return;

    const { tenantId, storeId } = this.getActiveTenantAndStore();
    const resolvedId = this.normalizeTableId(tableId, storeId);
    const waiter = currentEmp || this.buildFallbackWaiter(tenantId, storeId);

    const tableRef = doc(this.db, 'tables', resolvedId);
    let finalizedSaleRecord: SaleRecord | null = null;
    let freedSignalTable: Table | null = null;

    if (!vaultMeta?.vaultId) {
  throw new Error('NO_OPEN_VAULT: Missing vaultMeta.vaultId for table settlement.');
}

    try {
      await runTransaction(this.db, async (transaction) => {
        const tableSnap = await transaction.get(tableRef);

        if (!tableSnap.exists()) {
          throw new Error('NOT_FOUND');
        }

        const tableData = tableSnap.data() as Table;

        if (tableData.status === 'FREE' || !tableData.activeOrder) {
          throw new Error('ALREADY_SETTLED');
        }

        const activeItems = tableData.activeOrder.items || [];
        const unsentItems = activeItems.filter(item => item.status === 'PENDING');
        if (unsentItems.length > 0) {
          throw new Error('UNSENT_ITEMS');
        }

        const paidSoFar = Number((tableData.activeOrder as any)?.amountPaidSoFar || 0);
        const calc = this.computeOrderFinancials(activeItems, paidSoFar);
        const grandTotal = Number(
          (tableData.activeOrder.grandTotal ?? tableData.currentTotal ?? calc.grandTotal).toFixed(2)
        );
        const scopedTenantId = (tenantId || storeId || '').trim();
        const tableIdentifier = tableData.number ?? tableData.tableNumber ?? '1';
        const fiscalMeta = this.resolveMyDataFiscalClassification(tableData);

        finalizedSaleRecord = {
          id: `SALE-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
          tenantId: scopedTenantId,
          storeId: scopedTenantId,
          orderId: tableData.activeOrder.orderId || `ORD-${Date.now()}`,
          tableId: resolvedId,
          tableNumber: this.resolveTableNumber(resolvedId, tableIdentifier),
          waiterId: waiter.id,
          waiterName: waiter.name,
          paymentMethod,
          items: activeItems,
          subtotalNet: calc.subtotalNet,
          totalTax: calc.totalTax,
          grandTotal,
          timestamp: new Date().toISOString(),
          ...(vaultMeta?.vaultId ? { vaultId: vaultMeta.vaultId } : {}),
          ...(vaultMeta?.shiftLogId ? { shiftLogId: vaultMeta.shiftLogId } : {}),
          ...fiscalMeta
        } as SaleRecord;

        const saleRef = doc(this.db!, 'sales', finalizedSaleRecord.id);
        transaction.set(saleRef, safeFirestorePayload(finalizedSaleRecord));

        const { firestorePayload, signalPayload } = this.buildFreedTableRecord(
          tableData,
          resolvedId,
          tenantId,
          storeId
        );
        freedSignalTable = signalPayload;
        transaction.set(tableRef, safeFirestorePayload(firestorePayload));
      });

      if (freedSignalTable) {
        this.tables.update(list => list.map(t => t.id === resolvedId ? freedSignalTable! : t));
      }

      if (finalizedSaleRecord && typeof onPaymentSuccessFn === 'function') {
        const sale = finalizedSaleRecord as SaleRecord;
        console.log('[TEST 1 - SALE]', {
          tableId: resolvedId,
          paymentMethod,
          grandTotal: sale.grandTotal,
          saleId: sale.id
        });
        await onPaymentSuccessFn(sale);
      }
    } catch (err: any) {
      const failedSale = finalizedSaleRecord as SaleRecord | null;
      console.error('[TEST 4 - FIRESTORE ERROR]', {
        code: err?.code,
        message: err?.message,
        resolvedId,
        tenantId,
        storeId,
        saleId: failedSale?.id,
        saleTenantId: failedSale?.tenantId,
        saleStoreId: failedSale?.storeId
      });

      if (err?.message === 'ALREADY_SETTLED') {
        alert('ℹ️ Το τραπέζι έχει ήδη εξοφληθεί ή αποδεσμευτεί από άλλο τερματικό.');
        const existing = this.tables().find(t => t.id === resolvedId);
        const { signalPayload } = this.buildFreedTableRecord(existing, resolvedId, tenantId, storeId);
        this.tables.update(list => list.map(t => t.id === resolvedId ? signalPayload : t));
        return;
      }

      if (err?.message === 'UNSENT_ITEMS') {
        alert('⚠️ Υπάρχουν εκκρεμή προϊόντα που δεν έχουν σταλεί στην κουζίνα! Πατήστε "Αποστολή" πρώτα.');
        throw err;
      }

      console.error('[TableOrderService] Transactional settlement failed:', err);
      alert('Σφάλμα κατά την ολοκλήρωση της συναλλαγής. Παρακαλώ δοκιμάστε ξανά.');
      throw err;
    }
  }

  public async clearTableWithoutSale(tableId: string): Promise<void> {
    if (!tableId) return;

    const { tenantId, storeId } = this.getActiveTenantAndStore();
    const resolvedId = this.normalizeTableId(tableId, storeId);
    const table = this.tables().find(t => t.id === resolvedId);

    const { firestorePayload, signalPayload } = this.buildFreedTableRecord(
      table,
      resolvedId,
      tenantId,
      storeId
    );

    this.tables.update(list => list.map(t => t.id === resolvedId ? signalPayload : t));

    if (this.db) {
      try {
        await setDoc(doc(this.db, 'tables', resolvedId), safeFirestorePayload(firestorePayload));
      } catch (err) {
        console.error('[TableOrderService] Error clearing table without sale:', err);
      }
    }
  }

  public async reserveTable(tableId: string, info: TableReservationInfo): Promise<void> {
    const table = this.tables().find(t => t.id === tableId);
    if (!table) return;

    const updated: Table = {
      ...table,
      status: 'RESERVED',
      reservation: info
    };

    this.tables.update(list => list.map(t => t.id === table.id ? updated : t));

    if (this.db) {
      await setDoc(doc(this.db, 'tables', table.id), safeFirestorePayload(updated), { merge: true });
    }
  }

  public async cancelReservation(tableId: string): Promise<void> {
    const table = this.tables().find(t => t.id === tableId);
    if (!table) return;

    const updated: Table = {
      ...table,
      status: 'FREE',
      reservation: undefined
    };

    this.tables.update(list => list.map(t => t.id === table.id ? updated : t));

    if (this.db) {
      await setDoc(doc(this.db, 'tables', table.id), {
        status: 'FREE',
        reservation: null
      }, { merge: true });
    }
  }

  public async moveOrMergeTable(
    sourceTableId: string,
    targetTableId: string,
    currentEmp?: Employee | null
  ): Promise<{ success: boolean; message: string }> {
    const allTables = this.tables();
    const source = allTables.find(t => t.id === sourceTableId);
    const target = allTables.find(t => t.id === targetTableId);

    if (!source || !target || !source.activeOrder) {
      return { success: false, message: 'Μη έγκυρο τραπέζι πηγής ή προορισμού.' };
    }

    if (source.tenantId !== target.tenantId || source.storeId !== target.storeId) {
      return { success: false, message: 'Απαγορεύεται η συγχώνευση τραπεζιών διαφορετικών καταστημάτων.' };
    }

    const sourceItems = source.activeOrder.items || [];
    if (sourceItems.length === 0) {
      return { success: false, message: 'Το αρχικό τραπέζι δεν έχει ενεργά προϊόντα.' };
    }

    const existingTargetItems = target.activeOrder?.items || [];
    const mergedItems = [...existingTargetItems, ...sourceItems];

    const combinedPaidSoFar =
      Number((target.activeOrder as any)?.amountPaidSoFar || 0) +
      Number((source.activeOrder as any)?.amountPaidSoFar || 0);
    const { grandTotal, subtotalNet, totalTax } = this.computeOrderFinancials(mergedItems, combinedPaidSoFar);

    const baseActiveOrder = target.activeOrder || source.activeOrder!;
    const targetTableNum = target.number ?? target.tableNumber ?? target.id;
    const sourceTableNum = source.number ?? source.tableNumber ?? source.id;

    const updatedTargetTable: Table = {
      ...target,
      status: 'OCCUPIED',
      currentTotal: grandTotal,
      assignedWaiterName: target.assignedWaiterName || source.assignedWaiterName || currentEmp?.name,
      activeOrder: {
        ...baseActiveOrder,
        orderId: baseActiveOrder.orderId || `ord_${Date.now()}`,
        openedAt: baseActiveOrder.openedAt || new Date().toISOString(),
        tableId: targetTableId,
        tableNumber: targetTableNum,
        items: mergedItems,
        subtotalNet,
        totalTax,
        grandTotal,
        amountPaidSoFar: combinedPaidSoFar,
        status: 'OPEN'
      } as any
    };

    const { tenantId, storeId } = this.getActiveTenantAndStore();
    const { firestorePayload: freedSourceFirestore, signalPayload: freedSourceSignal } =
      this.buildFreedTableRecord(source, sourceTableId, tenantId, storeId);

    this.tables.update(list =>
      list.map(tbl => {
        if (tbl.id === sourceTableId) return freedSourceSignal;
        if (tbl.id === targetTableId) return updatedTargetTable;
        return tbl;
      })
    );

    if (this.db) {
      try {
        await Promise.all([
          setDoc(doc(this.db, 'tables', sourceTableId), safeFirestorePayload(freedSourceFirestore), { merge: false }),
          setDoc(doc(this.db, 'tables', targetTableId), safeFirestorePayload(updatedTargetTable), { merge: true })
        ]);
      } catch (err) {
        console.error('Error persisting table move/merge to Firestore:', err);
      }
    }

    return {
      success: true,
      message: `Επιτυχής μεταφορά από #${sourceTableNum} στο #${targetTableNum}`
    };
  }

  public async settlePartialItems(
    tableId: string,
    itemIdsToSettle: string[],
    method: 'CASH' | 'CARD',
    currentEmp: Employee | null = null,
    onPaymentSuccessFn?: (saleRecord: SaleRecord) => void | Promise<void>,
    vaultMeta?: { vaultId?: string; shiftLogId?: string }
  ): Promise<{ success: boolean; remainingTotal: number }> {
    const { tenantId, storeId } = this.getActiveTenantAndStore();
    const resolvedId = this.normalizeTableId(tableId, storeId);
    const table = this.tables().find(t => t.id === resolvedId);
    if (!table || !table.activeOrder) return { success: false, remainingTotal: 0 };

    const allItems = table.activeOrder.items || [];
    const itemsToPay = allItems.filter(i => itemIdsToSettle.includes(i.id) && i.status !== 'VOIDED');
    const remainingItems = allItems.filter(i => !itemIdsToSettle.includes(i.id));

    if (itemsToPay.length === 0) {
      return { success: false, remainingTotal: Number(table.currentTotal || 0) };
    }

    const scopedTenantId = (tenantId || storeId || '').trim();
    const tableIdentifier = table.number ?? table.tableNumber ?? '1';
    const fiscalMeta = this.resolveMyDataFiscalClassification(table);
    const paidCalc = this.computeOrderFinancials(itemsToPay, 0);

    const partialSaleRecord: SaleRecord = {
      id: `SALE-PARTIAL-${Date.now()}`,
     tenantId: scopedTenantId,
     storeId: scopedTenantId,
     orderId: table.activeOrder.orderId,
     tableId: resolvedId,
      tableNumber: Number(tableIdentifier) || 0,
      waiterId: currentEmp?.id || 'EMP-SYSTEM',
      waiterName: currentEmp?.name || 'Σερβιτόρος',
      paymentMethod: method,
      items: itemsToPay,
      subtotalNet: paidCalc.subtotalNet,
      totalTax: paidCalc.totalTax,
      grandTotal: paidCalc.grandTotal,
      timestamp: new Date().toISOString(),
      ...(vaultMeta?.vaultId ? { vaultId: vaultMeta.vaultId } : {}),
      ...(vaultMeta?.shiftLogId ? { shiftLogId: vaultMeta.shiftLogId } : {}),
      ...fiscalMeta
    } as SaleRecord;

    if (this.db) {
      try {
        await setDoc(doc(this.db, 'sales', partialSaleRecord.id), safeFirestorePayload(partialSaleRecord));
      } catch (e) {
        console.error('Error logging partial sale record:', e);
      }
    }

    if (typeof onPaymentSuccessFn === 'function') {
      await onPaymentSuccessFn(partialSaleRecord);
    }

    if (remainingItems.length === 0 || remainingItems.every(i => i.status === 'VOIDED')) {
      const { firestorePayload, signalPayload } = this.buildFreedTableRecord(
        table,
        resolvedId,
        tenantId,
        storeId
      );

      this.tables.update(list => list.map(t => t.id === resolvedId ? signalPayload : t));

      if (this.db) {
        await setDoc(doc(this.db, 'tables', resolvedId), safeFirestorePayload(firestorePayload));
      }

      return { success: true, remainingTotal: 0 };
    }

    const paidSoFar = Number((table.activeOrder as any)?.amountPaidSoFar || 0);
    const remainingCalc = this.computeOrderFinancials(remainingItems, paidSoFar);

    const updatedTable: Table = {
      ...table,
      currentTotal: remainingCalc.grandTotal,
      activeOrder: {
        ...table.activeOrder,
        items: remainingItems,
        subtotalNet: remainingCalc.subtotalNet,
        totalTax: remainingCalc.totalTax,
        grandTotal: remainingCalc.grandTotal
      } as any
    };

    this.tables.update(list => list.map(t => t.id === resolvedId ? updatedTable : t));

    if (this.db) {
      try {
        await setDoc(doc(this.db, 'tables', resolvedId), safeFirestorePayload(updatedTable));
      } catch (e) {
        console.error('Error updating remaining items on table:', e);
      }
    }

    return { success: true, remainingTotal: remainingCalc.grandTotal };
  }

  private resolveMyDataFiscalClassification(table: Partial<Table>): {
    serviceType: 'TAKEAWAY' | 'DINE_IN';
    mydataInvoiceType: '11.1' | '11.2';
    mydataIncomeClassification: 'category1_1' | 'category1_3';
  } {
    const isTakeaway =
      String(table.section || '').toUpperCase() === 'TAKEAWAY' ||
      String(table.zone || '').toLowerCase().includes('takeaway') ||
      String(table.id || '').toLowerCase().includes('takeaway') ||
      String(table.number ?? table.tableNumber ?? '') === '99';

    if (isTakeaway) {
      return {
        serviceType: 'TAKEAWAY',
        mydataInvoiceType: '11.1',
        mydataIncomeClassification: 'category1_1'
      };
    }

    return {
      serviceType: 'DINE_IN',
      mydataInvoiceType: '11.2',
      mydataIncomeClassification: 'category1_3'
    };
  }
}