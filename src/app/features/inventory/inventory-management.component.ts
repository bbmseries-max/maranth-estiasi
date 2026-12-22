import { Component, inject, signal, computed } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { doc, updateDoc } from 'firebase/firestore';
import { ModifierGroup, ModifierOption } from '../../core/modals';
import { GreekVatRate } from '../../core/modals/restaurant-pos.modals';
import { RestaurantPosService } from '../../core/services/restaurant-pos.service';
import { 
  RawMaterial, 
  Product, 
  Category, 
  Employee, 
  RestaurantTable,
  Role,
  UnitOfMeasure
} from '../../core/modals/restaurant-pos.modals';

export type InventoryTab = 
  | 'RECEIVING' 
  | 'STOCK' 
  | 'TABLES' 
  | 'STAFF' 
  | 'SPOILAGE' 
  | 'PRODUCTS' 
  | 'CATEGORIES' 
  | 'RAW_MATERIALS' 
  | 'MODIFIERS';

@Component({
  selector: 'app-inventory-management',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink],
  templateUrl: `./inventory-management.component.html`
})
export class InventoryManagementComponent {
  public posService = inject(RestaurantPosService);

  public activeTab = signal<InventoryTab>(
  (sessionStorage.getItem('inv_active_tab') as InventoryTab) || 'STOCK'
);
  public isRegisteringBiometrics = signal<boolean>(false);
  public showModifierModal = signal<boolean>(false);
  public editingModifierGroup = signal<ModifierGroup | null>(null);
  public groupFormName = '';
public groupFormRequired = false;
public groupFormMin = 0;
public groupFormMax = 1;
public groupFormOptions = signal<{ id?: string; name: string; priceExtra: number; available: boolean }[]>([]);

// Temporary row inputs for adding options inside the modal
public newOptionName = '';
public newOptionPrice = 0;

// Getter for modifier groups
public modifierGroups = computed(() => this.posService.inventoryService.modifierGroups());

  // Receiving Tab Fields
  public receivingItemName = '';
  public receivingQuantity = 1;
  public receivingUnit: 'KG' | 'LITER' | 'PCS' | 'PACK' = 'KG';
  public receivingUnitPrice = 0;
  public receivingVat = 13;
  public tableNumberInput = '';
  public tableNameInput = '';

  // Spoilage Tab Fields
  public spoilageItemName = '';
  public spoilageQty = 1;
  public spoilageUnit = 'KG';
  public spoilageReason = '';

  // Category Modal Fields
  public showNewCategoryModal = signal<boolean>(false);
  public newCatName = '';
  public newCatIcon = '📁';

  // Product Modal Fields
  public showNewProductModal = signal<boolean>(false);
  public newProdName = '';
  public newProdCategoryId = '';
  public newProdPrice = 0;
  public newProdCost = 0;
  public newProdVat = 13;

  // Edit Product Modal Fields
  public editingProduct = signal<Product | null>(null);
  public editProdName = '';
  public editProdCategoryId = '';
  public editProdPrice = 0;
  public editProdCost = 0;
  public editProdVat = 13;
  public editProdIsPined = false;
  public editingStaffId = signal<string | null>(null);

  // Table Modal Fields
  public showTableModal = signal<boolean>(false);
  public editingTableId = signal<string | null>(null);
  //public tableNumberInput: string = '1';
  public tableSeatsInput = 4;
  public tableZoneInput = 'Σάλα';
  public tableErrorMessage = signal<string>('');

  // Staff Modal Fields
  public showNewStaffModal = signal<boolean>(false);
  public newStaffName = '';
  public newStaffPin = '';
  public newStaffRole: Role = 'WAITER';
  public newStaffHourlyRate = 7.0;
  public staffErrorMessage = signal<string>('');

  // Raw Material Modal Fields
  public showRawMaterialModal = signal<boolean>(false);
  public editingRawMaterialId = signal<string | null>(null);
  public rawMatNameInput = '';
  public rawMatUnitInput: 'KG' | 'LITER' | 'PCS' | 'PACK' = 'KG';
  public rawMatStockInput = 10;
  public rawMatAlertInput = 2;
  public rawMatCostInput = 5;

  // Stock Adjustment Modal Fields
  public adjustingRawMaterial = signal<RawMaterial | null>(null);
  public adjustNewStockCount = 0;
  public adjustReasonInput = '';

