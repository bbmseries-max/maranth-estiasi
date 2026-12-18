import { Component, OnInit, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { TenantContextService } from '../../core/services/tenant-context.service';
import { FiscalSyncService } from '../../core/services/fiscal-sync.service';
import { FhmBridgeService } from '../../core/services/fhm-bridge.service';
import { RestaurantPosService } from '../../core/services/restaurant-pos.service';
import { FiscalMode, FiscalTransaction } from '../../core/modals/fiscal.model';

@Component({
  selector: 'app-fiscal-settings',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink],
  template: `
    <div class="min-h-screen bg-slate-950 text-slate-100 p-6">
      <div class="max-w-3xl mx-auto space-y-6">
        <div class="flex items-center justify-between border-b border-slate-800 pb-4">
          <div>
            <h1 class="text-xl font-bold text-white">ΦΗΜ / myDATA Διασύνδεση (Estiasi)</h1>
            <p class="text-xs text-slate-400">
              Κατάστημα: <strong class="text-slate-200">{{ tenantContext.activeStore().name }}</strong>
              (11.1 ΑΛΠ Takeaway • 11.2 ΑΠΥ Εστίαση)
            </p>
          </div>
          <a
            [routerLink]="['/t', tenantContext.currentTenantId(), 'floor-plan']"
            class="px-3 py-2 text-xs font-semibold rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200"
          >
            ← Επιστροφή στα Τραπέζια
          </a>
        </div>

        <!-- Mode Selector -->
        <div class="bg-slate-900 border border-slate-800 rounded-xl p-5 space-y-4">
          <label class="block text-xs font-semibold uppercase tracking-wider text-slate-400">
            Λειτουργία Φορολογικής Σήμανσης
          </label>
          <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <button
              type="button"
              (click)="fiscalMode.set('NONE')"
              [class]="fiscalMode() === 'NONE' ? 'border-emerald-500 bg-emerald-950/30 text-white' : 'border-slate-800 bg-slate-950 text-slate-400'"
              class="p-3 rounded-lg border text-left transition"
            >
              <div class="font-bold text-sm">NONE (Δοκιμαστικό)</div>
              <div class="text-[11px] opacity-80">Εκτύπωση Δελτίου Παραγγελίας χωρίς σήμανση</div>
            </button>

            <button
              type="button"
              (click)="fiscalMode.set('FISCAL_EXS2')"
              [class]="fiscalMode() === 'FISCAL_EXS2' ? 'border-amber-500 bg-amber-950/30 text-white' : 'border-slate-800 bg-slate-950 text-slate-400'"
              class="p-3 rounded-lg border text-left transition"
            >
              <div class="font-bold text-sm">eXS II ΦΗΜ (Bridge)</div>
              <div class="text-[11px] opacity-80">Απευθείας έκδοση απόδειξης σε eXS II (18080)</div>
            </button>

            <button
              type="button"
              (click)="fiscalMode.set('FHM')"
              [class]="fiscalMode() === 'FHM' ? 'border-sky-500 bg-sky-950/30 text-white' : 'border-slate-800 bg-slate-950 text-slate-400'"
              class="p-3 rounded-lg border text-left transition"
            >
              <div class="font-bold text-sm">Τοπικός ΦΗΜ (Legacy)</div>
              <div class="text-[11px] opacity-80">Αποστολή σε Maranth Local Bridge (/fhm/issue)</div>
            </button>

            <button
              type="button"
              (click)="fiscalMode.set('PROVIDER')"
              [class]="fiscalMode() === 'PROVIDER' ? 'border-violet-500 bg-violet-950/30 text-white' : 'border-slate-800 bg-slate-950 text-slate-400'"
              class="p-3 rounded-lg border text-left transition"
            >
              <div class="font-bold text-sm">Πάροχος myDATA</div>
              <div class="text-[11px] opacity-80">Cloud API σήμανση myDATA</div>
            </button>
          </div>

          @if (fiscalMode() === 'FISCAL_EXS2') {
            <div class="pt-3 border-t border-slate-800 space-y-3">
              <div>
                <label class="block text-xs text-slate-400 mb-1">URL Maranth Bridge (eXS II)</label>
                <div class="flex gap-2">
                  <input
                    type="text"
                    [(ngModel)]="exs2BridgeUrl"
                    placeholder="http://127.0.0.1:18080"
                    class="flex-1 px-3 py-2 text-sm font-mono bg-slate-950 border border-slate-700 rounded-lg text-white focus:outline-none focus:border-amber-500"
                  />
                  <button
                    type="button"
                    (click)="exs2BridgeUrl = 'http://127.0.0.1:18080'"
                    class="px-3 py-2 text-xs font-semibold rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200"
                  >
                    Localhost
                  </button>
                  <button
                    type="button"
                    (click)="exs2BridgeUrl = 'http://192.168.1.50:18080'"
                    class="px-3 py-2 text-xs font-semibold rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200"
                  >
                    LAN IP
                  </button>
                </div>
              </div>

              <div class="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  (click)="testExs2Connection()"
                  [disabled]="isPinging()"
                  class="px-4 py-2 text-xs font-semibold rounded-lg bg-amber-600 hover:bg-amber-500 text-white disabled:opacity-50"
                >
                  {{ isPinging() ? 'Έλεγχος eXS II...' : 'Δοκιμή Σύνδεσης eXS II (/health)' }}
                </button>
              </div>

              @if (pingResult()) {
                <div
                  [class]="pingResult()!.ok ? 'bg-emerald-950/40 border-emerald-600 text-emerald-300' : 'bg-red-950/40 border-red-600 text-red-300'"
                  class="p-3 rounded-lg border text-xs"
                >
                  {{ pingResult()!.message }} ({{ pingResult()!.latencyMs }}ms)
                </div>
              }
            </div>
          }

          @if (fiscalMode() === 'FHM') {
            <div class="pt-3 border-t border-slate-800 space-y-3">
              <div>
                <label class="block text-xs text-slate-400 mb-1">URL Τοπικού ΦΗΜ Bridge</label>
                <input
                  type="text"
                  [(ngModel)]="fhmEndpoint"
                  placeholder="http://127.0.0.1:18080/fhm/issue"
                  class="w-full px-3 py-2 text-sm font-mono bg-slate-950 border border-slate-700 rounded-lg text-white focus:outline-none focus:border-sky-500"
                />
              </div>

              <div class="flex flex-wrap items-center gap-3">
                <select
                  [(ngModel)]="fhmPayloadFormat"
                  class="px-3 py-2 text-xs bg-slate-950 border border-slate-700 rounded-lg text-slate-200"
                >
                  <option value="json">JSON Payload (Go Bridge v2)</option>
                  <option value="form">Form POST (Legacy PHP)</option>
                </select>

                <button
                  type="button"
                  (click)="testFhmConnection()"
                  [disabled]="isPinging()"
                  class="px-4 py-2 text-xs font-semibold rounded-lg bg-sky-600 hover:bg-sky-500 text-white disabled:opacity-50"
                >
                  {{ isPinging() ? 'Έλεγχος...' : 'Δοκιμή Σύνδεσης ΦΗΜ (Ping)' }}
                </button>
              </div>

              @if (pingResult()) {
                <div
                  [class]="pingResult()!.ok ? 'bg-emerald-950/40 border-emerald-600 text-emerald-300' : 'bg-red-950/40 border-red-600 text-red-300'"
                  class="p-3 rounded-lg border text-xs"
                >
                  {{ pingResult()!.message }} ({{ pingResult()!.latencyMs }}ms)
                </div>
              }
            </div>
          }

          <div class="pt-3 flex items-center justify-between">
            <span class="text-xs text-emerald-400">{{ saveBanner() }}</span>
            <button
              type="button"
              (click)="saveSettings()"
              class="px-5 py-2 text-xs font-bold rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white"
            >
              Αποθήκευση Ρυθμίσεων
            </button>
          </div>
        </div>

        <!-- Offline Queue -->
        <div class="bg-slate-900 border border-slate-800 rounded-xl p-5 space-y-3">
          <div class="flex items-center justify-between">
            <h2 class="text-sm font-bold text-white">
              Ουρά Εκκρεμών Παραστατικών ({{ queuedItems().length }})
            </h2>
            <button
              type="button"
              (click)="retryAll()"
              [disabled]="fiscalSync.isFlushing() || queuedItems().length === 0"
              class="px-3 py-1.5 text-xs font-semibold rounded-lg bg-amber-600 hover:bg-amber-500 text-white disabled:opacity-40"
            >
              {{ fiscalSync.isFlushing() ? 'Αποστολή...' : 'Επαναποστολή Όλων' }}
            </button>
          </div>

          @if (queuedItems().length === 0) {
            <p class="text-xs text-slate-400">Δεν υπάρχουν εκκρεμή παραστατικά προς σήμανση.</p>
          } @else {
            <div class="space-y-2">
              @for (item of queuedItems(); track item.localOrderId) {
                <div class="flex items-center justify-between p-3 rounded-lg bg-slate-950 border border-slate-800 text-xs">
                  <div>
                    <div class="font-mono font-bold text-slate-200">
                      {{ item.localOrderId }} ({{ item.receiptType }}) — €{{ item.totalGross.toFixed(2) }}
                    </div>
                    <div class="text-red-400 text-[11px]">{{ item.errorMessage || 'Αναμονή σύνδεσης' }}</div>
                  </div>
                  <button
                    type="button"
                    (click)="deleteQueued(item.localOrderId)"
                    class="px-2 py-1 text-[11px] rounded bg-red-950 text-red-300 hover:bg-red-900"
                  >
                    Διαγραφή
                  </button>
                </div>
              }
            </div>
          }
        </div>
      </div>
    </div>
  `,
})
export class FiscalSettingsComponent implements OnInit {
  public tenantContext = inject(TenantContextService);
  public fiscalSync = inject(FiscalSyncService);
  public fhmBridge = inject(FhmBridgeService);
  public posService = inject(RestaurantPosService);

