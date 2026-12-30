// src/app/features/pos/order-terminal.component.ts

import { Component, inject, signal, NgZone, computed, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { FhmBridgeService } from '../../core/services/fhm-bridge.service';
import { Router, ActivatedRoute, RouterLink } from '@angular/router';
import { RestaurantPosService } from '../../core/services/restaurant-pos.service';
import { ThermalPrinterService } from '../../core/services/thermal-printer.service';
import { TenantContextService } from '../../core/services/tenant-context.service';
import { ConnectionStatusService } from '../../core/services/connection-status.service';
import { InvoiceBridgeService } from '../../core/services/invoice-bridge.service';
import { 
  RestaurantTable, 
  TableOrderItem, 
  Product, 
  ModifierGroup, 
  ModifierOption, 
  SelectedModifier 
} from '../../core/modals';

@Component({
  selector: 'app-order-terminal',
  standalone: true,
  imports: [
    CommonModule, 
    FormsModule, 
    RouterLink
  ],
  templateUrl: './order-terminal.component.html'
})
export class OrderTerminalComponent implements OnInit {
  private printerService = inject(ThermalPrinterService);
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  public tenantContext = inject(TenantContextService);
  public posService = inject(RestaurantPosService);
  private connectionService = inject(ConnectionStatusService);
  private invoiceBridge = inject(InvoiceBridgeService);

  public Math = Math;

  // Concurrency & Processing Guard
  public isProcessing = signal<boolean>(false);
  private fhmBridge = inject(FhmBridgeService);

  // Navigation & Search Signals
  public activeTableId = signal<string | null>(null);
  public selectedCategoryId = signal<string>('ALL');
  public searchQuery = '';
  public currentOrderNotes = '';

  // Modifier Modal Signals
  public selectedProductForModifiers = signal<Product | null>(null);
  public selectedModifierOptions = signal<Record<string, string[]>>({});

  // Transfer Modal Signals
  public showTransferModal = signal<boolean>(false);
  public selectedTargetTableId = signal<string>('');

  // Bill Splitting Signals
  public showSplitBillModal = signal<boolean>(false);
  public splitMode = signal<'ITEMS' | 'EQUAL'>('ITEMS');
  public selectedItemIdsForSplit = signal<string[]>([]);
  public equalSplitParts = signal<number>(2);

  // B2B Invoice Confirmation Modal Signals
  public showB2BConfirmModal = signal<boolean>(false);
  public b2bPaymentMethod = signal<'CASH' | 'CARD'>('CARD');

  // Reactive Computed Signals
  public categories = computed(() => this.posService.categories());
  public products = computed(() => this.posService.products());

  public pinnedProducts = computed(() => 
    this.posService.products().filter(p => p.isPinnedToPOS)
  );

  private currentSlug(): string {
    return this.tenantContext.currentTenantId() || 'coffee-shop-demo';
  }

  // Authoritative, Tenant-Scoped Active Table (includes virtual Takeaway #99 counter)
  public activeTable = computed<RestaurantTable | null>(() => {
    const id = this.activeTableId();
    if (!id) return null;

    const currentTenant = this.tenantContext.currentTenantId();
    const currentStore = this.tenantContext.currentStoreId();

    const table = this.posService.tables().find(t => t.id === id);
    if (table) {
      if (table.tenantId && table.tenantId !== currentTenant) return null;
      if (table.storeId && table.storeId !== currentStore) return null;
      return table as RestaurantTable;
    }

    if (id === 'takeaway-counter' || id.endsWith('takeaway-counter')) {
      return {
        id,
        tenantId: currentTenant,
        storeId: currentStore,
        number: '99',
        tableNumber: '99',
        name: '🛍️ Takeaway #99',
        seats: 1,
        capacity: 1,
        section: 'TAKEAWAY',
        zone: 'Takeaway',
        status: 'FREE',
        currentTotal: 0
      } as RestaurantTable;
    }

    return null;
  });

  // Transfer options strictly scoped to current tenant/store
  public availableTransferTables = computed(() => {
    const currentId = this.activeTableId();
    const currentTenant = this.tenantContext.currentTenantId();
    const currentStore = this.tenantContext.currentStoreId();

    return this.posService.tables().filter(t => 
      t.id !== currentId &&
      (!t.tenantId || t.tenantId === currentTenant) &&
      (!t.storeId || t.storeId === currentStore)
    );
  });

  public filteredProducts = computed(() => {
    const catId = this.selectedCategoryId();
    let list = this.products();

    if (catId !== 'ALL') {
      list = list.filter(p => p.categoryId === catId);
    }

    if (this.searchQuery.trim()) {
      const q = this.searchQuery.toLowerCase();
      list = list.filter(p => p.name.toLowerCase().includes(q));
    }

    return list;
  });

  public pendingItemsCount = computed(() => {
    const items = this.activeTable()?.activeOrder?.items || [];
    return items.filter(i => i.status === 'PENDING').length;
  });

  public activeItemsCount = computed(() => {
    const items = this.activeTable()?.activeOrder?.items || [];
    return items.filter(i => i.status !== 'VOIDED').length;
  });

  public splitSelectedTotal = computed<number>(() => {
    const table = this.activeTable();
    if (!table?.activeOrder?.items) return 0;
    const selectedIds = this.selectedItemIdsForSplit();

    return table.activeOrder.items
      .filter(i => selectedIds.includes(i.id) && i.status !== 'VOIDED')
      .reduce((sum, i) => sum + (i.finalItemPrice * i.quantity), 0);
  });

  public getModalCalculatedPrice = computed<number>(() => {
    const prod = this.selectedProductForModifiers();
    if (!prod) return 0;

    let total = prod.price;
    const selections = this.selectedModifierOptions();
    const groups = this.activeModifierGroups();

    for (const group of groups) {
      const selectedIds = selections[group.id] || [];
      for (const optId of selectedIds) {
        const opt = group.options?.find((o: ModifierOption) => o.id === optId);
        if (opt?.priceExtra) {
          total += opt.priceExtra;
        }
      }
    }

    return Number(total.toFixed(2));
  });

  private defaultCoffeeModifiers: ModifierGroup[] = [
    {
      id: 'grp_sweetness',
      name: 'Γλυκύτητα',
      required: true,
      minSelections: 1,
      maxSelections: 1,
      options: [
        { id: 'opt_sketos', name: 'Σκέτος', priceExtra: 0 },
        { id: 'opt_metrios', name: 'Μέτριος', priceExtra: 0 },
        { id: 'opt_glykos', name: 'Γλυκός', priceExtra: 0 },
        { id: 'opt_stevia', name: 'Με Στέβια', priceExtra: 0 }
      ]
    },
    {
      id: 'grp_milk',
      name: 'Είδος Γάλακτος',
      required: false,
      minSelections: 0,
      maxSelections: 1,
      options: [
        { id: 'opt_regular', name: 'Κανονικό', priceExtra: 0 },
        { id: 'opt_oat', name: 'Βρώμης (Oat)', priceExtra: 0.40 },
        { id: 'opt_almond', name: 'Αμυγδάλου', priceExtra: 0.40 }
      ]
    },
    {
      id: 'grp_extra',
      name: 'Επιπλέον',
      required: false,
      minSelections: 0,
      maxSelections: 3,
      options: [
        { id: 'opt_decaf', name: 'Decaf', priceExtra: 0 },
        { id: 'opt_extra_shot', name: 'Extra Shot', priceExtra: 0.60 }
      ]
    }
  ];

  private defaultFoodModifiers: ModifierGroup[] = [
    {
      id: 'grp_bread',
      name: 'Είδος Ψωμιού',
      required: true,
      minSelections: 1,
      maxSelections: 1,
      options: [
        { id: 'opt_toast_white', name: 'Λευκό Ψωμί', priceExtra: 0 },
        { id: 'opt_toast_dark', name: 'Ψωμί Ολικής', priceExtra: 0 },
        { id: 'opt_brioche', name: 'Brioche / Τσιαπάτα', priceExtra: 0.50 }
      ]
    },
    {
      id: 'grp_baking',
      name: 'Ψήσιμο',
      required: false,
      minSelections: 0,
      maxSelections: 1,
      options: [
        { id: 'opt_bake_normal', name: 'Κανονικό', priceExtra: 0 },
        { id: 'opt_bake_welldone', name: 'Καλοψημένο / Τραγανό', priceExtra: 0 }
      ]
    },
    {
      id: 'grp_food_extras',
      name: 'Extra Προσθήκες',
      required: false,
      minSelections: 0,
      maxSelections: 4,
      options: [
        { id: 'opt_extra_bacon', name: 'Extra Μπέικον', priceExtra: 0.60 },
        { id: 'opt_extra_cheese', name: 'Extra Τυρί', priceExtra: 0.50 },
        { id: 'opt_extra_mayo', name: 'Μαγιονέζα / Sauce', priceExtra: 0.40 },
        { id: 'opt_extra_egg', name: 'Αυγό', priceExtra: 0.70 }
      ]
    }
  ];

  private isSimpleStandaloneProduct(product: Product): boolean {
    const name = (product.name || '').toLowerCase();
    return /νερό|nero|water|sparkling|ανθρακούχο|soda|σόδα|cola|fanta|sprite|redbull|χυμό|juice|μπύρα|beer|κρασί|wine|ποτό|drink|vodka|gin|rum|whiskey|κρουασάν|croissant|κέικ|cake|cookie|κουλούρι|μπουγάτσα|τυρόπιτα/i.test(name);
  }

  private isFoodItemWithModifiers(product: Product): boolean {
    if (this.isSimpleStandaloneProduct(product)) return false;
    const name = (product.name || '').toLowerCase();
    return /τοστ|tost|toast|σάντουιτς|sandwich|burger|club|κλαμπ|μπαγκέτ|baguette|hot dog|ομελέτ|omelet|κρέπ|crepe|τορτίγ|tortilla|wrap/i.test(name);
  }

  private isCoffeeItem(product: Product): boolean {
    if (this.isSimpleStandaloneProduct(product)) return false;
    const name = (product.name || '').toLowerCase();
    return /espresso|freddo|cappuccino|latte|nescafe|frappe|ελληνικ|φίλτρου|filter|καφέ|coffee|τσάι|tea|σοκολάτα|chocolate/i.test(name);
  }

  public getModifierGroupsForProduct(product: Product): ModifierGroup[] {
    const allGroups: ModifierGroup[] = this.posService.inventoryService?.modifierGroups?.() || [];
    const matched = allGroups.filter((g: ModifierGroup) => product.modifierGroupIds?.includes(g.id));

    if (matched.length > 0) return matched;
    if (this.isSimpleStandaloneProduct(product)) return [];
    if (this.isFoodItemWithModifiers(product)) return this.defaultFoodModifiers;
    if (this.isCoffeeItem(product)) return this.defaultCoffeeModifiers;

    return [];
  }

  public activeModifierGroups = computed<ModifierGroup[]>(() => {
    const prod = this.selectedProductForModifiers();
    if (!prod) return [];
    return this.getModifierGroupsForProduct(prod);
  });

  ngOnInit(): void {
    const slug = this.tenantContext.currentTenantId() || 'coffee-shop-demo';
    const tableId = this.route.snapshot.paramMap.get('tableId');

    if (!tableId) {
      this.router.navigate(['/t', slug, 'floor-plan'], { replaceUrl: true });
      return;
    }

    this.activeTableId.set(tableId);

    if (tableId === 'takeaway-counter' || tableId.endsWith('takeaway-counter')) {
      void this.posService.ensureTakeawayTableExists(this.tenantContext.currentStoreId());
    }

    const currentTenant = this.tenantContext.currentTenantId();
    const currentStore = this.tenantContext.currentStoreId();
    const storeTables = this.posService.tables().filter(
      t =>
        (!t.tenantId || t.tenantId === currentTenant) &&
        (!t.storeId || t.storeId === currentStore)
    );

    if (storeTables.length > 0 && !this.activeTable()) {
      console.warn(`[Security] Unauthorized or non-existent table navigation: ${tableId}`);
      this.router.navigate(['/t', slug, 'floor-plan'], { replaceUrl: true });
    }
  }

  // --- ACTIONS ---
  public onProductClick(product: Product): void {
    const tableId = this.activeTableId();
    if (!tableId || this.isProcessing()) return;

    const groups = this.getModifierGroupsForProduct(product);
    if (groups.length > 0) {
      this.openModifierModal(product, groups);
    } else {
      this.posService.addProductToTableOrder(tableId, product);
    }
  }

  public openModifierModal(product: Product, groups?: ModifierGroup[]): void {
    this.selectedProductForModifiers.set(product);
    const activeGroups = groups || this.getModifierGroupsForProduct(product);
    const initialSelections: Record<string, string[]> = {};

    for (const group of activeGroups) {
      if (group.required && group.options && group.options.length > 0) {
        initialSelections[group.id] = [group.options[0].id];
      } else {
        initialSelections[group.id] = [];
      }
    }
    this.selectedModifierOptions.set(initialSelections);
  }

  public closeModifierModal(): void {
    this.selectedProductForModifiers.set(null);
    this.selectedModifierOptions.set({});
  }

  public toggleModifierOption(groupId: string, optionId: string, maxSelections = 1): void {
    const current = { ...this.selectedModifierOptions() };
    const groupSelections = current[groupId] ? [...current[groupId]] : [];

    if (maxSelections === 1) {
      current[groupId] = [optionId];
    } else {
      const index = groupSelections.indexOf(optionId);
      if (index > -1) {
        groupSelections.splice(index, 1);
      } else if (groupSelections.length < maxSelections) {
        groupSelections.push(optionId);
      }
      current[groupId] = groupSelections;
    }
    this.selectedModifierOptions.set(current);
  }

  public isOptionSelected(groupId: string, optionId: string): boolean {
    return this.selectedModifierOptions()[groupId]?.includes(optionId) || false;
  }

  public confirmModifierSelection(): void {
    const tableId = this.activeTableId();
    const product = this.selectedProductForModifiers();
    if (!tableId || !product) return;

    const formattedModifiers: SelectedModifier[] = [];
    const selections = this.selectedModifierOptions();
    const groups = this.activeModifierGroups();

    for (const group of groups) {
      const selectedIds = selections[group.id] || [];
      for (const optId of selectedIds) {
        const opt = group.options?.find((o: ModifierOption) => o.id === optId);
        if (opt) {
          formattedModifiers.push({
            groupId: group.id,
            groupName: group.name,
            optionId: opt.id,
            optionName: opt.name,
            priceExtra: opt.priceExtra || 0
          });
        }
      }
    }

    this.posService.addProductToTableOrder(tableId, {
      ...product,
      price: this.getModalCalculatedPrice(),
      selectedModifiers: formattedModifiers
    });

    this.closeModifierModal();
  }

  public hasPendingItems(): boolean {
    return this.pendingItemsCount() > 0;
  }

  public async sendOrder(): Promise<void> {
    const tableId = this.activeTableId();
    if (!tableId || this.isProcessing()) return;

    if (!this.connectionService.isOnline()) {
      alert('⛔ Αδυναμία αποστολής: Η συσκευή είναι εκτός σύνδεσης (Offline). Ελέγξτε το Wi-Fi.');
      return;
    }

    this.isProcessing.set(true);
    try {
      await this.posService.sendOrderToKitchen(tableId);
    } finally {
      this.isProcessing.set(false);
    }
  }

  public adjustItemQuantity(itemId: string, delta: number): void {
    const tableId = this.activeTableId();
    if (tableId && !this.isProcessing()) {
      this.posService.updateOrderItemQuantity(tableId, itemId, delta);
    }
  }

  public promptVoidItem(item: TableOrderItem): void {
    const tableId = this.activeTableId();
    if (!tableId || this.isProcessing()) return;

    if (item.status === 'PENDING') {
      this.posService.removeOrderItem(tableId, item.id);
    } else {
      const reason = prompt('Αιτιολογία ακύρωσης προϊόντος:');
      if (reason && reason.trim()) {
        this.posService.voidOrderItem(tableId, item.id, reason.trim());
      }
    }
  }

  public onOrderNotesChange(notes: string): void {
    const tableId = this.activeTableId();
    if (tableId) {
      this.posService.updateOrderNotes(tableId, notes);
    }
  }

  public async settlePayment(method: 'CASH' | 'CARD'): Promise<void> {
    const tableId = this.activeTableId();
    if (!tableId || this.isProcessing()) return;

    if (this.hasPendingItems()) {
      alert('⛔ Παρακαλώ πατήστε πρώτα "Αποστολή" στην κουζίνα πριν την είσπραξη!');
      return;
    }

    const table = this.activeTable();
    const activeItems = (table?.activeOrder?.items || []).filter(i => i.status !== 'VOIDED');
    if (activeItems.length === 0) {
      alert('⚠️ Δεν υπάρχουν ενεργά προϊόντα στο τραπέζι για εξόφληση.');
      return;
    }

    if (this.posService.fiscalMode() === 'FISCAL_EXS2') {
      const bridgeReady = await this.fhmBridge.checkHealth();
      if (!bridgeReady) {
        alert('⛔ Ο Φορολογικός Μηχανισμός (FHM Bridge) είναι εκτός σύνδεσης! Ελέγξτε το bridge ή το καλώδιο eXS II.');
        return;
      }
    }

    this.isProcessing.set(true);
    try {
      await this.posService.settleTablePayment(tableId, method);
      if (this.posService.openVaultModalRequested() || !this.posService.hasOpenVaultForCurrentEmployee()) {
        return;
      }
      await this.router.navigate(['/t', this.currentSlug(), 'floor-plan'], { replaceUrl: true });
    } catch (err) {
      console.error('Payment error:', err);
      alert('Σφάλμα κατά την ολοκλήρωση της πληρωμής.');
    } finally {
      this.isProcessing.set(false);
    }
  }

  // --- 🧾 B2B INVOICE (TIMOLOGIO BRIDGE) ACTIONS ---
  public openB2BConfirmModal(): void {
    if (this.isProcessing()) return;

    if (this.hasPendingItems()) {
      alert('⛔ Παρακαλώ πατήστε πρώτα "Αποστολή" στην κουζίνα πριν την έκδοση Τιμολογίου!');
      return;
    }

    const table = this.activeTable();
    const activeItems = (table?.activeOrder?.items || []).filter(i => i.status !== 'VOIDED');
    if (activeItems.length === 0) {
      alert('⚠️ Δεν υπάρχουν ενεργά προϊόντα στο τραπέζι για έκδοση Τιμολογίου.');
      return;
    }

    this.b2bPaymentMethod.set('CARD');
    this.showB2BConfirmModal.set(true);
  }

  public closeB2BConfirmModal(): void {
    if (this.isProcessing()) return;
    this.showB2BConfirmModal.set(false);
  }

  public async confirmAndSendB2BInvoice(): Promise<void> {
    const tableId = this.activeTableId();
    const table = this.activeTable();
    if (!tableId || !table || this.isProcessing()) return;

    const activeItems = (table.activeOrder?.items || []).filter(i => i.status !== 'VOIDED');
    if (activeItems.length === 0) return;

    this.isProcessing.set(true);
    try {
      const paymentMethod = this.b2bPaymentMethod();
      const rawItems = activeItems.map((item) => ({
        name: item.productName,
        quantity: Number(item.quantity || 1),
        price: Number(item.finalItemPrice || 0),
        vatRate: Number((item as any).taxRate ?? 13)
      }));

      // 1. Launch Maranth Timologio pre-filled with the B2B invoice items
      await this.invoiceBridge.launchB2BInvoice({
        saleId: table.activeOrder?.id || `b2b_${Date.now()}`,
        tableLabel: table.name || `Τραπέζι #${table.number || table.tableNumber || '?'}`,
        paymentMethod,
        rawItems
      });

      // 2. Deduct stock, log audit, and free the table via posService (no B2C Z-Report entry)
      await this.posService.clearTableForB2BInvoice(tableId, paymentMethod);

      this.showB2BConfirmModal.set(false);
      this.router.navigate(['/t', this.currentSlug(), 'floor-plan'], { replaceUrl: true });
    } catch (err) {
      console.error('[B2B Invoice Handoff] Failed:', err);
      alert('Σφάλμα κατά την αποστολή στο Maranth Timologio.');
    } finally {
      this.isProcessing.set(false);
    }
  }

  public printBill(): void {
    const table = this.activeTable();
    if (!table) return;

    const items = table.activeOrder?.items || [];
    const total = Number(table.activeOrder?.grandTotal || table.currentTotal || 0);
    const waiter = table.waiterName || this.posService.currentEmployee()?.name || 'Σερβιτόρος';

    if (items.length === 0 || total <= 0) {
      alert('⚠️ Δεν υπάρχουν προϊόντα στην παραγγελία για εκτύπωση λογαριασμού.');
      return;
    }

    this.printerService.printTableBillReceipt(
      table.number || table.tableNumber || 1,
      table.name || `Τραπέζι ${table.number}`,
      items,
      total,
      waiter
    );

    this.posService.printTableBill(table.id);
  }

  // --- 🔄 TRANSFER ACTIONS ---
  public openTransferModal(): void {
    this.selectedTargetTableId.set('');
    this.showTransferModal.set(true);
  }

  public async confirmTableTransfer(): Promise<void> {
    const sourceId = this.activeTableId();
    const targetId = this.selectedTargetTableId();
    if (!sourceId || !targetId || this.isProcessing()) return;

    this.isProcessing.set(true);
    this.showTransferModal.set(false);

    try {
      const res = await this.posService.moveOrMergeTable(sourceId, targetId);
      if (res?.success) {
        this.activeTableId.set(targetId);
        await this.router.navigate(['/t', this.currentSlug(), 'order', targetId], { replaceUrl: true });
      } else {
        alert('Η μεταφορά του τραπεζιού απέτυχε.');
      }
    } catch (err) {
      console.error('Table transfer error:', err);
      alert('Σφάλμα κατά τη μεταφορά.');
    } finally {
      this.isProcessing.set(false);
    }
  }

  public async settleSplitItems(method: 'CASH' | 'CARD'): Promise<void> {
    const tableId = this.activeTableId();
    const itemIds = this.selectedItemIdsForSplit();
    if (!tableId || itemIds.length === 0 || this.isProcessing()) return;

    if (this.hasPendingItems()) {
      alert('⛔ Παρακαλώ πατήστε πρώτα "Αποστολή" στην κουζίνα πριν τον μερικό διαχωρισμό!');
      return;
    }

    if (this.posService.fiscalMode() === 'FISCAL_EXS2') {
      const bridgeReady = await this.fhmBridge.checkHealth();
      if (!bridgeReady) {
        alert('⛔ Ο Φορολογικός Μηχανισμός (FHM Bridge) είναι εκτός σύνδεσης! Ελέγξτε το bridge ή το καλώδιο eXS II.');
        return;
      }
    }

    const table = this.activeTable();
    const settledItems = (table?.activeOrder?.items || []).filter(
      i => itemIds.includes(i.id) && i.status !== 'VOIDED'
    );
    const settledQtyByItemId = new Map(settledItems.map(i => [i.id, i.quantity]));

    this.isProcessing.set(true);
    try {
          const res = await this.posService.settlePartialItems(tableId, itemIds, method);
      if (res?.success) {
        settledItems.forEach(orderItem => {
          const matchingProd = this.products().find(p => p.id === orderItem.productId);
          const qty = settledQtyByItemId.get(orderItem.id) ?? orderItem.quantity;
          if (matchingProd && qty > 0) {
            this.posService.deductRecipeIngredients(matchingProd, qty);
          }
        });

        this.selectedItemIdsForSplit.set([]);
        this.showSplitBillModal.set(false);
        if (res.remainingTotal <= 0.01) {
          await this.router.navigate(['/t', this.currentSlug(), 'floor-plan'], { replaceUrl: true });
        }
      } else if (!this.posService.openVaultModalRequested()) {
        alert('Σφάλμα κατά τον μερικό διαχωρισμό.');
      }
    } catch (err) {
      console.error('Split settlement error:', { tableId, method, err });
      alert('Σφάλμα κατά την πληρωμή του διαχωρισμού.');
    } finally {
      this.isProcessing.set(false);
    }
  }

  public equalSplitPerPersonAmount = computed<number>(() => {
    const table = this.activeTable();
    const total = Number(table?.activeOrder?.grandTotal ?? table?.currentTotal ?? 0);
    const parts = Math.max(1, Number(this.equalSplitParts() || 1));
    return Number((total / parts).toFixed(2));
  });

  public async settleEqualSplitPart(method: 'CASH' | 'CARD'): Promise<void> {
    const tableId = this.activeTableId();
    const amount = this.equalSplitPerPersonAmount();
    if (!tableId || amount <= 0 || this.isProcessing()) return;

    if (this.posService.fiscalMode() === 'FISCAL_EXS2') {
      const bridgeReady = await this.fhmBridge.checkHealth();
      if (!bridgeReady) {
        alert('⛔ Ο Φορολογικός Μηχανισμός (FHM Bridge) είναι εκτός σύνδεσης! Ελέγξτε το bridge ή το καλώδιο eXS II.');
        return;
      }
    }

    this.isProcessing.set(true);
    try {
      const res = await this.posService.settleEqualSplitAmount(tableId, amount, method);
      if (res?.success) {
        const updatedTable = this.activeTable();
        const isDone =
          res.remainingTotal <= 0.01 ||
          !updatedTable ||
          updatedTable.status === 'FREE' ||
          !updatedTable.activeOrder;

        if (isDone) {
          this.showSplitBillModal.set(false);
          this.router.navigate(['/t', this.currentSlug(), 'floor-plan'], { replaceUrl: true });
        } else {
          // Decrement remaining people so the next share divides the exact remaining total
          this.equalSplitParts.update(parts => Math.max(1, parts - 1));
        }
      } else {
        alert('Σφάλμα κατά την πληρωμή μεριδίου.');
      }
    } catch (err) {
      console.error('Equal split settlement error:', err);
      alert('Σφάλμα κατά την πληρωμή μεριδίου.');
    } finally {
      this.isProcessing.set(false);
    }
  }

  // --- ➗ SPLIT ACTIONS ---
  public openSplitModal(): void {
    if (this.hasPendingItems()) {
      alert('⛔ Παρακαλώ πατήστε πρώτα "Αποστολή" στην κουζίνα πριν τον διαχωρισμό λογαριασμού!');
      return;
    }

    this.selectedItemIdsForSplit.set([]);
    this.equalSplitParts.set(2);
    this.splitMode.set('ITEMS');
    this.showSplitBillModal.set(true);
  }

  public toggleSplitItem(itemId: string): void {
    const current = [...this.selectedItemIdsForSplit()];
    const index = current.indexOf(itemId);
    if (index > -1) {
      current.splice(index, 1);
    } else {
      current.push(itemId);
    }
    this.selectedItemIdsForSplit.set(current);
  }

  // --- STYLING HELPERS ---
  public getItemCardBorderClass(status: string): string {
    switch (status) {
      case 'PENDING': return 'border-amber-500/40 bg-amber-950/10';
      case 'SENT_TO_KITCHEN': return 'border-sky-500/40 bg-sky-950/10';
      case 'PREPARING': return 'border-orange-500/40 bg-orange-950/10';
      case 'SERVED': return 'border-emerald-500/40 bg-emerald-950/10';
      case 'VOIDED': return 'border-red-500/30 bg-red-950/10 opacity-60';
      default: return 'border-slate-800';
    }
  }

  public getItemStatusBadgeClass(status: string): string {
    switch (status) {
      case 'PENDING': return 'bg-amber-500/20 text-amber-300 border-amber-500/40';
      case 'SENT_TO_KITCHEN': return 'bg-sky-500/20 text-sky-300 border-sky-500/40';
      case 'PREPARING': return 'bg-orange-500/20 text-orange-300 border-orange-500/40';
      case 'SERVED': return 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40';
      case 'VOIDED': return 'bg-red-500/20 text-red-400 border-red-500/40';
      default: return 'bg-slate-800 text-slate-400 border-slate-700';
    }
  }

  public getItemStatusLabel(status: string): string {
    switch (status) {
      case 'PENDING': return 'Εκκρεμεί';
      case 'SENT_TO_KITCHEN': return 'Στην Κουζίνα';
      case 'PREPARING': return 'Ετοιμάζεται';
      case 'SERVED': return 'Σερβιρίστηκε';
      case 'VOIDED': return 'Ακυρώθηκε';
      default: return status;
    }
  }

  public decrementSplitParts(): void {
    if (this.equalSplitParts() > 2) {
      this.equalSplitParts.update(val => val - 1);
    }
  }

  public incrementSplitParts(): void {
    this.equalSplitParts.update(val => val + 1);
  }
}