// src/app/features/floor-plan/floor-plan.component.ts

import { Component, inject, signal, Output, EventEmitter, computed, ChangeDetectionStrategy } from '@angular/core';
import { CommonModule } from '@angular/common';
import { AuthShiftService } from '../../core/services/auth-shift.service';
import { VaultClosureModalComponent } from '../staff/components/vault-closure-modal/vault-closure-modal.component';
import { FormsModule } from '@angular/forms';
import { TenantContextService } from '../../core/services/tenant-context.service';
import { Router } from '@angular/router';
import { FhmBridgeService } from '../../core/services/fhm-bridge.service';import { RestaurantPosService } from '../../core/services/restaurant-pos.service';
import { RestaurantTable, WaiterVaultSession } from '../../core/modals/restaurant-pos.modals';

export type TableVisualStatus = 'FREE' | 'PENDING' | 'PREPARING' | 'READY_TO_SERVE' | 'BILL_PRINTED' | 'RESERVED';

@Component({
  selector: 'app-floor-plan',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [CommonModule, FormsModule, VaultClosureModalComponent],
  templateUrl: `./floor-plan.component.html`
})
export class FloorPlanComponent {
  public posService = inject(RestaurantPosService);
  private router = inject(Router);
  public tenantContext = inject(TenantContextService);

  public fhmBridge = inject(FhmBridgeService);
  public showBridgeMenu = signal(false);
  public customBridgeInput = signal('');

  public authShiftService = inject(AuthShiftService);
  public shiftWarningDismissed = signal<boolean>(false);

  public closingVault = signal<WaiterVaultSession | null>(null);
  public selectedZone = signal<string>('ALL');
  public selectingVaultForSettlement = signal<{ tableId: string; method: 'CASH' | 'CARD' } | null>(null);

  public filteredTables = computed(() => {
    const all = this.posService.tables().filter(t =>
      !t.id.endsWith('takeaway-counter') &&
      t.zone !== 'Takeaway' &&
      t.section !== 'TAKEAWAY' &&
      String(t.number) !== '99'
    );
    const zone = this.selectedZone();

    const result = zone === 'ALL'
      ? all
      : all.filter(t => (t.zone === zone || t.section === zone));

    return this.sortTables(result);
  });

  @Output() vaultOpened = new EventEmitter<WaiterVaultSession>();
isOpeningVault = false;

async onConfirmOpenVault(startingFloat: number): Promise<void> {
  const emp = this.posService.currentEmployee();
  if (!emp || this.isOpeningVault) return;

  this.isOpeningVault = true;
  try {
    const vault = await this.posService.openVault(emp, {
      startingFloat: Number(startingFloat) || 0,
      reuseExisting: false
    });
    this.vaultOpened.emit(vault);
  } catch (err: any) {
    if (err?.code === 'DUPLICATE_ACTIVE_VAULT') {
      alert(`Υπάρχει ήδη ανοιχτό/παγωμένο ταμείο (${err.existingStatus}) για αυτόν τον υπάλληλο.`);
      return;
    }
    console.error('[OpenVault Error]', err);
    alert('Αποτυχία ανοίγματος ταμείου.');
  } finally {
    this.isOpeningVault = false;
  }
}

  public liveClosingVault = computed<WaiterVaultSession | null>(() => {
    const selected = this.closingVault();
    if (!selected) return null;

    const fromAll = this.posService.allVaultSessions().find(v => v.id === selected.id);
    if (fromAll) return fromAll;

    const fromActive = this.posService.activeVaultSessions().find(v => v.id === selected.id);
    return fromActive ?? selected;
  });

  ngOnInit(): void {
    this.fhmBridge.startHealthMonitor(() => this.posService.fiscalMode() === 'FISCAL_EXS2');
    const storeId = this.tenantContext.currentStoreId();
    if (storeId) {
      void this.posService.ensureTakeawayTableExists(storeId);
    }
  }

  ngOnDestroy(): void {
    this.fhmBridge.stopHealthMonitor();
  }

  public applyBridgeUrl(url: string): void {
    this.fhmBridge.setBridgeUrl(url);
    this.showBridgeMenu.set(false);
  }