  public fiscalMode = signal<FiscalMode>('NONE');
  public exs2BridgeUrl = 'http://127.0.0.1:18080';
  public fhmEndpoint = 'http://127.0.0.1:18080/fhm/issue';
  public fhmPayloadFormat: 'json' | 'form' = 'json';
  public isPinging = signal<boolean>(false);
  public pingResult = signal<{ ok: boolean; latencyMs: number; message: string } | null>(null);
  public saveBanner = signal<string>('');
  public queuedItems = signal<FiscalTransaction[]>([]);

  async ngOnInit(): Promise<void> {
    const store = this.tenantContext.activeStore();
    const savedEndpoint = store?.fhmEndpoint || '';
    const initialMode = store?.fiscalMode || this.posService.fiscalMode() || 'NONE';
    this.fiscalMode.set(initialMode);
    this.posService.setFiscalMode(initialMode);

    this.exs2BridgeUrl = this.fhmBridge.bridgeUrl();
    this.fhmEndpoint =
      /^https?:\/\/[^/]+/.test(savedEndpoint) && !savedEndpoint.includes('http//')
        ? savedEndpoint
        : 'http://127.0.0.1:18080/fhm/issue';
    if (store?.fhmPayloadFormat) this.fhmPayloadFormat = store.fhmPayloadFormat;
    await this.loadQueue();
  }

