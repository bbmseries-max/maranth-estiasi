import { Injectable, signal } from '@angular/core';

export interface FhmBridgePreset {
  label: string;
  url: string;
}

export interface FhmReceiptItemPayload {
  name: string;
  quantity: number;
  price: number;
  vatRate: number; // 1 = 6%, 2 = 13%, 3 = 24%, 4 = 0%
}

export interface FhmIssueRequest {
  paymentMethod: 'CASH' | 'CARD';
  totalAmount: number;
  items: FhmReceiptItemPayload[];
}

export interface FhmIssueResult {
  ok: boolean;
  signature?: string;
  error?: string;
}

@Injectable({
  providedIn: 'root'
})
export class FhmBridgeService {
  private readonly STORAGE_KEY = 'maranth_fhm_bridge_url';
  private readonly DEFAULT_URL = 'http://127.0.0.1:18080';

  public readonly presets: FhmBridgePreset[] = [
    { label: 'Localhost (127.0.0.1)', url: 'http://127.0.0.1:18080' },
    { label: 'LAN Cashier (192.168.1.50)', url: 'http://192.168.1.50:18080' }
  ];

  public bridgeUrl = signal<string>(this.loadBridgeUrl());
  public status = signal<'checking' | 'online' | 'offline'>('offline');
  private monitorTimer: ReturnType<typeof setInterval> | null = null;

  private loadBridgeUrl(): string {
    if (typeof window === 'undefined') return this.DEFAULT_URL;
    return window.localStorage.getItem(this.STORAGE_KEY) || this.DEFAULT_URL;
  }

  public setBridgeUrl(url: string): void {
    const cleaned = url.trim().replace(/\/+$/, '') || this.DEFAULT_URL;
    this.bridgeUrl.set(cleaned);
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(this.STORAGE_KEY, cleaned);
    }
    void this.checkHealth();
  }

  public async checkHealth(): Promise<boolean> {
    this.status.set('checking');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);

    try {
      const res = await fetch(`${this.bridgeUrl()}/health`, {
        method: 'GET',
        signal: controller.signal
      });
      const ok = res.ok;
      this.status.set(ok ? 'online' : 'offline');
      return ok;
    } catch {
      this.status.set('offline');
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  public startHealthMonitor(isEnabledFn: () => boolean, intervalMs = 15000): void {
    this.stopHealthMonitor();

    const tick = () => {
      if (isEnabledFn()) {
        void this.checkHealth();
      } else {
        this.status.set('offline');
      }
    };

    tick();
    this.monitorTimer = setInterval(tick, intervalMs);
  }

  public stopHealthMonitor(): void {
    if (this.monitorTimer) {
      clearInterval(this.monitorTimer);
      this.monitorTimer = null;
    }
  }

  public async issueReceipt(payload: FhmIssueRequest): Promise<FhmIssueResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);

    try {
      const res = await fetch(`${this.bridgeUrl()}/api/fiscal/receipt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok || data?.ok === false) {
        return {
          ok: false,
          error: data?.error || `Bridge HTTP ${res.status}`
        };
      }

      return {
        ok: true,
        signature: data?.signature
      };
    } catch (err: unknown) {
      const message =
        err instanceof Error && err.name === 'AbortError'
          ? 'Timeout επικοινωνίας με τον ΦΗΜ Bridge (10s).'
          : 'Αδυναμία σύνδεσης με το Maranth FHM Bridge.';
      return { ok: false, error: message };
    } finally {
      clearTimeout(timer);
    }
  }
}