  public onTableSelect(table: RestaurantTable, event?: Event): void {
    if (event) {
      event.stopPropagation();
      event.stopImmediatePropagation();
    }
    if (!table || !table.id) return;

    const slug = this.tenantContext.currentTenantId() || 'coffee-shop-demo';
    this.router.navigate(['/t', slug, 'order', table.id]);
  }

  public async openTakeaway(event?: Event): Promise<void> {
    if (event) {
      event.stopPropagation();
      event.stopImmediatePropagation();
    }

    const slug = this.tenantContext.currentTenantId() || 'coffee-shop-demo';
    const storeId = this.tenantContext.currentStoreId() || slug;

    let takeawayTable = this.posService.tables().find(t =>
      t.id === `${storeId}_takeaway-counter` ||
      t.id.endsWith('takeaway-counter') ||
      t.zone === 'Takeaway' ||
      String(t.number) === '99'
    );

    if (!takeawayTable) {
      takeawayTable = await this.posService.ensureTakeawayTableExists(storeId);
    }

    this.router.navigate(['/t', slug, 'order', takeawayTable.id]);
  }

  public handleManagerSettlement(tableId: string, method: 'CASH' | 'CARD', event?: Event): void {
    if (event) {
      event.stopPropagation();
      event.stopImmediatePropagation();
    }

    const activeVaults = this.posService.activeVaultSessions();

    if (activeVaults.length === 0) {
  this.posService.requestOpenVaultModal(
    'Δεν υπάρχει ενεργό ταμείο σερβιτόρου. Ανοίξτε ταμείο πριν την εξόφληση.'
  );
  return;
}

    if (activeVaults.length === 1) {
      this.posService.settleTablePayment(tableId, method, activeVaults[0].id);
      return;
    }

    this.selectingVaultForSettlement.set({ tableId, method });
  }

  private runSettlement(tableId: string, method: 'CASH' | 'CARD', vaultId?: string): void {
  void this.posService.settleTablePayment(tableId, method, vaultId).catch((err) => {
    console.error('[FloorPlan] Settlement failed:', err);
  });
}

  public confirmVaultSelection(vaultId: string): void {
    
    const target = this.selectingVaultForSettlement();
    if (target) {
      this.posService.settleTablePayment(target.tableId, target.method, vaultId);
      this.selectingVaultForSettlement.set(null);
    }
  }

  public isTableReady(table: RestaurantTable): boolean {
    const notifications = this.posService.unreadReadyNotifications();
    return notifications.some(n => n.tableId === table.id);
  }

  public getTableVisualStatus(table: RestaurantTable): TableVisualStatus {
    if (this.isTableReady(table)) {
      return 'READY_TO_SERVE';
    }

    if (table.status === 'RESERVED') {
      return 'RESERVED';
    }

    if (!table.status || table.status === 'FREE' || table.status === 'AVAILABLE' || !table.activeOrder) {
      return 'FREE';
    }

    if (table.status === 'BILL_PRINTED') {
      return 'BILL_PRINTED';
    }

    const items = (table.activeOrder.items || []).filter(i => (i as any).status !== 'VOIDED');
    if (items.length === 0) {
      return 'FREE';
    }

    const statuses = items.map(i => i.status);

    if (statuses.includes('PREPARING') || statuses.includes('SENT_TO_KITCHEN')) {
      return 'PREPARING';
    }

    if (statuses.every(s => s === 'SERVED')) {
      return 'READY_TO_SERVE';
    }

    return 'PENDING';
  }

  public getTableCardBorderClass(table: RestaurantTable): string {
    const visualStatus = this.getTableVisualStatus(table);

    switch (visualStatus) {
      case 'RESERVED':
        return 'border-purple-500/80 shadow-[0_0_15px_rgba(168,85,247,0.25)] bg-purple-950/20';
      case 'READY_TO_SERVE':
        return 'border-emerald-500 shadow-[0_0_15px_rgba(160,185,129,0.3)] bg-emerald-950/20';
      case 'PREPARING':
        return 'border-amber-500/80 shadow-[0_0_15px_rgba(245,158,11,0.2)] bg-amber-950/20';
      case 'BILL_PRINTED':
        return 'border-sky-400/80 hover:border-sky-400 bg-sky-950/20';
      case 'PENDING':
        return 'border-red-500/50 hover:border-red-500/90 bg-red-950/20';
      case 'FREE':
      default:
        return 'border-slate-800 hover:border-emerald-500/50';
    }
  }

