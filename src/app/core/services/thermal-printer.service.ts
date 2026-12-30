// src/app/core/services/thermal-printer.service.ts

import { Injectable, inject } from '@angular/core';
import { DailyZReportSnapshot, WaiterVaultSession } from '../modals/restaurant-pos.modals';
import { TenantContextService } from './tenant-context.service';
import { FiscalTransaction } from '../modals/fiscal.model';

@Injectable({
  providedIn: 'root'
})
export class ThermalPrinterService {
  private tenantContext = inject(TenantContextService);

  private getStoreHeaderHtml(subtitle: string = 'Καφέ - Εστιατόριο - Bar'): string {
    const store = this.tenantContext.activeStore();
    const name = store?.name || 'Maranth Estiasi';
    const icon = store?.icon || '☕';

    const addressParts = [store?.address, store?.city].filter(Boolean);
    const addressLine = addressParts.length > 0 ? addressParts.join(' • ') : '';

    const taxParts: string[] = [];
    if (store?.afm) taxParts.push(`ΑΦΜ: <strong>${store.afm}</strong>`);
    if (store?.doy) taxParts.push(`ΔΟΥ: ${store.doy}`);
    const taxLine = taxParts.join(' • ');

    const phoneLine = store?.phone ? `Τηλ: ${store.phone}` : '';

    return `
      <div class="text-center">
        <div class="header-title">${icon} ${name.toUpperCase()}</div>
        <div style="font-size: 11px; font-weight: bold; margin-top: 2px;">${subtitle}</div>
        ${addressLine ? `<div style="font-size: 10px; color: #333; margin-top: 2px;">${addressLine}</div>` : ''}
        ${taxLine ? `<div style="font-size: 10px; color: #111; margin-top: 1px;">${taxLine}</div>` : ''}
        ${phoneLine ? `<div style="font-size: 10px; color: #444;">${phoneLine}</div>` : ''}
      </div>
    `;
  }

 /**
   * Prints 80mm Waiter Vault Handover Receipt
   */
  public printVaultReceipt(vault: WaiterVaultSession, handedCash?: number): void {
    const dateStr = new Date().toLocaleString('el-GR');
    const expectedCash = (vault.startingFloat || 0) + (vault.cashCollected || 0);
    const actual = handedCash !== undefined ? handedCash : expectedCash;
    const variance = actual - expectedCash;

    const printWin = window.open('', '_blank', 'width=400,height=650');
    if (!printWin) {
      console.warn('[ThermalPrinter] Popup blocked for vault handover receipt.');
      return;
    }

    printWin.document.write(`
      <!DOCTYPE html>
      <html lang="el">
      <head>
        <meta charset="UTF-8">
        <title>Δελτίο Ταμείου - ${vault.waiterName}</title>
        <style>
          @page { size: 80mm auto; margin: 0; }
          body {
            font-family: 'Courier New', Courier, monospace;
            width: 72mm;
            margin: 0 auto;
            padding: 12px 4px;
            color: #000;
            font-size: 12px;
            line-height: 1.3;
          }
          .text-center { text-align: center; }
          .font-bold { font-weight: bold; }
          .divider { border-top: 1px dashed #000; margin: 8px 0; }
          .item-row { display: flex; justify-content: space-between; margin-bottom: 4px; }
          .header-title { font-size: 15px; font-weight: bold; }
          .sig-box { margin-top: 24px; display: flex; justify-content: space-between; font-size: 10px; }
        </style>
      </head>
      <body>
        ${this.getStoreHeaderHtml('ΔΕΛΤΙΟ ΠΑΡΑΔΟΣΗΣ ΤΑΜΕΙΟΥ')}
        <div class="divider"></div>
        <div><strong>Σερβιτόρος:</strong> ${vault.waiterName}</div>
        <div><strong>Έναρξη:</strong> ${new Date(vault.openedAt).toLocaleString('el-GR')}</div>
        <div><strong>Έκδοση:</strong> ${dateStr}</div>
        <div class="divider"></div>
        <div class="item-row">
          <span>Αρχικό Ταμείο (Ρέστα):</span>
          <span>€${(vault.startingFloat || 0).toFixed(2)}</span>
        </div>
        <div class="item-row">
          <span>Εισπράξεις Μετρητών:</span>
          <span>€${(vault.cashCollected || 0).toFixed(2)}</span>
        </div>
        <div class="item-row">
          <span>Εισπράξεις Καρτών (POS):</span>
          <span>€${(vault.cardCollected || 0).toFixed(2)}</span>
        </div>
        <div class="divider"></div>
        <div class="item-row font-bold">
          <span>Αναμενόμενα Μετρητά:</span>
          <span>€${expectedCash.toFixed(2)}</span>
        </div>
        <div class="item-row font-bold">
          <span>Παραδοθέντα Μετρητά:</span>
          <span>€${actual.toFixed(2)}</span>
        </div>
        <div class="item-row font-bold">
          <span>Απόκλιση / Διαφορά:</span>
          <span>${variance >= 0 ? '+' : ''}€${variance.toFixed(2)}</span>
        </div>
        <div class="divider"></div>
        <div class="sig-box">
          <div>___________________<br>Υπογραφή Σερβιτόρου</div>
          <div>___________________<br>Υπογραφή Manager</div>
        </div>
        <div class="text-center" style="margin-top: 20px; font-size: 10px;">
          *** ΕΣΩΤΕΡΙΚΗ ΧΡΗΣΗ ΤΑΜΕΙΟΥ ***
        </div>
        <script>
          window.addEventListener('load', function() {
            setTimeout(function() {
              window.focus();
              window.print();
            }, 150);
          });
          window.addEventListener('afterprint', function() {
            setTimeout(function() { window.close(); }, 200);
          });
        </script>
      </body>
      </html>
    `);
    printWin.document.close();
  }

