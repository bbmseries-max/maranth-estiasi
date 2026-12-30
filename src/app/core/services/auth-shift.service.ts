import { Injectable, signal, computed, inject } from '@angular/core';
import { Router } from '@angular/router';
import {
  Firestore,
  collection,
  doc,
  setDoc,
  onSnapshot,
  getDocs,
  query,
  where,
  Unsubscribe
} from 'firebase/firestore';
import { TenantContextService } from './tenant-context.service';
import { Employee, WorkShiftLog, Role } from '../modals';

function cleanUndefined<T>(obj: T): T {
  if (obj === null || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(cleanUndefined) as unknown as T;
  const copy: Record<string, any> = {};
  for (const key of Object.keys(obj as object)) {
    const val = (obj as Record<string, any>)[key];
    if (val !== undefined) {
      copy[key] = cleanUndefined(val);
    }
  }
  return copy as T;
}

function normalizeKey(val?: string | null): string {
  if (!val) return '';
  return String(val).trim().toLowerCase().replace(/[\s_-]+/g, '');
}

@Injectable({
  providedIn: 'root'
})
export class AuthShiftService {
  private tenantContext = inject(TenantContextService);
  private router = inject(Router);
  private db: Firestore | null = null;

  private empSyncUnsub: Unsubscribe | null = null;
  private shiftSyncUnsub: Unsubscribe | null = null;
  private tenantSubUnsub: Unsubscribe | null = null;
  public shiftWarningHours = signal<number>(8);

  // --- STATE SIGNALS ---
  public employees = signal<Employee[]>([]);
  public currentEmployee = signal<Employee | null>(this.loadStoredEmployee());
  public workShifts = signal<WorkShiftLog[]>([]);
  public activeWorkShift = signal<WorkShiftLog | null>(null);
  public isSubscriptionActive = signal<boolean>(true);
  public subscriptionLockReason = signal<string | null>(null);

  private loadStoredEmployee(): Employee | null {
    try {
      const saved = localStorage.getItem('current_employee') || localStorage.getItem('maranth_pos_employee');
      return saved ? JSON.parse(saved) : null;
    } catch {
      return null;
    }
  }

  // Authoritative Context
  public activeTenantId = computed(() => {
    return this.currentEmployee()?.tenantId || this.tenantContext.currentTenantId();
  });

  public activeStoreId = computed(() => {
  return (
    this.tenantContext.currentStoreId() ||
    this.tenantContext.currentTenantId() ||
    this.currentEmployee()?.storeId ||
    ''
  );
});

  public canManageSystem = computed(() => {
    const role = (this.currentEmployee()?.role as string)?.toUpperCase();
    return role === 'MANAGER' || role === 'ADMIN' || role === 'OWNER';
  });

  public storeShifts = computed(() => {
    const targetStore = this.activeStoreId();
    const scoped = this.workShifts().filter(
      s => !s.storeId || s.storeId === targetStore || s.storeId === 'all'
    );

    // Deduplicate active WORKING shifts by employeeId (keep the latest)
    const seenWorkingEmp = new Set<string>();
    const result: WorkShiftLog[] = [];

    const sorted = [...scoped].sort(
      (a, b) => new Date(b.clockInTime).getTime() - new Date(a.clockInTime).getTime()
    );

    for (const shift of sorted) {
      if (shift.status === 'WORKING' || shift.status === 'PAUSED') {
        if (seenWorkingEmp.has(shift.employeeId)) continue;
        seenWorkingEmp.add(shift.employeeId);
      }
      result.push(shift);
    }

    return result;
  });

  constructor() {
    this.restoreSession();
  }

  public activeShiftWorkedHours = computed(() => {
  const shift = this.activeWorkShift();
  if (!shift?.clockInTime) return 0;

  const startMs = new Date(shift.clockInTime).getTime();
  const totalMs = Math.max(0, Date.now() - startMs);
  const breakMs = (shift.breaks || []).reduce((sum, b) => {
    const bStart = new Date(b.startedAt).getTime();
    const bEnd = b.endedAt ? new Date(b.endedAt).getTime() : Date.now();
    return sum + Math.max(0, bEnd - bStart);
  }, 0);

  return Math.max(0, totalMs - breakMs) / (1000 * 60 * 60);
});

public isApproachingShiftLimit = computed(() => {
  const hours = this.activeShiftWorkedHours();
  const limit = this.shiftWarningHours();
  return limit > 0 && hours >= limit;
});

  private restoreSession(): void {
    const emp = this.loadStoredEmployee();
    if (emp) {
      if (emp.tenantId && emp.tenantId !== this.tenantContext.currentTenantId()) {
        this.logoutEmployee();
        return;
      }
      this.currentEmployee.set(emp);
    }
  }

  public async pauseShiftById(shift: WorkShiftLog, reason: string = 'Διάλειμμα (Manager)'): Promise<void> {
    if (!shift || shift.status !== 'WORKING') return;

    const nowIso = new Date().toISOString();
    const updatedBreaks = [
      ...(shift.breaks || []),
      { startedAt: nowIso, reason }
    ];

    const updatedShift: WorkShiftLog = {
      ...shift,
      status: 'PAUSED',
      breaks: updatedBreaks
    };

    if (this.db) {
      await setDoc(
        doc(this.db, 'shifts', shift.id),
        { status: 'PAUSED', breaks: updatedBreaks },
        { merge: true }
      );
    }

    this.workShifts.update(list => list.map(s => (s.id === shift.id ? updatedShift : s)));

    if (this.activeWorkShift()?.id === shift.id) {
      this.activeWorkShift.set(updatedShift);
    }
  }

  public async resumeShiftById(shift: WorkShiftLog): Promise<void> {
    if (!shift || shift.status !== 'PAUSED') return;

    const nowIso = new Date().toISOString();
    const updatedBreaks = (shift.breaks || []).map((b, idx, arr) =>
      idx === arr.length - 1 && !b.endedAt ? { ...b, endedAt: nowIso } : b
    );

    const resumedShift: WorkShiftLog = {
      ...shift,
      status: 'WORKING',
      breaks: updatedBreaks
    };

    if (this.db) {
      await setDoc(
        doc(this.db, 'shifts', shift.id),
        { status: 'WORKING', breaks: updatedBreaks },
        { merge: true }
      );
    }

    this.workShifts.update(list => list.map(s => (s.id === shift.id ? resumedShift : s)));

    if (this.activeWorkShift()?.id === shift.id) {
      this.activeWorkShift.set(resumedShift);
    }
  }

  /**
   * Initializes real-time sync with STRICT server-side Firestore query constraints
   */
  public initFirestoreSync(db: Firestore): void {
    this.db = db;
    if (!this.db) return;

    this.teardownListeners();

    const tenantId = this.activeTenantId();
    const storeId = this.activeStoreId();

    // Seed immediate in-memory fallback employees so PIN login works before network responds
    if (this.employees().length === 0) {
      this.employees.set(this.getInitialStoreEmployees(tenantId, storeId));
    }

    // 0. Real-Time Subscription Kill-Switch (/tenants/{tenantId})
    if (normalizeKey(tenantId) !== 'coffeeshopdemo') {
      const tenantRef = doc(this.db, 'tenants', tenantId);
      this.tenantSubUnsub = onSnapshot(
        tenantRef,
        (snap) => {
          if (!snap.exists()) {
            this.isSubscriptionActive.set(false);
            this.subscriptionLockReason.set('NOT_FOUND');
            return;
          }

          const data = snap.data() as Record<string, any>;
          const sub = data['subscription'] || {};
          const effectiveStatus = String(
            sub['status'] || data['status'] || (data['isActive'] === false ? 'SUSPENDED' : 'ACTIVE')
          ).trim().toUpperCase();

          let valid = data['isActive'] !== false &&
            effectiveStatus !== 'SUSPENDED' &&
            effectiveStatus !== 'EXPIRED' &&
            effectiveStatus !== 'CANCELED' &&
            effectiveStatus !== 'CANCELLED';

          if (valid && sub['tier'] !== 'LIFETIME' && sub['validUntil']) {
            const expiryMs = new Date(sub['validUntil']).getTime();
            if (!Number.isNaN(expiryMs) && Date.now() > expiryMs) {
              valid = false;
            }
          }

          this.isSubscriptionActive.set(valid);
          this.subscriptionLockReason.set(valid ? null : effectiveStatus);

          if (!valid && this.currentEmployee()) {
            console.warn(`[Subscription Kill-Switch] Tenant ${tenantId} suspended/expired. Locking terminal.`);
            this.logoutEmployee();
          }
        },
        (err) => {
          console.warn(`[Subscription Listener] Error watching /tenants/${tenantId}:`, err);
        }
      );
    } else {
      this.isSubscriptionActive.set(true);
      this.subscriptionLockReason.set(null);
    }

    // 1. Scoped Employee Query (Single authoritative listener — duplicate removed!)
    const empQuery = query(
      collection(this.db, 'employees'),
      where('tenantId', '==', tenantId),
      where('isActive', '==', true)
    );

    this.empSyncUnsub = onSnapshot(
      empQuery,
      async (snap) => {
        const tenantEmps: Employee[] = [];
        snap.forEach(docSnap => {
          tenantEmps.push({ ...(docSnap.data() as Employee), id: docSnap.id });
        });

        // If this is a brand-new tenant with NO employees in Firestore, provision & keep fallback staff
        if (tenantEmps.length === 0) {
          const defaultEmps = this.getInitialStoreEmployees(tenantId, storeId);
          this.employees.set(defaultEmps);

          if (this.db) {
            for (const emp of defaultEmps) {
              await setDoc(doc(this.db, 'employees', emp.id), cleanUndefined(emp), { merge: true }).catch(() => {});
            }
          }
        } else {
          this.employees.set(tenantEmps);
        }
      },
      (err) => {
        console.error(`[Security/Firestore] Failed to sync employees for tenant: ${tenantId}`, err);
        // Keep fallback employees active on permission/offline error so login still works
        if (this.employees().length === 0) {
          this.employees.set(this.getInitialStoreEmployees(tenantId, storeId));
        }
      }
    );

    // 2. Scoped Shifts Query (Server-side filter)
    const shiftsQuery = query(
      collection(this.db, 'shifts'),
      where('tenantId', '==', tenantId)
    );

    this.shiftSyncUnsub = onSnapshot(
      shiftsQuery,
      (snap) => {
        const shiftList: WorkShiftLog[] = [];
        snap.forEach(docSnap => {
          shiftList.push({ ...(docSnap.data() as WorkShiftLog), id: docSnap.id });
        });
        this.workShifts.set(shiftList);
        const localEmp = this.currentEmployee();
        if (localEmp) {
          const prevShift = this.activeWorkShift();
          const myShift = shiftList.find(
            s => (s.status === 'WORKING' || s.status === 'PAUSED') && s.employeeId === localEmp.id
          );
          this.activeWorkShift.set(myShift || null);
          const isFloorStaff = (localEmp.role || '').toUpperCase() === 'WAITER';
          if (isFloorStaff && prevShift && !myShift) {
            console.warn(`[Shift] Active shift for ${localEmp.name} was closed remotely. Logging out.`);
            this.logoutEmployee();
          }
        }
      },
      (err) => {
        console.error(`[Security/Firestore] Failed to sync shifts for tenant: ${tenantId}`, err);
      }
    );
  }

  public teardownListeners(): void {
    if (this.empSyncUnsub) {
      this.empSyncUnsub();
      this.empSyncUnsub = null;
    }
    if (this.shiftSyncUnsub) {
      this.shiftSyncUnsub();
      this.shiftSyncUnsub = null;
    }
    if (this.tenantSubUnsub) {
      this.tenantSubUnsub();
      this.tenantSubUnsub = null;
    }
  }

  // --- AUTHENTICATION METHODS ---
  public async loginWithPin(pin: string): Promise<Employee | null> {
    const cleanPin = pin.trim();
    if (!cleanPin) return null;

    if (!this.isSubscriptionActive()) {
      console.warn(`[Auth] Login blocked — subscription inactive (${this.subscriptionLockReason()})`);
      return null;
    }

    // Ensure fallback employees exist even if loginWithPin is called before initFirestoreSync
    if (this.employees().length === 0) {
      this.employees.set(this.getInitialStoreEmployees(this.activeTenantId(), this.activeStoreId()));
    }

    const matchedEmp = this.employees().find(e => e.pin === cleanPin || e.pinCode === cleanPin);

    if (matchedEmp) {
      await this.setLoggedInEmployee(matchedEmp);
      return matchedEmp;
    }
    return null;
  }

  public async pauseEmployeeShift(reason: string = 'Διάλειμμα'): Promise<void> {
    const current = this.activeWorkShift();
    if (!current || current.status !== 'WORKING') return;

    const nowIso = new Date().toISOString();
    const updatedBreaks = [
      ...(current.breaks || []),
      { startedAt: nowIso, reason }
    ];

    const updatedShift: WorkShiftLog = {
      ...current,
      status: 'PAUSED',
      breaks: updatedBreaks
    };

    if (this.db) {
      await setDoc(
        doc(this.db, 'shifts', current.id),
        { status: 'PAUSED', breaks: updatedBreaks },
        { merge: true }
      );
    }

    this.workShifts.update(list => list.map(s => (s.id === current.id ? updatedShift : s)));
    this.activeWorkShift.set(null);
    this.logoutEmployee();
  }

  public async resumeEmployeeShift(shift: WorkShiftLog): Promise<void> {
    const nowIso = new Date().toISOString();
    const updatedBreaks = (shift.breaks || []).map((b, idx, arr) =>
      idx === arr.length - 1 && !b.endedAt ? { ...b, endedAt: nowIso } : b
    );

    const resumedShift: WorkShiftLog = {
      ...shift,
      status: 'WORKING',
      breaks: updatedBreaks
    };

    if (this.db) {
      await setDoc(
        doc(this.db, 'shifts', shift.id),
        { status: 'WORKING', breaks: updatedBreaks },
        { merge: true }
      );
    }

    this.activeWorkShift.set(resumedShift);
    this.workShifts.update(list => {
      const exists = list.some(s => s.id === resumedShift.id);
      return exists ? list.map(s => (s.id === resumedShift.id ? resumedShift : s)) : [resumedShift, ...list];
    });
  }

  public async setLoggedInEmployee(emp: Employee): Promise<void> {
    const activeTenant = this.tenantContext.currentTenantId();
    const scopedEmp: Employee = {
      ...emp,
      tenantId: activeTenant,
      storeId: this.tenantContext.currentStoreId()
    };

    this.currentEmployee.set(scopedEmp);
    localStorage.setItem('current_employee', JSON.stringify(scopedEmp));
    localStorage.setItem('maranth_pos_employee', JSON.stringify(scopedEmp));

    // 1. Check in-memory first (WORKING or PAUSED)
    const existingLocal = this.workShifts().find(
      s =>
        s.employeeId === scopedEmp.id &&
        this.isActiveShiftStatus(s.status) &&
        (!activeTenant || !s.tenantId || s.tenantId === activeTenant)
    );

    if (existingLocal) {
      if (existingLocal.status === 'PAUSED') {
        await this.resumeEmployeeShift(existingLocal);
      } else {
        this.activeWorkShift.set(existingLocal);
      }
      return;
    }

    // 2. Query Firestore for any WORKING or PAUSED shift for this employee
    if (this.db) {
      try {
        const q = query(
          collection(this.db, 'shifts'),
          where('tenantId', '==', activeTenant),
          where('employeeId', '==', scopedEmp.id),
          where('status', 'in', ['WORKING', 'PAUSED'])
        );
        const snap = await getDocs(q);
        if (!snap.empty) {
          const activeShifts = snap.docs.map(d => ({ ...(d.data() as WorkShiftLog), id: d.id }));
          activeShifts.sort((a, b) => new Date(b.clockInTime).getTime() - new Date(a.clockInTime).getTime());
          const primaryShift = activeShifts[0];

          // Auto-close any accidental duplicates
          for (let i = 1; i < activeShifts.length; i++) {
            await setDoc(
              doc(this.db, 'shifts', activeShifts[i].id),
              { status: 'COMPLETED', clockOutTime: new Date().toISOString(), notes: 'Auto-closed duplicate shift' },
              { merge: true }
            ).catch(() => {});
          }

          if (primaryShift.status === 'PAUSED') {
            await this.resumeEmployeeShift(primaryShift);
          } else {
            this.activeWorkShift.set(primaryShift);
            this.workShifts.update(list => {
              const filtered = list.filter(s => !activeShifts.some(dup => dup.id === s.id));
              return [primaryShift, ...filtered];
            });
          }
          return;
        }
      } catch (err) {
        console.warn('[AuthShift] Failed querying existing shifts:', err);
      }
    }

    // 3. Only clock in if genuinely no WORKING/PAUSED shift exists
    await this.clockInShift(`Σύνδεση χρήστη (${scopedEmp.name})`, scopedEmp);
  }

  public logoutEmployee(): void {
    const slug = this.tenantContext.currentTenantId() || 'coffee-shop-demo';
    this.currentEmployee.set(null);
    this.activeWorkShift.set(null);
    localStorage.removeItem('current_employee');
    localStorage.removeItem('maranth_pos_employee');
    this.router.navigate(['/t', slug, 'login'], { replaceUrl: true });
  }

  private isActiveShiftStatus(status: WorkShiftLog['status']): boolean {
    return status === 'WORKING' || status === 'PAUSED';
  }

  public getEmployeeActiveShift(empId: string, tenantId?: string): WorkShiftLog | undefined {
    if (!empId) return undefined;
    const scopedTenantId = tenantId || this.tenantContext.currentTenantId();

    return this.workShifts().find(
      s =>
        this.isActiveShiftStatus(s.status) &&
        s.employeeId === empId &&
        (!scopedTenantId || !s.tenantId || s.tenantId === scopedTenantId)
    );
  }

  // --- SHIFT LOGGING METHODS ---
  public async clockInShift(notes: string = '', targetEmp?: Employee): Promise<void> {
    const emp = targetEmp || this.currentEmployee();
    if (!emp || !this.db) return;

    const newShift: WorkShiftLog = {
      id: `SHIFT-${Date.now()}-${emp.id}`,
      employeeId: emp.id,
      employeeName: emp.name,
      clockInTime: new Date().toISOString(),
      status: 'WORKING',
      tenantId: emp.tenantId || this.activeTenantId(),
      storeId: emp.storeId || this.activeStoreId(),
      notes
    };

    this.activeWorkShift.set(newShift);
    this.workShifts.update(list => [newShift, ...list]);
    await setDoc(doc(this.db, 'shifts', newShift.id), newShift).catch(e => console.error(e));
  }

  public async clockOutEmployeeShift(
    empIdOrPinOrName: string,
    notes?: string,
    financialSummary?: {
      startingFloat?: number;
      cashCollected?: number;
      cardCollected?: number;
      expectedCash?: number;
      actualCash?: number;
      cashVariance?: number;
      totalSales?: number;
    }
  ): Promise<void> {
    if (!empIdOrPinOrName || !this.db) return;
    const targetKey = String(empIdOrPinOrName).trim().toLowerCase();
    const nowStr = new Date().toISOString();

    const activeShift = this.workShifts().find(
      s =>
        (s.status === 'WORKING' || s.status === 'PAUSED') &&
        (s.employeeId.toLowerCase() === targetKey ||
          (s.employeeName && s.employeeName.toLowerCase() === targetKey) ||
          s.id.toLowerCase() === targetKey)
    );

    if (!activeShift) return;

    const closedBreaks = (activeShift.breaks || []).map(b =>
      !b.endedAt ? { ...b, endedAt: nowStr } : b
    );

    const closedShift: WorkShiftLog = {
      ...activeShift,
      status: 'COMPLETED',
      clockOutTime: nowStr,
      breaks: closedBreaks,
      notes: notes || 'Κλείσιμο βάρδιας',
      ...(financialSummary || {})
    };

    this.workShifts.update(list => list.map(s => (s.id === activeShift.id ? closedShift : s)));

    if (this.currentEmployee()?.id === activeShift.employeeId) {
      this.activeWorkShift.set(null);
    }

    try {
      await setDoc(doc(this.db, 'shifts', activeShift.id), cleanUndefined(closedShift), { merge: true });
    } catch (err) {
      console.error('Error closing shift in Firestore:', err);
    }
  }

  public async closeAllActiveShifts(): Promise<void> {
    const nowStr = new Date().toISOString();
    const openShifts = this.workShifts().filter(s => this.isActiveShiftStatus(s.status));
    const openIds = new Set(openShifts.map(s => s.id));

    this.workShifts.update(list =>
      list.map(s => {
        if (!openIds.has(s.id)) return s;
        const closedBreaks = (s.breaks || []).map(b =>
          !b.endedAt ? { ...b, endedAt: nowStr } : b
        );
        return {
          ...s,
          status: 'COMPLETED' as const,
          clockOutTime: s.clockOutTime || nowStr,
          breaks: closedBreaks,
          notes: s.notes || 'Μαζικό κλείσιμο βάρδιας (Admin flush)'
        };
      })
    );
    this.activeWorkShift.set(null);

    if (this.db) {
      for (const shift of openShifts) {
        const closedBreaks = (shift.breaks || []).map(b =>
          !b.endedAt ? { ...b, endedAt: nowStr } : b
        );
        try {
          await setDoc(
            doc(this.db, 'shifts', shift.id),
            cleanUndefined({
              ...shift,
              status: 'COMPLETED',
              clockOutTime: shift.clockOutTime || nowStr,
              breaks: closedBreaks
            }),
            { merge: true }
          );
        } catch (err) {
          console.error('Error flushing shift:', err);
        }
      }
    }
  }

  // --- STAFF CRUD ---
  public addEmployee(empData: { name: string; pinCode: string; role: Role; hourlyRate: number }): { success: boolean; message: string; employee?: Employee } {
    const cleanPin = empData.pinCode.trim();
    if (!empData.name || cleanPin.length < 4 || cleanPin.length > 8) {
      return { success: false, message: 'Το PIN πρέπει να είναι 4 έως 8 ψηφία.' };
    }

    const existing = this.employees().find(e => e.pinCode === cleanPin || e.pin === cleanPin);
    if (existing) {
      return { success: false, message: 'Υπάρχει ήδη υπάλληλος με αυτό το PIN!' };
    }

    const newEmp: Employee = {
      id: `emp_${Date.now()}`,
      name: empData.name,
      pinCode: cleanPin,
      pin: cleanPin,
      role: empData.role,
      hourlyRate: empData.hourlyRate || 7.0,
      isActive: true,
      active: true,
      tenantId: this.activeTenantId(),
      storeId: this.activeStoreId(),
      createdAt: new Date().toISOString()
    };

    this.employees.update(list => [...list, newEmp]);

    if (this.db) {
      setDoc(doc(this.db, 'employees', newEmp.id), cleanUndefined(newEmp)).catch(() => {});
    }

    return { success: true, message: 'Ο υπάλληλος δημιουργήθηκε επιτυχώς', employee: newEmp };
  }

  public async updateEmployee(updatedEmp: Employee): Promise<void> {
    this.employees.update(list => list.map(e => (e.id === updatedEmp.id ? { ...updatedEmp } : e)));

    if (this.currentEmployee()?.id === updatedEmp.id) {
      this.currentEmployee.set(updatedEmp);
    }

    if (this.db) {
      try {
        await setDoc(doc(this.db, 'employees', updatedEmp.id), cleanUndefined(updatedEmp), { merge: true });
      } catch (e) {
        console.error('Error updating employee in Firestore:', e);
      }
    }
  }

  public toggleEmployeeActiveStatus(empId: string, isActive: boolean): void {
    this.employees.update(list => list.map(e => (e.id === empId ? { ...e, isActive, active: isActive } : e)));

    if (this.db) {
      setDoc(doc(this.db, 'employees', empId), { isActive, active: isActive }, { merge: true }).catch(() => {});
    }
  }

  public async registerEmployeeBiometrics(employee: Employee): Promise<{ success: boolean; message: string }> {
    if (!window.PublicKeyCredential) {
      return { success: false, message: 'Η συσκευή δεν υποστηρίζει βιομετρική ταυτοποίηση.' };
    }

    try {
      const encoder = new TextEncoder();
      const userIdBuffer = encoder.encode(employee.id);

      const credential = (await navigator.credentials.create({
        publicKey: {
          challenge: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 0]),
          rp: { name: 'Maranth Estiasi POS', id: window.location.hostname },
          user: {
            id: userIdBuffer,
            name: employee.name,
            displayName: employee.name
          },
          pubKeyCredParams: [
            { alg: -7, type: 'public-key' },
            { alg: -257, type: 'public-key' }
          ],
          authenticatorSelection: {
            authenticatorAttachment: 'platform',
            userVerification: 'required'
          },
          timeout: 60000
        }
      })) as PublicKeyCredential;

      if (credential) {
        employee.biometricPublicKey = credential.id;
        await this.updateEmployee(employee);
        return { success: true, message: 'Το αποτύπωμα καταχωρήθηκε με επιτυχία!' };
      }

      return { success: false, message: 'Ακύρωση καταχώρησης.' };
    } catch (error: any) {
      console.error('Biometric registration error:', error);
      return { success: false, message: 'Αποτυχία καταχώρησης αποτυπώματος.' };
    }
  }

  public getInitialStoreEmployees(tenantId: string, storeId?: string): Employee[] {
  const scopedTenantId = tenantId.trim();
  const isDemo = normalizeKey(scopedTenantId) === 'coffeeshopdemo';

  if (isDemo) {
    return [
      {
        id: 'emp_demo_9999',
        name: 'Demo Διαχειριστής (9999)',
        pin: '9999',
        pinCode: '9999',
        role: 'MANAGER',
        hourlyRate: 10.0,
        isActive: true,
        active: true,
        tenantId: scopedTenantId,
        storeId: scopedTenantId
      },
      {
        id: 'emp_demo_1234',
        name: 'Demo Barista (1234)',
        pin: '1234',
        pinCode: '1234',
        role: 'WAITER',
        hourlyRate: 6.5,
        isActive: true,
        active: true,
        tenantId: scopedTenantId,
        storeId: scopedTenantId
      }
    ];
  }

  const fallbackStoreId = (storeId || scopedTenantId).trim();

  return [
    {
      id: `emp_${normalizeKey(scopedTenantId)}_1111`,
      name: 'Υπεύθυνος Καταστήματος (1111)',
      pin: '1111',
      pinCode: '1111',
      role: 'MANAGER',
      hourlyRate: 10.0,
      isActive: true,
      active: true,
      tenantId: scopedTenantId,
      storeId: fallbackStoreId
    }
  ];
}
}