  public async processPayment(tableId: string, method: 'CASH' | 'CARD', event?: Event): Promise<void> {
    if (event) {
      event.stopPropagation();
      event.stopImmediatePropagation();
    }
    if (this.posService.fiscalMode() === 'FISCAL_EXS2') {
      const bridgeReady = await this.fhmBridge.checkHealth();
      if (!bridgeReady) {
        alert('⛔ Ο Φορολογικός Μηχανισμός (FHM Bridge) είναι εκτός σύνδεσης! Ελέγξτε το bridge ή το καλώδιο eXS II.');
        return;
      }
    }

    const table = this.posService.tables().find(t => t.id === tableId);
    const activeOrder = table?.activeOrder;

    if (activeOrder && activeOrder.items) {
      const unsentItems = activeOrder.items.filter(item => item.status === 'PENDING');
      if (unsentItems.length > 0) {
        alert(`⚠️ Υπάρχουν ${unsentItems.length} εκκρεμή προϊόντα που δεν έχουν σταλεί στην κουζίνα!`);
        return;
      }
    }

    const currentEmp = this.posService.currentEmployee();
    const myVault = this.posService.activeVaultSession();
    const activeVaults = this.posService.activeVaultSessions();
    const isManagerRole = ['MANAGER', 'ADMIN', 'OWNER'].includes(String(currentEmp?.role || '').toUpperCase());
    const slug = this.tenantContext.currentTenantId() || 'coffee-shop-demo';
    const tenantVaults = activeVaults.filter(
      v => v.status === 'OPEN' && (!slug || v.tenantId === slug)
   );

    try {
  if (!myVault && isManagerRole && tenantVaults.length > 0) {
    const selectedVaultId = this.promptSelectActiveWaiterVault(tenantVaults);
    if (selectedVaultId) {
      await this.posService.settleTablePayment(tableId, method, selectedVaultId);
      await this.router.navigate(['/t', slug, 'floor-plan'], { replaceUrl: true });
    }
    return;
  }

  await this.posService.settleTablePayment(tableId, method);
  await this.router.navigate(['/t', slug, 'floor-plan'], { replaceUrl: true });
} catch (err) {
  console.error('[FloorPlan] processPayment failed:', err);
}
  }

  private promptSelectActiveWaiterVault(activeVaults: WaiterVaultSession[]): string | null {
    const slug = this.tenantContext.currentTenantId() || 'coffee-shop-demo';
    const vaults = (activeVaults || []).filter(
      v => v.status === 'OPEN' && (!slug || v.tenantId === slug)
    );

    if (vaults.length === 0) {
      this.posService.requestOpenVaultModal(
        'Δεν υπάρχει ενεργό ταμείο σερβιτόρου. Ανοίξτε ταμείο πριν την εξόφληση.'
      );
      return null;
    }

    if (vaults.length === 1) {
      return vaults[0].id;
    }

    const vaultListText = vaults
      .map((v, index) => `${index + 1}. ${v.waiterName} (€${(v.cashCollected || 0).toFixed(2)})`)
      .join('\n');

    const input = prompt(`Επιλέξτε Ταμείο:\n\n${vaultListText}\n\nΑριθμός (1-${vaults.length}):`);
    if (input === null) {
      return null;
    }

    const selectedIndex = Number.parseInt(input.trim(), 10) - 1;
    if (Number.isInteger(selectedIndex) && selectedIndex >= 0 && selectedIndex < vaults.length) {
      return vaults[selectedIndex].id;
    }

    alert('Μη έγκυρη επιλογή ταμείου.');
    return null;
  }

  public openVaultClosure(vault: WaiterVaultSession, event?: Event): void {
    if (event) {
      event.stopPropagation();
      event.stopImmediatePropagation();
    }
    this.closingVault.set(vault);
  }