  /**
   * Prints 80mm Table Bill / Proforma Receipt (Προτιμολόγιο / Λογαριασμός)
   */
  public printTableBillReceipt(
    tableNumber: number | string,
    tableName: string,
    items: Array<{ productName?: string; name?: string; quantity: number; finalItemPrice?: number; unitPrice?: number; price?: number; status?: string; modifiers?: any[] }>,
    grandTotal: number,
    waiterName: string = 'Σερβιτόρος'
  ): void {
    const activeItems = items.filter(i => i.status !== 'VOIDED');
    const subtotalNet = Number((grandTotal / 1.13).toFixed(2));
    const vatAmount = Number((grandTotal - subtotalNet).toFixed(2));
    const dateStr = new Date().toLocaleString('el-GR');

    const printWin = window.open('', '_blank', 'width=400,height=650');
    if (printWin) {
      const itemsRowsHtml = activeItems.map(item => {
        const name = item.productName || item.name || 'Προϊόν';
        const qty = item.quantity || 1;
        const rawPrice = item.finalItemPrice ?? item.unitPrice ?? item.price ?? 0;
        const total = Number((rawPrice * qty).toFixed(2));
        
        let modHtml = '';
        if (item.modifiers && Array.isArray(item.modifiers) && item.modifiers.length > 0) {
          const modText = item.modifiers.map(m => m.optionName || m.name || '').filter(Boolean).join(', ');
          if (modText) {
            modHtml = `<div style="font-size: 10px; color: #444; padding-left: 10px;">↳ ${modText}</div>`;
          }
        }

        return `
          <div style="margin-bottom: 4px;">
            <div style="display: flex; justify-content: space-between;">
              <span>${qty}x ${name}</span>
              <span>€${total.toFixed(2)}</span>
            </div>
            ${modHtml}
          </div>
        `;
      }).join('');

      printWin.document.write(`
        <!DOCTYPE html>
        <html lang="el">
        <head>
          <meta charset="UTF-8">
          <title>Λογαριασμός - Τραπέζι #${tableNumber}</title>
          <style>
            @page { size: 80mm auto; margin: 0; }
            body {
              font-family: 'Courier New', Courier, monospace;
              width: 72mm;
              margin: 0 auto;
              padding: 12px 4px;
              color: #000;
              font-size: 12px;
              line-height: 1.3;
            }
            .text-center { text-align: center; }
            .font-bold { font-weight: bold; }
            .divider { border-top: 1px dashed #000; margin: 8px 0; }
            .item-row { display: flex; justify-content: space-between; margin-bottom: 4px; }
            .header-title { font-size: 16px; font-weight: bold; }
          </style>
        </head>
        <body>
          ${this.getStoreHeaderHtml('ΠΡΟΛΟΓΑΡΙΑΣΜΟΣ / ΕΝΗΜΕΡΩΤΙΚΟ')}
          <div class="divider"></div>
          <div><strong>ΤΡΑΠΕΖΙ:</strong> #${tableNumber} (${tableName})</div>
          <div><strong>Σερβιτόρος:</strong> ${waiterName}</div>
          <div><strong>Ημερομηνία:</strong> ${dateStr}</div>
          <div class="divider"></div>
          
          <div class="text-center font-bold" style="margin-bottom: 6px;">--- ΠΑΡΑΓΓΕΛΙΑ ---</div>
          ${itemsRowsHtml}
          
          <div class="divider"></div>
          <div class="item-row">
            <span>Καθαρή Αξία:</span>
            <span>€${subtotalNet.toFixed(2)}</span>
          </div>
          <div class="item-row">
            <span>Φ.Π.Α.:</span>
            <span>€${vatAmount.toFixed(2)}</span>
          </div>
          <div class="divider"></div>
          <div class="item-row font-bold" style="font-size: 15px;">
            <span>ΠΛΗΡΩΤΕΟ ΠΟΣΟ:</span>
            <span>€${grandTotal.toFixed(2)}</span>
          </div>
          <div class="divider"></div>
          <div class="text-center" style="margin-top: 15px; font-size: 10px;">
            ΔΕΝ ΑΠΟΤΕΛΕΙ ΝΟΜΙΜΗ ΑΠΟΔΕΙΞΗ<br>
            ΕΥΧΑΡΙΣΤΟΥΜΕ ΓΙΑ ΤΗΝ ΠΡΟΤΙΜΗΣΗ ΣΑΣ!
          </div>
          <script>
            window.onload = function() {
              window.print();
              setTimeout(function() { window.close(); }, 500);
            };
          </script>
        </body>
        </html>
      `);
      printWin.document.close();
    }
  }