  public saveSettings(): void {
    const cleanFhmUrl =
      /^https?:\/\/[^/]+/.test(this.fhmEndpoint.trim()) && !this.fhmEndpoint.includes('http//')
        ? this.fhmEndpoint.trim()
        : 'http://127.0.0.1:18080/fhm/issue';
    this.fhmEndpoint = cleanFhmUrl;

    const cleanExs2Url = this.exs2BridgeUrl.trim().replace(/\/+$/, '') || 'http://127.0.0.1:18080';
    this.exs2BridgeUrl = cleanExs2Url;
    this.fhmBridge.setBridgeUrl(cleanExs2Url);

    const selectedMode = this.fiscalMode();
    this.posService.setFiscalMode(selectedMode);
    this.tenantContext.updateActiveStoreFiscal({
      fiscalMode: selectedMode,
      fhmEndpoint: cleanFhmUrl,
      fhmPayloadFormat: this.fhmPayloadFormat,
    });

    this.saveBanner.set('Οι ρυθμίσεις αποθηκεύτηκαν.');
    setTimeout(() => this.saveBanner.set(''), 3000);
  }

  public async testExs2Connection(): Promise<void> {
    this.isPinging.set(true);
    const start = performance.now();
    try {
      this.fhmBridge.setBridgeUrl(this.exs2BridgeUrl);
      const ok = await this.fhmBridge.checkHealth();
      const latencyMs = Math.round(performance.now() - start);
      this.pingResult.set({
        ok,
        latencyMs,
        message: ok
          ? 'Επιτυχής σύνδεση με Maranth Bridge (eXS II έτοιμο).'
          : 'Αδυναμία σύνδεσης με Maranth Bridge. Ελέγξτε αν τρέχει το maranth-bridge.exe.',
      });
    } finally {
      this.isPinging.set(false);
    }
  }

  public async testFhmConnection(): Promise<void> {
    this.isPinging.set(true);
    try {
      const res = await this.fiscalSync.pingLocalFhm(this.fhmEndpoint);
      this.pingResult.set(res);
    } finally {
      this.isPinging.set(false);
    }
  }

  public async loadQueue(): Promise<void> {
    this.queuedItems.set(await this.fiscalSync.getQueuedItems());
  }

  public async retryAll(): Promise<void> {
    await this.fiscalSync.flushQueue();
    await this.loadQueue();
  }

  public async deleteQueued(localOrderId: string): Promise<void> {
    await this.fiscalSync.removeQueuedItem(localOrderId);
    await this.loadQueue();
  }
}