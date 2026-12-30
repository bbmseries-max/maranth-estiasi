import { Injectable, inject, signal } from '@angular/core';
import { HttpClient, HttpHeaders, HttpParams } from '@angular/common/http';
import { firstValueFrom, timeout } from 'rxjs';
import { FiscalTransaction, FiscalMode } from '../modals/fiscal.model';
import { TenantContextService } from './tenant-context.service';

export interface LocalFhmResponse {
  success?: boolean;
  signature?: string;
  pahps?: string;
  mark?: string;
  uid?: string;
  qrUrl?: string;
  error?: string;
  errorMessage?: string;
}

export function isLocalFhmMode(mode: FiscalMode | undefined): boolean {
  return mode === 'FHM' || mode === 'FISCAL_EXS2';
}

@Injectable({
  providedIn: 'root',
})
export class FiscalSyncService {
  private http = inject(HttpClient);
  private tenantContext = inject(TenantContextService);
  private readonly QUEUE_KEY = 'maranth_estiasi_fiscal_queue';

  public isOnline = signal<boolean>(navigator.onLine);
  public pendingCount = signal<number>(0);
  public isFlushing = signal<boolean>(false);

  constructor() {
    this.refreshPendingCount();

    window.addEventListener('online', () => {
      this.isOnline.set(true);
      this.flushQueue();
    });

    window.addEventListener('offline', () => {
      this.isOnline.set(false);
    });
  }

  private resolveEndpoint(endpoint?: string): string {
    const candidate = (
      endpoint ||
      this.tenantContext.activeStore()?.fhmEndpoint ||
      ''
    ).trim();

    if (/^https?:\/\/[^/]+/.test(candidate) && !candidate.includes('http//')) {
      return candidate;
    }
    return 'http://127.0.0.1:18080/fhm/issue';
  }

  public async processSale(
    transaction: Omit<FiscalTransaction, 'status' | 'retryCount'>
  ): Promise<FiscalTransaction> {
    const store = this.tenantContext.activeStore();
    const mode: FiscalMode = store?.fiscalMode || 'NONE';

    const record: FiscalTransaction = {
      ...transaction,
      id: transaction.localOrderId,
      fiscalMode: mode,
      status: 'pending_fiscal',
      retryCount: 0,
    };

    if (mode === 'NONE') {
      record.status = 'completed';
      return record;
    }

    if (mode === 'FHM') {
      const endpoint = this.resolveEndpoint(store?.fhmEndpoint);
      const payloadFormat = store?.fhmPayloadFormat || 'json';

      try {
        const fhmResponse = await this.dispatchToLocalFhm(endpoint, record, payloadFormat);
        record.status = 'completed';
        record.signature = fhmResponse.signature ?? fhmResponse.pahps ?? '';
        record.qrUrl = fhmResponse.qrUrl ?? '';
        if (fhmResponse.mark) record.mark = fhmResponse.mark;
        if (fhmResponse.uid) record.uid = fhmResponse.uid;
        return record;
      } catch (err: unknown) {
        console.error('[ΦΗΜ Hardware Error]', err);
        record.errorMessage = err instanceof Error ? err.message : 'ΦΗΜ connection failed';
        this.enqueue(record);
        return record;
      }
    }

    // PROVIDER mode
    if (this.isOnline()) {
      try {
        const providerRes = await firstValueFrom(
          this.http
            .post<{ mark: string; uid: string; qrUrl: string }>('/api/fiscal/issue-receipt', record)
            .pipe(timeout(8000))
        );
        record.status = 'completed';
        record.mark = providerRes.mark;
        record.uid = providerRes.uid;
        record.qrUrl = providerRes.qrUrl;
        return record;
      } catch (err: unknown) {
        record.errorMessage = err instanceof Error ? err.message : 'Provider offline';
        this.enqueue(record);
        return record;
      }
    }

    this.enqueue(record);
    return record;
  }