  /**
   * Prints 80mm X-Report (interim/preview) or Z-Report (final day-close snapshot)
   */
  public printReport(z: DailyZReportSnapshot, mode: 'X' | 'Z' = 'Z'): void {
    const isX = mode === 'X';
    const docTitle = isX ? `X-REPORT - ${z.dateStr}` : `Z-REPORT - ${z.dateStr}`;
    const headerSubtitle = isX
      ? 'ΕΝΔΙΑΜΕΣΗ ΑΝΑΦΟΡΑ X-REPORT (ΜΗ ΤΕΛΙΚΗ)'
      : 'ΗΜΕΡΗΣΙΑ ΑΝΑΦΟΡΑ Z-REPORT';
    const footerLabel = isX
      ? '*** ΤΕΛΟΣ ΕΝΔΙΑΜΕΣΗΣ ΑΝΑΦΟΡΑΣ X ***'
      : '*** ΤΕΛΟΣ ΗΜΕΡΗΣΙΑΣ ΑΝΑΦΟΡΑΣ Z ***';

    const printWin = window.open('', '_blank', 'width=400,height=650');
    if (!printWin) {
      console.warn(`[ThermalPrinter] Popup blocked for ${mode}-Report.`);
      return;
    }

    printWin.document.write(`
      <!DOCTYPE html>
      <html lang="el">
      <head>
        <meta charset="UTF-8">
        <title>${docTitle}</title>
        <style>
          @page { size: 80mm auto; margin: 0; }
          body {
            font-family: 'Courier New', Courier, monospace;
            width: 72mm;
            margin: 0 auto;
            padding: 12px 4px;
            color: #000;
            font-size: 12px;
            line-height: 1.3;
          }
          .text-center { text-align: center; }
          .font-bold { font-weight: bold; }
          .divider { border-top: 1px dashed #000; margin: 8px 0; }
          .item-row { display: flex; justify-content: space-between; margin-bottom: 4px; }
          .header-title { font-size: 16px; font-weight: bold; }
        </style>
      </head>
      <body>
        ${this.getStoreHeaderHtml(headerSubtitle)}
        <div class="divider"></div>
        <div><strong>Ημερομηνία:</strong> ${z.dateStr}</div>
        <div><strong>Έκδοση:</strong> ${new Date(z.timestamp).toLocaleString('el-GR')}</div>
        <div><strong>Υπεύθυνος:</strong> ${z.closedByEmployeeName}</div>
        <div class="divider"></div>
        <div class="text-center font-bold">--- ΑΝΑΛΥΣΗ ΕΙΣΠΡΑΞΕΩΝ ---</div>
        <div class="item-row">
          <span>Εισπράξεις Μετρητών:</span>
          <span>€${z.totalCash.toFixed(2)}</span>
        </div>
        <div class="item-row">
          <span>Εισπράξεις Καρτών (POS):</span>
          <span>€${z.totalCard.toFixed(2)}</span>
        </div>
        <div class="item-row font-bold">
          <span>ΣΥΝΟΛΟ ΤΖΙΡΟΥ:</span>
          <span>€${z.totalGrossRevenue.toFixed(2)}</span>
        </div>
        <div class="divider"></div>
        <div class="text-center font-bold">--- ΑΝΑΛΥΣΗ ΦΠΑ ---</div>
        <div class="item-row">
          <span>Καθαρά 13%:</span>
          <span>€${z.net13.toFixed(2)}</span>
        </div>
        <div class="item-row">
          <span>ΦΠΑ 13%:</span>
          <span>€${z.vat13.toFixed(2)}</span>
        </div>
        <div class="item-row">
          <span>Καθαρά 24%:</span>
          <span>€${z.net24.toFixed(2)}</span>
        </div>
        <div class="item-row">
          <span>ΦΠΑ 24%:</span>
          <span>€${z.vat24.toFixed(2)}</span>
        </div>
        <div class="divider"></div>
        <div class="item-row font-bold">
          <span>ΣΥΝΟΛΟ ΚΑΘΑΡΗΣ ΑΞΙΑΣ:</span>
          <span>€${z.totalNetRevenue.toFixed(2)}</span>
        </div>
        <div class="item-row font-bold">
          <span>ΣΥΝΟΛΟ ΦΠΑ:</span>
          <span>€${z.totalVatLiability.toFixed(2)}</span>
        </div>
        <div class="divider"></div>
        <div class="text-center font-bold">--- ΑΝΑΛΥΣΗ myDATA (11.1 / 11.2) ---</div>
        <div class="item-row">
          <span>11.1 ΑΛΠ (Takeaway / Λιανική) [${(z as any).alp11_1Count || 0}]:</span>
          <span>€${Number((z as any).alp11_1Total || 0).toFixed(2)}</span>
        </div>
        <div class="item-row">
          <span>11.2 ΑΠΥ (Εστίαση / Τραπέζια) [${(z as any).apy11_2Count || 0}]:</span>
          <span>€${Number((z as any).apy11_2Total || 0).toFixed(2)}</span>
        </div>
        <div class="divider"></div>
        <div class="text-center" style="margin-top: 15px; font-size: 10px;">
          ${footerLabel}
        </div>
        <script>
          window.onload = function() {
            window.print();
            setTimeout(function() { window.close(); }, 500);
          };
        </script>
      </body>
      </html>
    `);
    printWin.document.close();
  }

