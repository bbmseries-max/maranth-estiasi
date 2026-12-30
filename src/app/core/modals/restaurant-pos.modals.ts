export * from './index';

export interface ShiftBreak {
  startedAt: string;   // ISO timestamp
  endedAt?: string;    // ISO timestamp (undefined while currently on break)
  reason?: string;
}

export interface WorkShiftLog {
  id: string;
  employeeId: string;
  employeeName: string;
  tenantId?: string;  // 👈 Multi-tenant company isolation
  storeId?: string;   // 👈 Multi-store branch isolation
  clockInTime: string;
  clockOutTime?: string;
  status: 'WORKING' | 'PAUSED' | 'COMPLETED';
  breaks?: ShiftBreak[];
  notes?: string;
  hourlyRateAtShift?: number;
}

export interface ShiftZReport {
  id: string;
  tenantId: string;
  storeId: string;
  openedAt: string;
  closedAt: string;
  acceptedByManagerId: string;
  acceptedByManagerName: string;
  totalCashExpected: number;
  totalCashCounted: number;
  totalVariance: number;
  totalCard: number;
  voidCount: number;
  vaultIds: string[];
  vaultSummaries: Array<{
    vaultId: string;
    waiterName: string;
    expectedCash: number;
    countedCash: number;
    variance: number;
    cardCollected: number;
    closedAt: string;
  }>;
}

export interface MyDataReportBreakdown {
  totalCash: number;
  totalCard: number;
  alp11_1Total: number;
  alp11_1Count: number;
  apy11_2Total: number;
  apy11_2Count: number;
}