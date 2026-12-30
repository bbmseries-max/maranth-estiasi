// src/app/shared/components/open-vault-modal/open-vault-modal.component.ts

import { Component, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RestaurantPosService } from '../../../core/services/restaurant-pos.service';

@Component({
  selector: 'app-open-vault-modal',
  standalone: true,
  imports: [CommonModule],
  template: `
    @if (posService.openVaultModalRequested() && posService.currentEmployee(); as emp) {
      <div class="fixed inset-0 z-[9999] flex items-center justify-center bg-black/70 backdrop-blur-sm p-4">
        <div class="w-full max-w-md rounded-2xl bg-slate-900 border border-slate-700 p-6 text-white shadow-2xl">
          <h3 class="text-xl font-bold mb-1">Άνοιγμα Ταμείου</h3>
          <p class="text-sm text-slate-400 mb-4">{{ emp.name }}</p>

          @if (posService.vaultGuardMessage(); as msg) {
            <p class="mb-4 rounded-xl bg-amber-500/15 border border-amber-500/40 px-3 py-2 text-sm text-amber-200">
              {{ msg }}
            </p>
          }

          <div class="grid grid-cols-3 gap-2 mb-4">
            <button
              type="button"
              (click)="selectPresetFloat(0)"
              [class.border-amber-500]="floatInput() === 0"
              class="rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-600 py-2.5 text-sm font-semibold transition">
              €0
            </button>
            <button
              type="button"
              (click)="selectPresetFloat(20)"
              [class.border-amber-500]="floatInput() === 20"
              class="rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-600 py-2.5 text-sm font-semibold transition">
              €20
            </button>
            <button
              type="button"
              (click)="selectPresetFloat(50)"
              [class.border-amber-500]="floatInput() === 50"
              class="rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-600 py-2.5 text-sm font-semibold transition">
              €50
            </button>
          </div>

          <label class="block text-xs font-semibold uppercase tracking-wider text-slate-400 mb-5">
            Αρχικό Ταμείο (Ρέστα €)
            <input
              type="number"
              min="0"
              step="0.5"
              [value]="floatInput()"
              (input)="onFloatChange($event)"
              class="mt-1.5 w-full rounded-xl bg-slate-950 border border-slate-700 px-3.5 py-2.5 text-base font-bold text-white focus:outline-none focus:border-amber-500"
            />
          </label>

          <div class="flex items-center justify-end gap-3">
            <button
              type="button"
              (click)="posService.dismissOpenVaultModal()"
              class="rounded-xl bg-slate-800 hover:bg-slate-700 px-4 py-2.5 text-sm font-semibold text-slate-300 transition">
              Ακύρωση
            </button>
            <button
              type="button"
              [disabled]="posService.isOpeningVault()"
              (click)="submitStartVault()"
              class="rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 px-5 py-2.5 text-sm font-bold text-white transition">
              {{ posService.isOpeningVault() ? 'Άνοιγμα...' : 'Έναρξη Ταμείου' }}
            </button>
          </div>
        </div>
      </div>
    }
  `
})
export class OpenVaultModalComponent {
  public readonly posService = inject(RestaurantPosService);
  public readonly floatInput = signal<number>(50);

  public selectPresetFloat(amount: number): void {
    this.floatInput.set(Math.max(0, amount));
  }

  public onFloatChange(event: Event): void {
    const val = Number((event.target as HTMLInputElement).value);
    this.floatInput.set(Number.isFinite(val) && val >= 0 ? val : 0);
  }

  public async submitStartVault(): Promise<void> {
    const amount = Math.max(0, Number(this.floatInput()) || 0);
    await this.posService.confirmOpenVaultWithFloat(amount);
  }
}