  public newProdStation: 'BAR' | 'KITCHEN' = 'BAR';
  public editProdStation: 'BAR' | 'KITCHEN' = 'BAR';

  public getRoleLabel(role: Role): string {
    switch (role) {
      case 'WAITER': return 'Σερβιτόρος';
      case 'BAR':
      case 'BARISTA': return 'Barman / Barista';
      case 'KITCHEN': return 'Κουζίνα';
      case 'MANAGER':
      case 'ADMIN': return 'Manager / Ιδιοκτήτης';
      default: return role;
    }
  }

 public addMaterialStock(): void {
  if (!this.receivingItemName.trim() || this.receivingQuantity <= 0) return;

  this.posService.recordGoodsReceiving({
    itemName: this.receivingItemName.trim(), // 👈 Change 'itemName' to 'name'
    quantity: this.receivingQuantity,
    unit: this.receivingUnit,
    unitPrice: this.receivingUnitPrice,
    vatRate: Number(this.receivingVat) || 13
  });

  this.receivingItemName = '';
  this.receivingQuantity = 1;
  this.receivingUnitPrice = 0;
}

  public logSpoilageEntry(): void {
  if (!this.spoilageItemName.trim()) return;

  this.posService.logSpoilage({
    itemName: this.spoilageItemName.trim(),
    quantityWasted: Number(this.spoilageQty) || 1,
    unit: this.spoilageUnit as UnitOfMeasure, // 👈 Cast to UnitOfMeasure
    reason: this.spoilageReason.trim() || 'Φύρα / Ζημιά'
  });

  this.spoilageItemName = '';
  this.spoilageQty = 1;
  this.spoilageReason = '';
}

 public saveNewCategory(): void {
  if (!this.newCatName.trim()) return;

  // 👈 Pass name and icon as two separate string arguments:
  this.posService.addCategory(
    this.newCatName.trim(), 
    this.newCatIcon.trim() || '📁'
  );

  this.newCatName = '';
  this.newCatIcon = '📁';
  this.showNewCategoryModal.set(false);
}

  public deleteCategory(id: string): void {
    if (confirm('Είστε βέβαιοι για τη διαγραφή της κατηγορίας;')) {
      this.posService.deleteCategory(id);
    }
  }

  public saveNewProduct(): void {
    if (!this.newProdName.trim()) return;

    this.posService.addProduct({
  name: this.newProdName.trim(),
  categoryId: this.newProdCategoryId || (this.posService.categories()[0]?.id ?? 'CAT-COFFEE'),
  price: Number(this.newProdPrice) || 0,
  purchasePrice: Number(this.newProdCost) || 0,
  taxRate: (Number(this.newProdVat) || 13) as GreekVatRate, // 👈 Cast as GreekVatRate
  isPinnedToPOS: true
});

    this.newProdName = '';
    this.newProdPrice = 0;
    this.newProdCost = 0;
    this.showNewProductModal.set(false);
  }

  public openEditProductModal(prod: Product): void {
    this.editingProduct.set(prod);
    this.editProdName = prod.name;
    this.editProdCategoryId = prod.categoryId;
    this.editProdPrice = prod.price;
    this.editProdCost = prod.purchasePrice || prod.costPrice || 0;
    this.editProdVat = prod.taxRate || 13;
    this.editProdIsPined = !!prod.isPinnedToPOS;

    // Pre-fill existing station, or detect from name/category if missing
  const isDrink = /drink|coffee|bar|beverage|καφέ|ποτό|ποτα|ροφήμα|κρασί|μπύρα|vodka|shot/i.test(
    `${prod.categoryName || ''} ${prod.categoryId || ''} ${prod.name}`
  );
  this.editProdStation = prod.station || (isDrink ? 'BAR' : 'KITCHEN');
  }

