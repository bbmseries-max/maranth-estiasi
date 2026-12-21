// src/app/core/modals/shift.modal.ts

import { consumerDestroy } from "@angular/core/primitives/signals";

export type ShiftStatus = 'WORKING' | 'PAUSED' | 'COMPLETED';

export interface ShiftBreak {
  startedAt: string;
  endedAt?: string;
  reason?: string;
}

export interface WorkShiftLog {
  id: string;
  tenantId?: string;
  storeId?: string;
  employeeId: string;
  employeeName: string;
  clockInTime: string;
  clockOutTime?: string;
  hourlyRateAtShift?: number;
  totalHoursWorked?: number;
  earnedAmount?: number;
  status: ShiftStatus;
  breaks?: ShiftBreak[];
  notes?: string;
}

// Single reference alias: Shift and WorkShiftLog are identical
export type Shift = WorkShiftLog; consumerDestroy