  public openMyVaultClosure(): void {
    const emp = this.authShiftService.currentEmployee() || this.posService.currentEmployee();
    if (!emp) return;

    const tenantId = this.tenantContext.currentTenantId();
    const myVault = this.posService.activeVaultSessions().find(
      v =>
        v.status === 'OPEN' &&
        (!tenantId || v.tenantId === tenantId) &&
        (v.waiterId === emp.id || v.waiterName === emp.name)
    );

    if (myVault) {
      this.openVaultClosure(myVault);
    } else {
      alert('Δεν βρέθηκε ανοιχτό ταμείο για τον τρέχοντα χρήστη.');
    }
  }

  public async handleShiftClosure(event: {
    vaultId: string;
    countedCash: number;
    discrepancy: number;
  }): Promise<void> {
    const currentVault = this.closingVault();
    if (!currentVault) return;

    const expected = Number(((currentVault.startingFloat || 0) + (currentVault.cashCollected || 0)).toFixed(2));

    const updatedVault: WaiterVaultSession = {
      ...currentVault,
      status: 'CLOSED',
      closedAt: new Date().toISOString(),
      expectedCash: expected,
      cashHandedOver: event.countedCash,
      cashVariance: event.discrepancy
    };

    await this.posService.closeWaiterVaultSession(updatedVault);

    if (currentVault.waiterId) {
      await this.authShiftService.clockOutEmployeeShift(
        currentVault.waiterId,
        `Κλείσιμο ταμείου/βάρδιας - Παραδόθηκαν: €${event.countedCash.toFixed(2)}`
      );
    }

    // Log out when closing own vault, except for MANAGER so they can finish closing the business day
    const activeEmp = this.authShiftService.currentEmployee();
    const isManager = activeEmp?.role === 'MANAGER';

    if (
      activeEmp &&
      !isManager &&
      (activeEmp.id === currentVault.waiterId || activeEmp.name === currentVault.waiterName)
    ) {
      this.posService.logoutEmployee();
      this.authShiftService.logoutEmployee();
    }

    this.closingVault.set(null);
  }

  public async openReservationPrompt(table: RestaurantTable, event?: Event): Promise<void> {
    if (event) event.stopPropagation();

    const customerName = prompt(`📅 Κράτηση για Τραπέζι ${table.number || table.tableNumber}\n\nΌνομα Πελάτη:`);
    if (!customerName?.trim()) return;

    const time = prompt('Ώρα κράτησης (π.χ. 21:00):', '20:30') || '20:30';
    const partySizeStr = prompt('Αριθμός ατόμων:', String(table.seats || table.capacity || 4));
    const phone = prompt('Τηλέφωνο επικοινωνίας (προαιρετικό):', '') || undefined;

    const reservationInfo = {
      customerName: customerName.trim(),
      reservationTime: time.trim(),
      partySize: parseInt(partySizeStr || '4', 10) || 4,
      phone: phone?.trim()
    };

    if (this.posService.reserveTable) {
      await this.posService.reserveTable(table.id, reservationInfo);
    }
  }

  public async cancelReservation(table: RestaurantTable, event?: Event): Promise<void> {
    if (event) event.stopPropagation();

    const confirmed = confirm(`Ακύρωση κράτησης για το Τραπέζι ${table.number || table.tableNumber} (${table.reservation?.customerName || ''});`);
    if (!confirmed) return;

    if (this.posService.cancelReservation) {
      await this.posService.cancelReservation(table.id);
    }
  }

   public seatReservedTable(table: RestaurantTable, event?: Event): void {
    if (event) event.stopPropagation();
    const slug = this.tenantContext.currentTenantId() || 'coffee-shop-demo';
    this.router.navigate(['/t', slug, 'order', table.id]);
  }

  public sortTables(tables: RestaurantTable[]): RestaurantTable[] {
    return [...tables].sort((a, b) => {
      const valA = String(a.tableNumber ?? a.number ?? '');
      const valB = String(b.tableNumber ?? b.number ?? '');
      return valA.localeCompare(valB, undefined, { numeric: true, sensitivity: 'base' });
    });
  }
}