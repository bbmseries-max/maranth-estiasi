export type FiscalMode = 'NONE' | 'FHM' | 'PROVIDER' | 'FISCAL_EXS2';
export type FiscalDocumentType = '11.1' | '11.2'; // 11.1 = ΑΛΠ (Takeaway), 11.2 = ΑΠΥ (Dine-in)

export interface FiscalVatLine {
  rate: number;
  net: number;
  vat: number;
}

export interface FiscalItemLine {
  name: string;
  quantity: number;
  price: number;
  vatRate: number;
}

export interface FiscalTransaction {
  id?: string;
  localOrderId: string;
  storeCode: string;
  timestamp: number;
  fiscalMode: FiscalMode;
  receiptType: FiscalDocumentType;
  paymentMethod: 'CASH' | 'CARD' | 'DEBT' | 'SPLIT';
  totalGross: number;
  vatAmounts: FiscalVatLine[];
  items: FiscalItemLine[];
  status: 'pending_fiscal' | 'completed' | 'failed';
  retryCount: number;
  signature?: string;
  mark?: string;
  uid?: string;
  qrUrl?: string;
  errorMessage?: string;
}