  public saveProductEdit(): void {
    const prod = this.editingProduct();
    if (!prod || !this.editProdName.trim()) return;

    // 1. Get categories directly from the service (or fallback to empty array)
  const categories = (this.posService as any).categories?.() || [];
  const cat = categories.find((c: any) => c.id === this.editProdCategoryId);
  const catName = cat?.name || prod.categoryName || '';

    // 2. Determine fallback station (BAR vs KITCHEN) if not explicitly set in form
    const isDrink = /drink|coffee|bar|beverage|καφέ|ποτό|ποτα|ροφήμα|κρασί|μπύρα|vodka|shot/i.test(
      `${catName} ${this.editProdCategoryId} ${this.editProdName}`
    );

    const resolvedStation: 'BAR' | 'KITCHEN' = (this as any).editProdStation 
      || prod.station 
      || (isDrink ? 'BAR' : 'KITCHEN');

    // 3. Save updated product
    this.posService.updateProduct(prod.id, {
      name: this.editProdName.trim(),
      categoryId: this.editProdCategoryId,
      categoryName: catName,
      station: resolvedStation, // 👈 Assigned here
      price: Number(this.editProdPrice) || 0,
      costPrice: Number(this.editProdCost) || 0,
      taxRate: (Number(this.editProdVat) || 13) as GreekVatRate,
      isPinnedToPOS: this.editProdIsPined
    });

    this.editingProduct.set(null);
  }

  public deleteProduct(id: string): void {
    if (confirm('Διαγραφή προϊόντος από τον τιμοκατάλογο;')) {
      this.posService.deleteProduct(id);
    }
  }

  private getInitialTab(): 'RECEIVING' | 'STOCK' | 'TABLES' | 'STAFF' | 'SPOILAGE' {
    const saved = sessionStorage.getItem('inv_active_tab') as any;
    return ['RECEIVING', 'STOCK', 'TABLES', 'STAFF', 'SPOILAGE'].includes(saved) ? saved : 'RECEIVING';
  }

  public setTab(tab: InventoryTab): void {
  this.activeTab.set(tab);
  sessionStorage.setItem('inv_active_tab', tab);
}

  // --- MODIFIER ACTIONS ---
public openNewModifierModal(): void {
  this.editingModifierGroup.set(null);
  this.groupFormName = '';
  this.groupFormRequired = false;
  this.groupFormMin = 0;
  this.groupFormMax = 1;
  this.groupFormOptions.set([
    { name: 'Επιλογή 1', priceExtra: 0, available: true }
  ]);
  this.newOptionName = '';
  this.newOptionPrice = 0;
  this.showModifierModal.set(true);
}

public openEditModifierModal(group: ModifierGroup): void {
  this.editingModifierGroup.set(group);
  this.groupFormName = group.name;
  this.groupFormRequired = group.required ?? false;
  this.groupFormMin = group.minSelections ?? group.minSelect ?? 0;
  this.groupFormMax = group.maxSelections ?? group.maxSelect ?? 1;
  this.groupFormOptions.set(
    (group.options || []).map(o => ({
      id: o.id,
      name: o.name,
      priceExtra: o.priceExtra || 0,
      available: o.available ?? true
    }))
  );
  this.newOptionName = '';
  this.newOptionPrice = 0;
  this.showModifierModal.set(true);
}

public closeModifierModal(): void {
  this.showModifierModal.set(false);
  this.editingModifierGroup.set(null);
}

public addOptionToForm(): void {
  const name = this.newOptionName.trim();
  if (!name) return;

  this.groupFormOptions.update(opts => [
    ...opts,
    {
      name,
      priceExtra: Number(this.newOptionPrice) || 0,
      available: true
    }
  ]);

  this.newOptionName = '';
  this.newOptionPrice = 0;
}

public removeOptionFromForm(index: number): void {
  this.groupFormOptions.update(opts => opts.filter((_, i) => i !== index));
}

public async saveModifierGroup(): Promise<void> {
  const name = this.groupFormName.trim();
  if (!name) {
    alert('Παρακαλώ εισάγετε όνομα ομάδας επιλογών.');
    return;
  }

  const options = this.groupFormOptions();
  if (options.length === 0) {
    alert('Πρέπει να προσθέσετε τουλάχιστον μία επιλογή (π.χ. Σκέτος, Μέτριος).');
    return;
  }

  const groupData = {
    name,
    required: this.groupFormRequired,
    minSelections: this.groupFormRequired ? Math.max(1, this.groupFormMin) : this.groupFormMin,
    maxSelections: Math.max(1, this.groupFormMax),
    options: options.map(o => ({
      id: o.id || '',
      name: o.name.trim(),
      priceExtra: Number(o.priceExtra) || 0,
      available: o.available
    }))
  };

  const editing = this.editingModifierGroup();
  if (editing) {
    await this.posService.inventoryService.updateModifierGroup(editing.id, groupData);
  } else {
    await this.posService.inventoryService.addModifierGroup(groupData);
  }

  this.closeModifierModal();
}

public async promptDeleteModifierGroup(group: ModifierGroup): Promise<void> {
  const confirmed = confirm(`Είστε σίγουρος ότι θέλετε να διαγράψετε την ομάδα "${group.name}";`);
  if (!confirmed) return;

  await this.posService.inventoryService.deleteModifierGroup(group.id);
}

