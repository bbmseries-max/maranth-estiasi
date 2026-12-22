import { Injectable, signal, computed, inject } from '@angular/core';
import { Router } from '@angular/router';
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

function normalizeKey(val?: string | null): string {
  if (!val) return '';
  return String(val).trim().toLowerCase().replace(/[\s_-]+/g, '');
}

function safeFirestorePayload(obj: any): any {
  if (obj === null || obj === undefined) return obj;
  if (typeof obj === 'number') return isNaN(obj) ? 0 : obj;
  if (typeof obj !== 'object') return obj;
  
  if (obj && typeof obj === 'object' && obj.constructor?.name === 'FieldValue') {
    return obj;
  }
  
  if (Array.isArray(obj)) return obj.map(safeFirestorePayload).filter(v => v !== undefined);
  
  const copy: any = {};
  for (const key of Object.keys(obj)) {
    const val = safeFirestorePayload(obj[key]);
    if (val !== undefined) {
      copy[key] = val;
    }
  }
  return copy;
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
  return copy;
}

@Injectable({
  providedIn: 'root'
})
export class TableOrderService {
  private tenantContext = inject(TenantContextService);
  private router = inject(Router);
  private db: Firestore | null = null;
  private activeTablesUnsub: Unsubscribe | null = null;

  public cartItems = signal<CartItem[]>([]);

  // Signals
  public tables = signal<Table[]>([]);
  public activeOrders = signal<ActiveOrder[]>([]);
  public unreadReadyNotifications = signal<ReadyNotification[]>([]);

  // Internal Tracking Maps
  private knownItemStatusMap = new Map<string, ItemPreparationStatus>();
  private isInitialTablesSync = true;

  // Occupied Tables Computation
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

  // Live Floor Revenue Computation
  public totalLiveFloorRevenue = computed(() => 
    this.tables().reduce((acc, t) => {
      const items = t.activeOrder?.items || [];
      const calculatedItemsTotal = items
        .filter(i => (i as any).status !== 'VOIDED')
        .reduce((sum, i) => {
          const itemPrice = Number(i.finalItemPrice || (i as any).unitPrice || (i as any).price || 0);
          const qty = Number(i.quantity || 1);
          return sum + (itemPrice * qty);
        }, 0);

      const orderTotal = calculatedItemsTotal > 0 
        ? calculatedItemsTotal 
        : Number(t.activeOrder?.grandTotal || t.currentTotal || 0);

      const hasItems = items.length > 0;
      const isOccupied = t.status === 'OCCUPIED' || t.status === 'BILL_PRINTED' || hasItems || orderTotal > 0;

      return acc + (isOccupied && t.status !== 'FREE' ? orderTotal : 0);
    }, 0)
  );

  public getActiveTenantAndStore(): { tenantId: string; storeId: string } {
    return {
      tenantId: this.tenantContext.currentTenantId(),
      storeId: this.tenantContext.currentStoreId()
    };
  }

  public getInitialDefaultTables(tenantId: string, storeId: string): Table[] {
    return [
      { id: `${storeId}_t1`, tenantId, storeId, number: '1', tableNumber: '1', seats: 4, section: 'INDOOR', zone: 'Σάλα', status: 'FREE', currentTotal: 0 },
      { id: `${storeId}_t2`, tenantId, storeId, number: '2', tableNumber: '2', seats: 2, section: 'INDOOR', zone: 'Σάλα', status: 'FREE', currentTotal: 0 },
      { id: `${storeId}_t3`, tenantId, storeId, number: '3', tableNumber: '3', seats: 6, section: 'INDOOR', zone: 'Σάλα', status: 'FREE', currentTotal: 0 },
      { id: `${storeId}_t4`, tenantId, storeId, number: '4', tableNumber: '4', seats: 4, section: 'OUTDOOR', zone: 'Αυλή', status: 'FREE', currentTotal: 0 },
      { id: `${storeId}_t5`, tenantId, storeId, number: '5', tableNumber: '5', seats: 4, section: 'OUTDOOR', zone: 'Αυλή', status: 'FREE', currentTotal: 0 },
      { id: `${storeId}_t6`, tenantId, storeId, number: '6', tableNumber: '6', seats: 2, section: 'BAR', zone: 'Bar', status: 'FREE', currentTotal: 0 },
      { id: `${storeId}_takeaway-counter`, tenantId, storeId, number: '99', tableNumber: '99', seats: 1, section: 'TAKEAWAY', zone: 'Takeaway', status: 'FREE', currentTotal: 0 }
    ];
  }

