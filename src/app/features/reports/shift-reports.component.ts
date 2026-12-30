// src/app/features/reports/shift-reports.component.ts

import { Component, inject, signal, computed, OnInit, OnDestroy, ChangeDetectionStrategy, ChangeDetectorRef } from '@angular/core';
import { CommonModule, DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { VaultClosureModalComponent } from '../staff/components/vault-closure-modal/vault-closure-modal.component';
import { AuthShiftService } from '../../core/services/auth-shift.service';
import { RestaurantPosService } from '../../core/services/restaurant-pos.service';
import { ThermalPrinterService } from '../../core/services/thermal-printer.service';
import {
  WorkShiftLog,
  WaiterVaultSession,
  DailyZReportSnapshot,
  MyDataReportBreakdown,
  Employee
} from '../../core/modals/restaurant-pos.modals';

@Component({
  selector: 'app-shift-reports',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [CommonModule, FormsModule, RouterLink, DatePipe, VaultClosureModalComponent],
  templateUrl: './shift-reports.component.html'
})
export class ShiftReportsComponent implements OnInit, OnDestroy {
  public authShiftService = inject(AuthShiftService);
  public posService = inject(RestaurantPosService);
  private printerService = inject(ThermalPrinterService);
  private cdr = inject(ChangeDetectorRef);

  public openVaultCount = computed(() =>
    this.activeVaults().filter(v => v.status === 'OPEN').length
  );

  public async closeAllOpenVaults(): Promise<void> {
    await this.posService.closeAllOpenVaults();
    this.cdr.markForCheck();
  }

  public hasUnclosedTurnover = computed(() =>
  this.totalGrossSales() > 0 ||
  this.totalCashInVaults() > 0 ||
  this.totalCardInVaults() > 0
);

public hasClosedToday = computed(() => {
  const today = new Date().toLocaleDateString('el-GR');
  return this.posService.zReports().some(z => z.dateStr === today);
});

public canCloseDay = computed(
  () =>
    this.openVaultCount() === 0 &&
    !this.isClosingDay() &&
    this.hasUnclosedTurnover()
);

  public totalVarianceInWindow = computed(() =>
    Number(
      this.activeVaults()
        .filter(v => v.status === 'CLOSED')
        .reduce((sum, v) => sum + (v.cashVariance || 0), 0)
        .toFixed(2)
    )
  );

  public activeTab = signal<'Z_REPORT' | 'VAULTS' | 'AUDIT'>('Z_REPORT');
  public closingVault = signal<WaiterVaultSession | null>(null);
  public now = signal<number>(Date.now());

  public activeVaults = computed(() => this.posService.activeVaultSessions());
  public employeesList = computed(() => this.posService.employees());
  public workShiftsList = computed(() => this.posService.workShifts());
  public zReportsList = computed(() => this.posService.zReports());
  public auditLogsList = computed(() => this.posService.auditLogs());
  public vatData = computed(() => this.posService.vatBreakdown());
  public liveFloorRevenue = computed(() => this.posService.totalLiveFloorRevenue());
  public occupiedTablesCount = computed(() => this.posService.occupiedTables().length);
  public totalCashInVaults = computed(() => this.posService.totalDailyCashInVaults());
  public totalCardInVaults = computed(() => this.posService.totalDailyCardInVaults());
  public totalStartingFloats = computed(() => this.posService.totalDailyStartingFloats());
  public totalGrossSales = computed(() => this.posService.totalDailyGrossSales());
  public isClosingDay = signal(false);
  private timerInterval: any;

  public floatInput = signal<number>(50);

public selectPresetFloat(amount: number): void {
  this.floatInput.set(amount);
}

public async submitStartVault(): Promise<void> {
  await this.posService.confirmOpenVaultWithFloat(this.floatInput());
}

  ngOnInit(): void {
    const currentEmp = this.posService.currentEmployee();
    if (currentEmp) {
      this.posService.reconnectActiveStoreSync(currentEmp);
    }

    this.timerInterval = setInterval(() => {
      this.now.set(Date.now());
      this.cdr.markForCheck();
    }, 30000);
  }

  ngOnDestroy(): void {
    if (this.timerInterval) clearInterval(this.timerInterval);
  }

  public async closeBusinessDay(): Promise<void> {
    if (this.isClosingDay()) return;

    const openCount = this.openVaultCount();
    if (openCount > 0) {
      alert(
        `⚠️ Υπάρχουν ακόμη ${openCount} ανοιχτά ταμεία σερβιτόρων. Κλείστε τα πρώτα πριν το τελικό Κλείσιμο Ημέρας.`
      );
      return;
    }

    if (this.hasClosedToday()) {
  const reprintOk = confirm(
    '⚠️ Έχει ήδη εκδοθεί Z-Report για σήμερα. Θέλετε να εκδώσετε δεύτερο;'
  );
  if (!reprintOk) return;
}

    const confirmed = confirm(
      `Κλείσιμο Ημέρας (Συγκεντρωτικό - Μη Φορολογικό);\n\n` +
      `• Μετρητά: €${this.totalCashInVaults().toFixed(2)}\n` +
      `• Κάρτες: €${this.totalCardInVaults().toFixed(2)}\n` +
      `• Διαφορά Ταμείων: €${this.totalVarianceInWindow().toFixed(2)}`
    );
    if (!confirmed) return;

    this.isClosingDay.set(true);
    try {
      const snapshot = await this.posService.closeDayAndGenerateZReport();
      try {
        this.printSnapshotZReport(snapshot);
      } catch (printErr) {
        console.warn('Printer offline during day close:', printErr);
      }
      this.cdr.markForCheck();
    } catch (err) {
      console.error('Error closing business day:', err);
      alert('Σφάλμα κατά το κλείσιμο της ημέρας. Δοκιμάστε ξανά.');
    } finally {
      this.isClosingDay.set(false);
      this.cdr.markForCheck();
    }
  }

  public getShiftForEmployee(empId: string): WorkShiftLog | undefined {
    return this.posService.getEmployeeActiveShift(empId);
  }

  public calculateShiftHours(activeShift: WorkShiftLog | undefined | null): number {
    if (!activeShift || !activeShift.clockInTime) return 0;

    const startMs = new Date(activeShift.clockInTime).getTime();
    const endMs = activeShift.clockOutTime
      ? new Date(activeShift.clockOutTime).getTime()
      : this.now();

    const totalMs = Math.max(0, endMs - startMs);
    const breakMs = (activeShift.breaks || []).reduce((sum, b) => {
      const bStart = new Date(b.startedAt).getTime();
      const bEnd = b.endedAt ? new Date(b.endedAt).getTime() : this.now();
      return sum + Math.max(0, bEnd - bStart);
    }, 0);

    return Math.max(0, totalMs - breakMs) / (1000 * 60 * 60);
  }

  public promptEditStartingFloat(vault: WaiterVaultSession): void {
    const input = prompt(`Αλλαγή Αρχικού Ταμείου / Ρέστα για ${vault.waiterName} (€):`, vault.startingFloat.toString());
    if (input !== null) {
      const parsed = parseFloat(input);
      if (!isNaN(parsed) && parsed >= 0) {
        this.posService.updateWaiterVaultFloat(vault.id, parsed);
        this.cdr.markForCheck();
      }
    }
  }

  public openCloseVaultModal(vault: WaiterVaultSession): void {
    this.closingVault.set(vault);
    this.cdr.markForCheck();
  }

  public async handleShiftClosure(event: {
    vaultId: string;
    countedCash: number;
    discrepancy: number;
  }): Promise<void> {
    const vault = this.closingVault();
    if (!vault || vault.id !== event.vaultId) return;

    const expected = Number(
      ((vault.startingFloat || 0) + (vault.cashCollected || 0)).toFixed(2)
    );

    try {
      this.printVaultReceipt(vault, event.countedCash);
    } catch (e) {
      console.warn('Printer offline:', e);
    }

    const closedVault: WaiterVaultSession = {
      ...vault,
      closedAt: new Date().toISOString(),
      expectedCash: expected,
      cashHandedOver: event.countedCash,
      cashVariance: event.discrepancy,
      status: 'CLOSED'
    };

    try {
      await this.posService.closeWaiterVaultSession(closedVault);
    } catch (err: any) {
      console.error('Vault close failed:', err);
      const code = err?.code ? ` (${err.code})` : '';
      alert(`Αποτυχία κλεισίματος ταμείου${code}. Το ταμείο παραμένει ανοιχτό.`);
      return;
    }

    // Log out when closing own vault, except for MANAGER so they can finish closing the business day
    const current = this.posService.currentEmployee();
    const isManager = current?.role === 'MANAGER';

    if (
      current &&
      !isManager &&
      (current.id === vault.waiterId || current.name === vault.waiterName)
    ) {
      this.posService.logoutEmployee();
      this.authShiftService.logoutEmployee();
    }

    this.closingVault.set(null);
    this.cdr.markForCheck();
  }

  public async printCurrentXReport(): Promise<void> {
  const vat = this.posService.vatBreakdown();
  const myData = this.posService.computeMyDataReportBreakdown();
  const emp = this.posService.currentEmployee();

  const snapshot: DailyZReportSnapshot & MyDataReportBreakdown = {
    id: `X-LIVE-${Date.now()}`,
    dateStr: new Date().toLocaleDateString('el-GR'),
    timestamp: new Date().toISOString(),
    closedByEmployeeId: emp?.id || 'MANAGER',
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

  this.printerService.printXReport(snapshot);
}

  public printSnapshotZReport(z: DailyZReportSnapshot): void {
    if (!z) return;
    this.printerService.printZReport(z);
  }

  public printCurrentZReport(): void {
    const vat = this.posService.vatBreakdown();
    const snapshot: DailyZReportSnapshot = {
      id: `Z-LIVE-${Date.now()}`,
      dateStr: new Date().toLocaleDateString('el-GR'),
      timestamp: new Date().toISOString(),
      closedByEmployeeId: this.posService.currentEmployee()?.id || 'MANAGER',
      closedByEmployeeName: this.posService.currentEmployee()?.name || 'Manager',
      totalCash: this.posService.totalDailyCashInVaults(),
      totalCard: this.posService.totalDailyCardInVaults(),
      totalGrossRevenue: vat.totalGross,
      net13: vat.net13,
      vat13: vat.vat13,
      net24: vat.net24,
      vat24: vat.vat24,
      totalNetRevenue: vat.totalNet,
      totalVatLiability: vat.totalVat
    };
    this.printSnapshotZReport(snapshot);
  }

  public printVaultReceipt(vault: WaiterVaultSession, handedCash?: number): void {
    this.printerService.printVaultReceipt(vault, handedCash);
  }

  public getActionBadgeClass(action: string): string {
    switch (action) {
      case 'CLOCK_IN':
      case 'CLOCK_OUT': return 'bg-sky-500/20 text-sky-400 border-sky-500/40';
      case 'ORDER_CREATED':
      case 'ITEM_ADDED': return 'bg-amber-500/20 text-amber-400 border-amber-500/40';
      case 'PAYMENT_RECEIVED': return 'bg-emerald-500/20 text-emerald-400 border-emerald-500/40';
      case 'ITEM_VOIDED':
      case 'VAULT_CLOSED':
      case 'Z_REPORT_CLOSED': return 'bg-red-500/20 text-red-400 border-red-500/40';
      default: return 'bg-slate-800 text-slate-300 border-slate-700';
    }
  }

public async flushAllShifts(): Promise<void> {
    try {
      if (confirm('Θέλετε να κλείσουν όλες οι εκκρεμείς/παλιές βάρδιες και τα ανοιχτά ταμεία;')) {
        await Promise.all([
          this.authShiftService.closeAllActiveShifts(),
          this.posService.closeAllOpenVaults()
        ]);
        alert('Όλες οι παλιές βάρδιες και τα ανοιχτά ταμεία έκλεισαν επιτυχώς!');
        this.cdr.markForCheck();
      }
    } catch (err) {
      console.error('Failed to flush shifts and vaults:', err);
    }
  }

  public async seedMenu(): Promise<void> {
    try {
      await this.posService.seedDefaultMenuForCurrentStore();
      alert('Ο κατάλογος προϊόντων φορτώθηκε επιτυχώς!');
    } catch (err) {
      console.error('Failed to seed menu:', err);
    }
  }

  public async closeSingleStaffShift(emp: Employee): Promise<void> {
    const cleanPin = (emp.pinCode || emp.pin || '').trim();
    const activeVaults = this.posService.activeVaultSessions();
    const employeeVault = activeVaults.find(
      v => (v.waiterId === emp.id || v.waiterId === cleanPin || v.waiterName === emp.name) && v.status === 'OPEN'
    );

    if (employeeVault) {
      // 1. Direct user to count cash before closing
      this.openCloseVaultModal(employeeVault);
      return;
    }

    if (!confirm(`Θέλετε να κλείσετε τη βάρδια για τον υπάλληλο: ${emp.name};`)) {
      return;
    }

    try {
      await this.authShiftService.clockOutEmployeeShift(emp.id, `Χειροκίνητο κλείσιμο βάρδιας (${emp.name})`);
      
      const current = this.posService.currentEmployee();
      // If closing self -> logout; if closing someone else -> stay on screen
      if (current && (current.id === emp.id || current.name === emp.name)) {
        this.posService.logoutEmployee();
      } else {
        alert(`Η βάρδια για τον υπάλληλο ${emp.name} έκλεισε επιτυχώς.`);
      }
      this.cdr.markForCheck();
    } catch (err) {
      console.error('Error closing staff shift:', err);
      alert('Σφάλμα κατά το κλείσιμο της βάρδιας.');
    }
  }

  public getShiftForVault(vault: WaiterVaultSession): WorkShiftLog | undefined {
  if (vault.shiftLogId) {
    const byId = this.workShiftsList().find(s => s.id === vault.shiftLogId);
    if (byId) return byId;
  }

  const active = this.posService.getEmployeeActiveShift(vault.waiterId);
  if (active) return active;

  return this.workShiftsList().find(
    s => s.employeeId === vault.waiterId || s.employeeName === vault.waiterName
  );
}

public getShiftEstimatedCost(shift: WorkShiftLog | undefined): number {
  if (!shift || !shift.hourlyRateAtShift) return 0;
  const hours = this.calculateShiftHours(shift);
  return Number((hours * shift.hourlyRateAtShift).toFixed(2));
}
}