  public openNewTableModal(): void {
    this.editingTableId.set(null);
    this.tableNumberInput = String((this.posService.tables().length || 0) + 1);
    this.tableSeatsInput = 4;
    this.tableZoneInput = 'Σάλα';
    this.tableErrorMessage.set('');
    this.showTableModal.set(true);
  }

  // 3. Update openEditTableModal
  public openEditTableModal(table: RestaurantTable): void {
    this.editingTableId.set(table.id);
    this.tableNumberInput = String(table.number || table.tableNumber || '1');
    this.tableSeatsInput = table.seats || table.capacity || 4;
    this.tableZoneInput = table.zone || table.section || 'Σάλα';
    this.tableErrorMessage.set('');
    this.showTableModal.set(true);
    const raw = String(table.number || '');
const parts = raw.split(' - ');
this.tableNumberInput = parts[0] || '';
this.tableNameInput = parts.slice(1).join(' - ') || '';
  }

public saveTableDetails(): void {
  const targetId = this.editingTableId();

  // 1. Keep both inputs as trimmed strings
  const trimmedNumber = String(this.tableNumberInput || '').trim();
  const trimmedName = String(this.tableNameInput || '').trim();
  const parsedSeats = parseInt(String(this.tableSeatsInput).trim(), 10) || 4;

  // 2. Validate that at least one of number or name is provided
  if (!trimmedNumber && !trimmedName) {
    this.tableErrorMessage.set('Παρακαλώ εισάγετε αριθμό, όνομα ή και τα δύο (π.χ. 7, Παράθυρο, ή 7 - Παράθυρο).');
    return;
  }

  // 3. Combine into `number` so existing sala cards & Firestore schema keep working as-is
  const tableDisplay =
    trimmedNumber && trimmedName
      ? `${trimmedNumber} - ${trimmedName}`
      : trimmedName || trimmedNumber;

  // 4. Map Greek UI zones with explicit union typing
  const section: 'OUTDOOR' | 'BAR' | 'VIP' | 'INDOOR' =
    this.tableZoneInput === 'Αυλή' ? 'OUTDOOR' :
    this.tableZoneInput === 'Bar' ? 'BAR' :
    this.tableZoneInput === 'VIP' ? 'VIP' : 'INDOOR';

  const tableData = {
    number: tableDisplay,
    seats: parsedSeats,
    zone: this.tableZoneInput,
    section: section
  };

  if (targetId) {
    this.posService.updateTable(targetId, tableData);
    this.showTableModal.set(false);
  } else {
    const result = this.posService.addTable(tableData);

    if (result.success) {
      this.showTableModal.set(false);
    } else {
      this.tableErrorMessage.set(result.message);
    }
  }
}

  public deleteTable(id: string): void {
    if (confirm('Διαγραφή τραπεζιού;')) {
      this.posService.deleteTable(id);
    }
  }

// When clicking "+ Νέος Υπάλληλος"
public openNewStaffModal(): void {
  this.editingStaffId.set(null);
  this.newStaffName = '';
  this.newStaffPin = '';
  this.newStaffHourlyRate = 5;
  this.newStaffRole = 'WAITER';
  this.staffErrorMessage.set('');
  this.showNewStaffModal.set(true);
}

// When clicking "✏️ Επεξεργασία" / "🔑 PIN" next to Pause
public openEditStaffModal(emp: any): void {
  this.editingStaffId.set(emp.id);
  this.newStaffName = emp.name || '';
  this.newStaffPin = emp.pinCode || emp.pin || '';
  this.newStaffHourlyRate = emp.hourlyRate ?? 7.0;
  this.newStaffRole = emp.role || 'WAITER';
  this.staffErrorMessage.set('');
  this.showNewStaffModal.set(true);
}