  /**
   * Initializes real-time sync with STRICT server-side Firestore query constraints
   */
  public initFirestoreSync(dbInstance: Firestore | null, getCurrentEmployeeFn: () => Employee | null): void {
    if (!dbInstance) return;
    this.db = dbInstance;

    if (this.activeTablesUnsub) {
      this.activeTablesUnsub();
      this.activeTablesUnsub = null;
    }

    const { tenantId, storeId } = this.getActiveTenantAndStore();

    // STRICT SERVER-SIDE QUERY: Only fetch tables belonging to this tenant and store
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
          rawTable.activeOrder.items.length > 0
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

        if (rawTable.activeOrder && rawTable.activeOrder.items) {
          for (const item of rawTable.activeOrder.items) {
            const prevStatus = this.knownItemStatusMap.get(item.id);
            this.knownItemStatusMap.set(item.id, item.status);

            if (!this.isInitialTablesSync && prevStatus && prevStatus !== 'SERVED' && item.status === 'SERVED') {
              newlyServedItems.push({
                tableId: rawTable.id,
                tableNumber: rawTable.number ?? rawTable.tableNumber ?? 0,
                zone: rawTable.zone || rawTable.section || 'Σάλα',
                itemSummary: `${item.quantity}x ${item.productName || item.name || 'Προϊόν'}`
              });
            }
          }
        }
      });

      // 🛡️ AFTER loop completes: Check if this store has 0 tables in Firestore
      if (tableList.length === 0 && this.db) {
        const defaultTables = this.getInitialDefaultTables(tenantId, storeId);
        
        // 1. Immediately display the local default tables in the signal
        this.tables.set(defaultTables);

        // 2. Commit all documents in parallel
        try {
          await Promise.all(
            defaultTables.map(tbl => 
              setDoc(doc(this.db!, 'tables', tbl.id), safeFirestorePayload(tbl), { merge: true })
            )
          );
        } catch (err) {
          console.error('[TableOrderService] Error seeding default tables:', err);
        }
      } else {
        tableList.sort((a, b) => {
          const valA = String(a.number ?? a.tableNumber ?? '');
          const valB = String(b.number ?? b.tableNumber ?? '');
          return valA.localeCompare(valB, undefined, { numeric: true, sensitivity: 'base' });
        });

        this.tables.set(tableList);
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

  // Add Table
  public addTable(data: { number: string | number; seats?: number; section?: string; zone?: string }): { success: boolean; message: string; table?: Table } {
    const identifier = String(data.number ?? '').trim();
    if (!identifier) {
      return { success: false, message: 'Παρακαλώ εισάγετε όνομα ή αριθμό τραπεζιού (π.χ. 1, A1, B2).' };
    }

    const existing = this.tables().find(t => 
      (String(t.number).toLowerCase() === identifier.toLowerCase() || 
       String(t.tableNumber).toLowerCase() === identifier.toLowerCase()) && 
      t.id !== 'takeaway-counter'
    );
    
    if (existing) {
      return { success: false, message: `Υπάρχει ήδη τραπέζι με αριθμό/όνομα "${identifier}"!` };
    }

    const { tenantId, storeId } = this.getActiveTenantAndStore();

    const newTable: Table = {
      id: `t_${storeId}_${Date.now()}`,
      tenantId,
      storeId,
      number: identifier as any,
      tableNumber: identifier as any,
      name: `Τραπέζι ${identifier}`,
      seats: Number(data.seats) || 4,
      capacity: Number(data.seats) || 4,
      section: (data.section || 'INDOOR') as any,
      zone: data.zone || (data.section === 'OUTDOOR' ? 'Αυλή' : data.section === 'BAR' ? 'Bar' : 'Σάλα'),
      status: 'FREE',
      currentTotal: 0
    };

    const updated = [...this.tables(), newTable].sort((a, b) => {
      const valA = String(a.number ?? a.tableNumber ?? '');
      const valB = String(b.number ?? b.tableNumber ?? '');
      return valA.localeCompare(valB, undefined, { numeric: true, sensitivity: 'base' });
    });
    this.tables.set(updated);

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
      seats: seats,
      capacity: seats
    };

    const updatedList = this.tables().map(t => t.id === existing.id ? updatedTable : t);
    this.tables.set(updatedList);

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

    const updated = this.tables().filter(t => t.id !== target.id);
    this.tables.set(updated);

    if (this.db) {
      deleteDoc(doc(this.db, 'tables', target.id)).catch(err => console.error(err));
    }

    return { success: true, message: 'Το τραπέζι διαγράφηκε επιτυχώς.' };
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

    let table = this.tables().find(t => t.id === tableId);
    const isVirtualTakeaway = !table && (tableId === 'takeaway-counter' || tableId.endsWith('takeaway-counter'));

    if (isVirtualTakeaway) {
      table = {
        id: tableId,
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
      console.error('[TableOrderService] Table not found for tableId:', tableId);
      return;
    }

    const actualModifiers = modifiers.length > 0 ? modifiers : ((product as any).selectedModifiers || []);
    const pPrice = Number(product.price) || 0;
    const extraCost = actualModifiers.reduce((acc: number, m: any) => acc + (Number(m.priceExtra || m.price) || 0), 0);
    const finalPrice = Number((pPrice + extraCost).toFixed(2));

    const fallbackWaiter: Employee = {
      id: 'EMP-SYSTEM',
      name: 'Σερβιτόρος',
      pin: '0000',
      role: 'WAITER',
      hourlyRate: 0,
      isActive: true,
      tenantId,
      storeId
    };

    const activeWaiter = waiter || fallbackWaiter;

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
      const updatedExisting: TableOrderItem = {
        ...existing,
        quantity: newQty
      };
      updatedItems = currentItems.map((item, idx) => idx === existingIndex ? updatedExisting : item);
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

    const activeItems = updatedItems.filter(i => i.status !== 'VOIDED');
    const grandTotal = Number(activeItems.reduce((acc, i) => acc + (Number(i.finalItemPrice) * Number(i.quantity)), 0).toFixed(2));
    const subtotalNet = Number((grandTotal / 1.13).toFixed(2));
    const totalTax = Number((grandTotal - subtotalNet).toFixed(2));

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
    const updatedTables = existsInList
      ? this.tables().map(t => t.id === table!.id ? updatedT : t)
      : [...this.tables(), updatedT];

    this.tables.set(updatedTables);

    if (this.db) {
      setDoc(doc(this.db, 'tables', table.id), safeFirestorePayload(updatedT))
        .catch(err => console.error('Firebase Save Error in addOrderItemToTable:', err));
    }
  }

  public async updateTableOrderItemQuantity(tableId: string, itemId: string, delta: number): Promise<void> {
    const table = this.tables().find(t => t.id === tableId);
    if (!table || !table.activeOrder) return;

    const existingItems = table.activeOrder.items;
    const targetItem = existingItems.find(i => i.id === itemId);
    if (!targetItem) return;

    const newQty = Number(targetItem.quantity) + delta;

    let updatedItems: TableOrderItem[];
    if (newQty <= 0) {
      if (targetItem.status === 'PENDING') {
        updatedItems = existingItems.filter(i => i.id !== itemId);
      } else {
        updatedItems = existingItems.map(i => i.id === itemId ? { ...i, status: 'VOIDED' as ItemPreparationStatus } : i);
      }
    } else {
      updatedItems = existingItems.map(i => i.id === itemId ? { ...i, quantity: newQty } : i);
    }

    const activeItems = updatedItems.filter(i => i.status !== 'VOIDED');
    const grandTotal = Number(activeItems.reduce((acc, i) => acc + (Number(i.finalItemPrice) * Number(i.quantity)), 0).toFixed(2));
    const subtotalNet = Number((grandTotal / 1.13).toFixed(2));
    const totalTax = Number((grandTotal - subtotalNet).toFixed(2));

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

    const updatedTables = this.tables().map(t => t.id === table.id ? updatedTable : t);
    this.tables.set(updatedTables);

    if (this.db) {
      try {
        await setDoc(doc(this.db, 'tables', table.id), safeFirestorePayload(updatedTable));
      } catch (e) { console.error('Save Error updateTableOrderItemQuantity:', e); }
    }
  }

  public removeOrderItem(tableId: string, itemId: string): void {
    const table = this.tables().find(t => t.id === tableId);
    if (!table || !table.activeOrder) return;

    const updatedItems = table.activeOrder.items.filter(item => item.id !== itemId);
    const activeItems = updatedItems.filter(i => i.status !== 'VOIDED');
    const grandTotal = Number(activeItems.reduce((acc, i) => acc + (Number(i.finalItemPrice) * Number(i.quantity)), 0).toFixed(2));
    const subtotalNet = Number((grandTotal / 1.13).toFixed(2));
    const totalTax = Number((grandTotal - subtotalNet).toFixed(2));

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

    const updatedTables = this.tables().map(t => t.id === table.id ? updatedTable : t);
    this.tables.set(updatedTables);

    if (this.db) {
      setDoc(doc(this.db, 'tables', table.id), safeFirestorePayload(updatedTable)).catch(e => console.error(e));
    }
  }

  public async voidTableOrderItem(tableId: string, itemId: string, reason: string = 'Ακύρωση από σερβιτόρο'): Promise<void> {
    const table = this.tables().find(t => t.id === tableId);
    if (!table || !table.activeOrder) return;

    const targetItem = table.activeOrder.items.find(i => i.id === itemId);
    if (!targetItem) return;

    let updatedItems: TableOrderItem[];
    if (targetItem.status === 'PENDING') {
      updatedItems = table.activeOrder.items.filter(i => i.id !== itemId);
    } else {
      updatedItems = table.activeOrder.items.map(i => 
        i.id === itemId ? { ...i, status: 'VOIDED' as ItemPreparationStatus } : i
      );
    }

    const activeItems = updatedItems.filter(i => i.status !== 'VOIDED');
    const grandTotal = Number(activeItems.reduce((acc, i) => acc + (Number(i.finalItemPrice) * Number(i.quantity)), 0).toFixed(2));
    const subtotalNet = Number((grandTotal / 1.13).toFixed(2));
    const totalTax = Number((grandTotal - subtotalNet).toFixed(2));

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

    const updatedTables = this.tables().map(t => t.id === table.id ? updatedTable : t);
    this.tables.set(updatedTables);

    if (this.db) {
      try {
        await setDoc(doc(this.db, 'tables', table.id), safeFirestorePayload(updatedTable));
      } catch (e) { console.error('Save Error voidTableOrderItem:', e); }
    }
  }

  public sendOrderToKitchen(tableId: string): void {
    const table = this.tables().find(t => t.id === tableId);
    if (!table || !table.activeOrder) return;

    const updatedItems = table.activeOrder.items.map(i => 
      i.status === 'PENDING' ? { ...i, status: 'SENT_TO_KITCHEN' as const } : i
    );

    const updatedT: Table = { ...table, status: 'OCCUPIED', activeOrder: { ...table.activeOrder, items: updatedItems } };
    const updatedTables = this.tables().map(t => t.id === table.id ? updatedT : t);
    this.tables.set(updatedTables);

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

    const updatedTables = this.tables().map(t => t.id === targetTable.id ? updatedTable : t);
    this.tables.set(updatedTables);

    if (this.db) {
      try {
        await setDoc(doc(this.db, 'tables', targetTable.id), safeFirestorePayload(updatedTable), { merge: true });
      } catch (e) { console.error(e); }
    }
  }

  public bumpOrderItemStatus(tableId: string, itemId: string): void {
    const table = this.tables().find(t => t.id === tableId);
    if (!table || !table.activeOrder) return;

    const updatedItems = table.activeOrder.items.map(item => {
      if (item.id === itemId) {
        let nextStatus: ItemPreparationStatus = 'PREPARING';
        if (item.status === 'PREPARING') nextStatus = 'SERVED';
        return { ...item, status: nextStatus };
      }
      return item;
    });

    const updatedT: Table = { ...table, activeOrder: { ...table.activeOrder, items: updatedItems } };
    const updatedTables = this.tables().map(t => t.id === table.id ? updatedT : t);
    this.tables.set(updatedTables);

    if (this.db) {
      setDoc(doc(this.db, 'tables', table.id), safeFirestorePayload(updatedT)).catch(e => console.error(e));
    }
  }

  public async markTableBillPrinted(tableId: string): Promise<void> {
    const table = this.tables().find(t => t.id === tableId);
    if (!table) return;

    const updatedT: Table = { ...table, status: 'BILL_PRINTED' };
    const updated = this.tables().map(t => t.id === table.id ? updatedT : t);
    this.tables.set(updated);

    if (this.db) {
      try {
        await setDoc(doc(this.db, 'tables', table.id), {
          status: 'BILL_PRINTED',
          updatedAt: Timestamp.now()
        }, { merge: true });
      } catch (e) { console.error(e); }
    }
  }

  public async settleTablePayment(
    tableId: string, 
    paymentMethod: 'CASH' | 'CARD' | 'DEBT', 
    currentEmp: Employee | null, 
    onPaymentSuccessFn?: (saleRecord: SaleRecord) => void | Promise<void>
  ): Promise<void> {
    if (!this.db) return;

    const { tenantId, storeId } = this.getActiveTenantAndStore();
    const fallbackWaiter: Employee = {
      id: 'EMP-SYSTEM',
      name: 'Σερβιτόρος',
      pin: '0000',
      role: 'WAITER',
      hourlyRate: 0,
      isActive: true,
      tenantId,
      storeId
    };
    const waiter = currentEmp || fallbackWaiter;

    const tableRef = doc(this.db, 'tables', tableId);
    let finalizedSaleRecord: SaleRecord | null = null;

    try {
      // 🛡️ ATOMIC TRANSACTION: Locks table and verifies it hasn't been closed by another terminal
      await runTransaction(this.db, async (transaction) => {
        const tableSnap = await transaction.get(tableRef);

        if (!tableSnap.exists()) {
          throw new Error('NOT_FOUND');
        }

        const tableData = tableSnap.data() as Table;

        // Check 1: Already closed by another terminal?
        if (tableData.status === 'FREE' || !tableData.activeOrder) {
          throw new Error('ALREADY_SETTLED');
        }

        // Check 2: Unsent kitchen items?
        const activeItems = tableData.activeOrder.items || [];
        const unsentItems = activeItems.filter(item => item.status === 'PENDING');
        if (unsentItems.length > 0) {
          throw new Error('UNSENT_ITEMS');
        }

        const grandTotal = Number(tableData.activeOrder.grandTotal || tableData.currentTotal || 0);
        const tableIdentifier = tableData.number ?? tableData.tableNumber ?? '1';
        const fiscalMeta = this.resolveMyDataFiscalClassification(tableData);

        // Prepare immutable sale record with guaranteed active tenantId & storeId
        finalizedSaleRecord = {
          id: `SALE-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
          tenantId: tenantId || tableData.tenantId || waiter.tenantId,
          storeId: storeId || tableData.storeId || waiter.storeId,
          orderId: tableData.activeOrder.orderId || `ORD-${Date.now()}`,
          tableId: tableData.id,
          tableNumber: Number(tableIdentifier) || 0,
          waiterId: waiter.id,
          waiterName: waiter.name,
          paymentMethod,
          items: activeItems,
          subtotalNet: Number((tableData.activeOrder.subtotalNet || (grandTotal / 1.13)).toFixed(2)),
          totalTax: Number((tableData.activeOrder.totalTax || (grandTotal - (grandTotal / 1.13))).toFixed(2)),
          grandTotal,
          timestamp: new Date().toISOString(),
          ...fiscalMeta
        } as SaleRecord;

        const saleRef = doc(this.db!, 'sales', finalizedSaleRecord.id);
        transaction.set(saleRef, safeFirestorePayload(finalizedSaleRecord));

        // Prepare clean freed table document
        const cleanFreedTable = {
          id: tableData.id,
          number: tableIdentifier,
          tableNumber: tableIdentifier,
          name: tableData.name || `Τραπέζι ${tableIdentifier}`,
          seats: tableData.seats || tableData.capacity || 4,
          capacity: tableData.seats || tableData.capacity || 4,
          section: tableData.section || 'INDOOR',
          zone: tableData.zone || 'Σάλα',
          tenantId: tableData.tenantId || tenantId,
          storeId: tableData.storeId || storeId,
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

        transaction.set(tableRef, cleanFreedTable);
      });

      // Update local reactive state only after transaction commits successfully
      this.tables.update(list => list.map(t => t.id === tableId ? ({
        ...t,
        status: 'FREE',
        currentTotal: 0,
        activeOrder: undefined,
        activeOrderId: undefined,
        waiterId: undefined,
        waiterName: undefined
      } as Table) : t));

      if (finalizedSaleRecord && typeof onPaymentSuccessFn === 'function') {
       const sale = finalizedSaleRecord as SaleRecord;
console.log('[TEST 1 - SALE]', {
  tableId,
  paymentMethod,
  grandTotal: sale.grandTotal,
  saleId: sale.id
});
await onPaymentSuccessFn(sale);
        await onPaymentSuccessFn(finalizedSaleRecord);
      }

    } catch (err: any) {
      if (err.message === 'ALREADY_SETTLED') {
        alert('ℹ️ Το τραπέζι έχει ήδη εξοφληθεί ή αποδεσμευτεί από άλλο τερματικό.');
        // Refresh local table view
        this.tables.update(list => list.map(t => t.id === tableId ? ({ ...t, status: 'FREE', currentTotal: 0, activeOrder: undefined } as Table) : t));
        return;
      }

      if (err.message === 'UNSENT_ITEMS') {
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
    const table = this.tables().find(t => t.id === tableId);
    const tableIdentifier = table?.number ?? table?.tableNumber ?? (tableId.includes('takeaway') ? '99' : '1');

    const cleanFreedTable = {
      id: tableId,
      number: tableIdentifier,
      tableNumber: tableIdentifier,
      name: table?.name || (tableId.includes('takeaway') ? '🛍️ Takeaway / Πακέτο' : `Τραπέζι ${tableIdentifier}`),
      seats: table?.seats || table?.capacity || 4,
      capacity: table?.seats || table?.capacity || 4,
      section: table?.section || (tableId.includes('takeaway') ? 'TAKEAWAY' : 'INDOOR'),
      zone: table?.zone || (tableId.includes('takeaway') ? 'Takeaway' : 'Σάλα'),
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

    this.tables.update(list =>
      list.map(t =>
        t.id === tableId
          ? ({
              ...t,
              status: 'FREE',
              currentTotal: 0,
              activeOrder: undefined,
              activeOrderId: undefined,
              waiterId: undefined,
              waiterName: undefined,
              assignedWaiterId: undefined,
              assignedWaiterName: undefined,
              reservation: undefined
            } as Table)
          : t
      )
    );

    if (this.db && tableId !== 'takeaway-counter') {
      try {
        await setDoc(doc(this.db, 'tables', tableId), cleanFreedTable);
      } catch (err) {
        console.error('[TableOrderService] Error clearing table after B2B invoice handoff:', err);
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

    // Tenant check: ensure source and target are strictly in the same tenant and store
    if (source.tenantId !== target.tenantId || source.storeId !== target.storeId) {
      return { success: false, message: 'Απαγορεύεται η συγχώνευση τραπεζιών διαφορετικών καταστημάτων.' };
    }

    const sourceItems = source.activeOrder.items || [];
    if (sourceItems.length === 0) {
      return { success: false, message: 'Το αρχικό τραπέζι δεν έχει ενεργά προϊόντα.' };
    }

    const existingTargetItems = target.activeOrder?.items || [];
    const mergedItems = [...existingTargetItems, ...sourceItems];

    const subtotalNet = mergedItems.reduce((acc, i) => i.status !== 'VOIDED' ? acc + (i.unitPrice * i.quantity) : acc, 0);
    const grandTotal = mergedItems.reduce((acc, i) => i.status !== 'VOIDED' ? acc + (i.finalItemPrice * i.quantity) : acc, 0);
    const totalTax = grandTotal - subtotalNet;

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
        status: 'OPEN'
      } as any
    };

    const clearedSourceTable: Table = {
      ...source,
      status: 'FREE',
      currentTotal: 0,
      activeOrder: undefined,
      assignedWaiterName: undefined
    };

    this.tables.update((list: Table[]) =>
      list.map((tbl: Table): Table => {
        if (tbl.id === sourceTableId) return clearedSourceTable;
        if (tbl.id === targetTableId) return updatedTargetTable;
        return tbl;
      })
    );

    if (this.db) {
      try {
        await Promise.all([
          setDoc(doc(this.db, 'tables', sourceTableId), cleanUndefined(clearedSourceTable), { merge: false }),
          setDoc(doc(this.db, 'tables', targetTableId), cleanUndefined(updatedTargetTable), { merge: true })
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
    onPaymentSuccessFn?: (saleRecord: SaleRecord) => void
  ): Promise<{ success: boolean; remainingTotal: number }> {
    const table = this.tables().find(t => t.id === tableId);
    if (!table || !table.activeOrder) return { success: false, remainingTotal: 0 };

    const allItems = table.activeOrder.items || [];
    const itemsToPay = allItems.filter(i => itemIdsToSettle.includes(i.id) && i.status !== 'VOIDED');
    const remainingItems = allItems.filter(i => !itemIdsToSettle.includes(i.id));

    if (itemsToPay.length === 0) {
      return { success: false, remainingTotal: Number(table.currentTotal || 0) };
    }

    // 1. Calculate financial totals for the items being settled now
    const paidGrandTotal = Number(itemsToPay.reduce((acc, i) => acc + (Number(i.finalItemPrice) * Number(i.quantity)), 0).toFixed(2));
    const paidSubtotalNet = Number((paidGrandTotal / 1.13).toFixed(2));
    const paidTotalTax = Number((paidGrandTotal - paidSubtotalNet).toFixed(2));

    const { tenantId, storeId } = this.getActiveTenantAndStore();
    const tableIdentifier = table.number ?? table.tableNumber ?? '1';

    // 2. Generate an authoritative SaleRecord for the settled partition
    const fiscalMeta = this.resolveMyDataFiscalClassification(table);

    const partialSaleRecord: SaleRecord = {
      id: `SALE-PARTIAL-${Date.now()}`,
      tenantId: tenantId || table.tenantId || currentEmp?.tenantId || '',
      storeId: storeId || table.storeId || currentEmp?.storeId || '',
      orderId: table.activeOrder.orderId,
      tableId: table.id,
      tableNumber: Number(tableIdentifier) || 0,
      waiterId: currentEmp?.id || 'EMP-SYSTEM',
      waiterName: currentEmp?.name || 'Σερβιτόρος',
      paymentMethod: method,
      items: itemsToPay,
      subtotalNet: paidSubtotalNet,
      totalTax: paidTotalTax,
      grandTotal: paidGrandTotal,
      timestamp: new Date().toISOString(),
      ...fiscalMeta
    } as SaleRecord;

    if (this.db) {
      try {
        await setDoc(doc(this.db, 'sales', partialSaleRecord.id), safeFirestorePayload(partialSaleRecord));
      } catch (e) {
        console.error('Error logging partial sale record:', e);
      }
    }

    // 3. Callback to credit the waiter's active vault session
    if (typeof onPaymentSuccessFn === 'function') {
      onPaymentSuccessFn(partialSaleRecord);
    }

    // 4. If no items remain, free the table completely
    if (remainingItems.length === 0 || remainingItems.every(i => i.status === 'VOIDED')) {
      const cleanFreedTable = {
        ...table,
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

      this.tables.update(list => list.map(t => t.id === tableId ? (cleanFreedTable as any) : t));

      if (this.db) {
        await setDoc(doc(this.db, 'tables', tableId), cleanFreedTable);
      }

      return { success: true, remainingTotal: 0 };
    }

    // 5. Update table with remaining unpaid items
    const remainingGrandTotal = Number(remainingItems.reduce((acc, i) => i.status !== 'VOIDED' ? acc + (i.finalItemPrice * i.quantity) : acc, 0).toFixed(2));
    const remainingSubtotalNet = Number((remainingGrandTotal / 1.13).toFixed(2));
    const remainingTotalTax = Number((remainingGrandTotal - remainingSubtotalNet).toFixed(2));

    const updatedTable: Table = {
      ...table,
      currentTotal: remainingGrandTotal,
      activeOrder: {
        ...table.activeOrder,
        items: remainingItems,
        subtotalNet: remainingSubtotalNet,
        totalTax: remainingTotalTax,
        grandTotal: remainingGrandTotal
      } as any
    };

    this.tables.update(list => list.map(t => t.id === tableId ? updatedTable : t));

    if (this.db) {
      try {
        await setDoc(doc(this.db, 'tables', tableId), safeFirestorePayload(updatedTable));
      } catch (e) {
        console.error('Error updating remaining items on table:', e);
      }
    }

    return { success: true, remainingTotal: remainingGrandTotal };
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