  public printXReport(z: DailyZReportSnapshot): void {
    this.printReport(z, 'X');
  }

  public printZReport(z: DailyZReportSnapshot): void {
    this.printReport(z, 'Z');
  }

  public printFiscalReceipt(
    tx: FiscalTransaction,
    tableLabel: string,
    waiterName: string = 'Ταμείο'
  ): void {
    const isSigned = Boolean(tx.signature || tx.mark);
    const title = isSigned
      ? tx.receiptType === '11.1'
        ? 'ΑΠΟΔΕΙΞΗ ΛΙΑΝΙΚΗΣ ΠΩΛΗΣΗΣ (11.1)'
        : 'ΑΠΟΔΕΙΞΗ ΠΑΡΟΧΗΣ ΥΠΗΡΕΣΙΩΝ (11.2)'
      : tx.receiptType === '11.1'
        ? 'ΑΠΟΔΕΙΞΗ ΛΙΑΝΙΚΗΣ (ΜΗ ΣΗΜΑΣΜΕΝΗ 11.1)'
        : 'ΑΠΟΔΕΙΞΗ ΥΠΗΡΕΣΙΩΝ (ΜΗ ΣΗΜΑΣΜΕΝΗ 11.2)';

    const qrImageUrl = tx.qrUrl
      ? `https://api.qrserver.com/v1/create-qr-code/?size=130x130&data=${encodeURIComponent(tx.qrUrl)}`
      : '';

    const itemsHtml = tx.items
      .map(
        (i) => `
        <div class="item-row">
          <span>${i.quantity}x ${i.name} (${i.vatRate}%)</span>
          <span>€${(i.price * i.quantity).toFixed(2)}</span>
        </div>`
      )
      .join('');

    const vatHtml = tx.vatAmounts
      .map(
        (v) => `
        <div class="item-row" style="font-size:11px;">
          <span>ΦΠΑ ${v.rate}% (Καθ: €${v.net.toFixed(2)})</span>
          <span>€${v.vat.toFixed(2)}</span>
        </div>`
      )
      .join('');

    const printWin = window.open('', '_blank', 'width=400,height=700');
    if (!printWin) {
      console.warn('[ThermalPrinter] Popup blocked for receipt print.');
      return;
    }

    printWin.document.write(`
      <!DOCTYPE html>
      <html lang="el">
      <head>
        <meta charset="UTF-8">
        <title>${title}</title>
        <style>
          @page { size: 80mm auto; margin: 0; }
          body { font-family: 'Courier New', monospace; width: 72mm; margin: 0 auto; padding: 10px 4px; font-size: 12px; color: #000; }
          .text-center { text-align: center; }
          .font-bold { font-weight: bold; }
          .divider { border-top: 1px dashed #000; margin: 7px 0; }
          .item-row { display: flex; justify-content: space-between; margin-bottom: 3px; }
          .header-title { font-size: 15px; font-weight: bold; }
        </style>
      </head>
      <body>
        ${this.getStoreHeaderHtml(title)}
        <div class="divider"></div>
        <div><strong>Παραστατικό:</strong> ${tx.localOrderId}</div>
        <div><strong>Θέση:</strong> ${tableLabel} | <strong>Χειριστής:</strong> ${waiterName}</div>
        <div><strong>Ημ/νία:</strong> ${new Date(tx.timestamp).toLocaleString('el-GR')}</div>
        <div><strong>Πληρωμή:</strong> ${tx.paymentMethod}</div>
        <div class="divider"></div>
        ${itemsHtml}
        <div class="divider"></div>
        ${vatHtml}
        <div class="divider"></div>
        <div class="item-row font-bold" style="font-size:15px;">
          <span>ΣΥΝΟΛΟ:</span>
          <span>€${tx.totalGross.toFixed(2)}</span>
        </div>
        <div class="divider"></div>
        ${
          isSigned
            ? `<div style="font-size:10px; word-break:break-all;">
                ${tx.signature ? `<div><strong>ΠΑΗΨΣ:</strong> ${tx.signature}</div>` : ''}
                ${tx.mark ? `<div><strong>ΜΑΡΚ:</strong> ${tx.mark}</div>` : ''}
                ${tx.uid ? `<div><strong>UID:</strong> ${tx.uid}</div>` : ''}
              </div>
              ${qrImageUrl ? `<div class="text-center" style="margin-top:8px;"><img src="${qrImageUrl}" width="120" height="120" /></div>` : ''}`
            : `<div class="text-center" style="font-size:10px;">
                ${tx.fiscalMode === 'FHM' ? 'ΕΚΚΡΕΜΕΙ ΣΗΜΑΝΣΗ ΦΗΜ (OFFLINE QUEUE)' : 'ΜΗ ΦΟΡΟΛΟΓΙΚΟ ΠΑΡΑΣΤΑΤΙΚΟ'}
              </div>`
        }
        <div class="text-center" style="margin-top:12px; font-size:10px;">ΕΥΧΑΡΙΣΤΟΥΜΕ!</div>
        <script>
          window.addEventListener('load', function() {
            setTimeout(function() {
              window.focus();
              window.print();
            }, 150);
          });
          window.addEventListener('afterprint', function() {
            setTimeout(function() { window.close(); }, 200);
          });
        </script>
      </body>
      </html>
    `);
    printWin.document.close();
  }
}