  public async saveNewStaff(): Promise<void> {
  const name = this.newStaffName.trim();
  const pinCode = this.newStaffPin.trim();
  const hourlyRate = Number(this.newStaffHourlyRate) || 7.0;

  if (!name || pinCode.length < 4) {
    this.staffErrorMessage.set('Το όνομα και το PIN (4-8 ψηφία) είναι υποχρεωτικά.');
    return;
  }

  const targetId = this.editingStaffId();

  // EDIT existing employee
  if (targetId) {
    try {
      await updateDoc(doc(this.posService.db, 'employees', targetId), {
        name,
        pinCode,
        role: this.newStaffRole,
        hourlyRate,
        updatedAt: new Date().toISOString()
      });
      this.newStaffName = '';
      this.newStaffPin = '';
      this.editingStaffId.set(null);
      this.staffErrorMessage.set('');
      this.showNewStaffModal.set(false);
    } catch (err) {
      console.error('Update employee error:', err);
      this.staffErrorMessage.set('Αποτυχία ενημέρωσης υπαλλήλου. Ελέγξτε τα δικαιώματα.');
    }
    return;
  }

  // CREATE new employee
  const res = this.posService.addEmployee({
    name,
    pinCode,
    role: this.newStaffRole,
    hourlyRate
  });

  if (res.success) {
    this.newStaffName = '';
    this.newStaffPin = '';
    this.staffErrorMessage.set('');
    this.showNewStaffModal.set(false);
  } else {
    this.staffErrorMessage.set(res.message);
  }
}

  public toggleEmployeeStatus(id: string, active: boolean): void {
    this.posService.toggleEmployeeActiveStatus(id, active);
  }

  public async onRegisterFingerprint(emp: Employee): Promise<void> {
    this.isRegisteringBiometrics.set(true);
    try {
      const result = await this.posService.registerEmployeeBiometrics(emp);
      alert(result.message);
    } catch (err) {
      alert('Αποτυχία καταχώρησης αποτυπώματος.');
    } finally {
      this.isRegisteringBiometrics.set(false);
    }
  }

  public openNewRawMaterialModal(): void {
    this.editingRawMaterialId.set(null);
    this.rawMatNameInput = '';
    this.rawMatUnitInput = 'KG';
    this.rawMatStockInput = 10;
    this.rawMatAlertInput = 2;
    this.rawMatCostInput = 5;
    this.showRawMaterialModal.set(true);
  }

  public openEditRawMaterialModal(mat: RawMaterial): void {
    this.editingRawMaterialId.set(mat.id);
    this.rawMatNameInput = mat.name;
    this.rawMatUnitInput = mat.unit as any;
    this.rawMatStockInput = mat.currentStock;
    this.rawMatAlertInput = mat.minAlertStock;
    this.rawMatCostInput = mat.costPerUnit;
    this.showRawMaterialModal.set(true);
  }

  public saveRawMaterialDetails(): void {
    if (!this.rawMatNameInput.trim()) return;

    const id = this.editingRawMaterialId();
    if (id) {
      this.posService.updateRawMaterial(id, {
        name: this.rawMatNameInput.trim(),
        unit: this.rawMatUnitInput,
        currentStock: Number(this.rawMatStockInput) || 0,
        minAlertStock: Number(this.rawMatAlertInput) || 0,
        costPerUnit: Number(this.rawMatCostInput) || 0
      });
    } else {
      this.posService.addRawMaterial({
        name: this.rawMatNameInput.trim(),
        unit: this.rawMatUnitInput,
        currentStock: Number(this.rawMatStockInput) || 0,
        minAlertStock: Number(this.rawMatAlertInput) || 0,
        costPerUnit: Number(this.rawMatCostInput) || 0
      });
    }

    this.showRawMaterialModal.set(false);
  }

  public deleteRawMaterial(id: string): void {
    if (confirm('Διαγραφή πρώτης ύλης;')) {
      this.posService.deleteRawMaterial(id);
    }
  }

  public openStockAdjustModal(mat: RawMaterial): void {
    this.adjustingRawMaterial.set(mat);
    this.adjustNewStockCount = mat.currentStock;
    this.adjustReasonInput = 'Τακτική απογραφή';
  }

  public confirmStockAdjustment(): void {
    const mat = this.adjustingRawMaterial();
    if (!mat) return;

    this.posService.adjustRawMaterialStock(
      mat.id, 
      Number(this.adjustNewStockCount) || 0, 
      this.adjustReasonInput.trim() || 'Διόρθωση απογραφής'
    );

    this.adjustingRawMaterial.set(null);
  }

  public triggerFreshStartReset(): void {
    if (confirm('🔥 ΠΡΟΣΟΧΗ: Θέλετε να πραγματοποιήσετε Fresh Start Reset;')) {
      this.posService.resetDatabaseToDefaults();
    }
  }
}