  public async pingLocalFhm(
    endpoint?: string
  ): Promise<{ ok: boolean; latencyMs: number; message: string }> {
    const target = this.resolveEndpoint(endpoint);
    const start = performance.now();
    try {
      await firstValueFrom(
        this.http.get(`${target}?ping=1`, { responseType: 'text' }).pipe(timeout(3000))
      );
      return {
        ok: true,
        latencyMs: Math.round(performance.now() - start),
        message: 'Ο τοπικός ΦΗΜ Bridge ανταποκρίνεται κανονικά.',
      };
    } catch (err: unknown) {
      return {
        ok: false,
        latencyMs: Math.round(performance.now() - start),
        message:
          err instanceof Error
            ? `Αδυναμία σύνδεσης: ${err.message}`
            : 'Δεν βρέθηκε τοπικός ΦΗΜ Bridge',
      };
    }
  }

  private async dispatchToLocalFhm(
    endpoint: string,
    record: FiscalTransaction,
    format: 'json' | 'form' = 'json'
  ): Promise<LocalFhmResponse> {
    if (format === 'form') {
      const body = new HttpParams().set('payload', JSON.stringify(record));
      const headers = new HttpHeaders({
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
      });
      const res = await firstValueFrom(
        this.http.post<LocalFhmResponse>(endpoint, body.toString(), { headers }).pipe(timeout(15000))
      );
      if (res?.success === false) {
        throw new Error(res.errorMessage || res.error || 'Ο ΦΗΜ απέρριψε τη σήμανση');
      }
      return res;
    }

    const res = await firstValueFrom(
      this.http.post<LocalFhmResponse>(endpoint, record).pipe(timeout(15000))
    );
    if (res?.success === false) {
      throw new Error(res.errorMessage || res.error || 'Ο ΦΗΜ απέρριψε τη σήμανση');
    }
    return res;
  }

  private readQueue(): FiscalTransaction[] {
    try {
      const raw = localStorage.getItem(this.QUEUE_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  }

  private getQueueKey(): string {
  const tenantId = (
    this.tenantContext.currentTenantId?.() ||
    localStorage.getItem('active_tenant_id') ||
    'coffee-shop-demo'
  ).trim();
  return `${this.QUEUE_KEY}_${tenantId}`;
}

  private writeQueue(items: FiscalTransaction[]): void {
    localStorage.setItem(this.QUEUE_KEY, JSON.stringify(items));
    this.pendingCount.set(items.length);
  }

  public refreshPendingCount(): void {
    this.pendingCount.set(this.readQueue().length);
  }

  public async getQueuedItems(): Promise<FiscalTransaction[]> {
    return this.readQueue();
  }

  public async removeQueuedItem(localOrderId: string): Promise<void> {
    const next = this.readQueue().filter((i) => i.localOrderId !== localOrderId);
    this.writeQueue(next);
  }

  private enqueue(record: FiscalTransaction): void {
    const queue = this.readQueue().filter((i) => i.localOrderId !== record.localOrderId);
    queue.push(record);
    this.writeQueue(queue);
  }

  public async flushQueue(): Promise<void> {
    if (this.isFlushing()) return;
    const pending = this.readQueue();
    if (pending.length === 0) return;

    this.isFlushing.set(true);
    try {
      const store = this.tenantContext.activeStore();
      const endpoint = this.resolveEndpoint(store?.fhmEndpoint);
      const payloadFormat = store?.fhmPayloadFormat || 'json';
      const remaining: FiscalTransaction[] = [];

      for (const item of pending) {
        try {
          if (item.fiscalMode === 'FHM') {
            await this.dispatchToLocalFhm(endpoint, item, payloadFormat);
          } else {
            await firstValueFrom(
              this.http.post('/api/fiscal/issue-receipt', item).pipe(timeout(8000))
            );
          }
        } catch (err: unknown) {
          item.retryCount = (item.retryCount || 0) + 1;
          item.status = 'failed';
          item.errorMessage = err instanceof Error ? err.message : 'Retry failed';
          remaining.push(item);
        }
      }
      this.writeQueue(remaining);
    } finally {
      this.isFlushing.set(false);
    }
  }
}