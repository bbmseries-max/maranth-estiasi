// src/app/core/modals/financial.modal.ts

import { TableOrderItem } from './order.modal';

export interface WaiterVaultSession {
  id: string;
  tenantId?: string;
  storeId?: string;
  shiftLogId: string;
  waiterId: string;
  waiterName: string;
  openedAt: string;
  closedAt?: string;
  startingFloat: number;
  cashCollected: number;
  cardCollected: number;
  startingCash?: number;
  expectedCash?: number;
  cashHandedOver?: number;
  cashVariance?: number;
  notes?: string;
  status: 'OPEN' | 'CLOSED';
}

export interface AuditLog {
  id: string;
  tenantId?: string;
  storeId?: string;
  timestamp: string;
  employeeId: string;
  employeeName: string;
  action: string;
  tableNumber?: string | number;
  details: string;
}

export interface DailyZReportSnapshot {
  id: string;
  tenantId?: string;
  storeId?: string;
  dateStr: string;
  timestamp: string;
  closedByEmployeeId: string;
  closedByEmployeeName: string;
  totalCash: number;
  totalCard: number;
  totalGrossRevenue: number;
  net13: number;
  vat13: number;
  net24: number;
  vat24: number;
  totalNetRevenue: number;
  totalVatLiability: number;
}

export type PaymentMethod = 'CASH' | 'CARD' | 'SPLIT' ;
export type FiscalSyncStatus = 'PENDING' | 'SENT' | 'FAILED' | 'SKIPPED';

export interface SaleRecord {
  id: string;
  tenantId: string;
  storeId?: string; // Mirror of tenantId in 1-Shop = 1-Tenant
  orderId: string;
  idempotencyKey?: string;
  tableId: string;
  tableNumber: number;
  waiterId: string;
  waiterName: string;
  paymentMethod: PaymentMethod;
  cashAmount?: number; // Useful for SPLIT / mixed receipts
  cardAmount?: number; // Useful for SPLIT / mixed receipts
  fiscalStatus?: FiscalSyncStatus;
  fiscalTxId?: string;
  items: TableOrderItem[];
  subtotalNet: number;
  totalTax: number;
  grandTotal: number;
  timestamp: string;
  notes?: string;
}

export interface ReadyNotification {
  id: string;
  tenantId?: string;
  storeId: string;
  tableId: string;
  tableNumber: number;
  zone: string;
  itemSummary: string;
  readyAt: string;
}