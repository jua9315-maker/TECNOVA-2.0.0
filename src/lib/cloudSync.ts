import {
  onAuthStateChanged,
  signInWithPopup,
  signOut as firebaseSignOut,
  type User,
} from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  writeBatch,
  type Unsubscribe,
} from 'firebase/firestore';
import {
  auth,
  authPersistenceReady,
  db,
  googleProvider,
  handleFirestoreError,
  OperationType,
} from './firebase';
import {
  applyCloudCollectionSnapshot,
  applyCloudSettingSilent,
  getAllLocalDocsRaw,
  getAppAppearanceSettings,
  getCustomProductCategories,
  getDeveloperSystemSettings,
  getInstalledAppSettings,
  getLocalDoc,
  getLoginPresentationSettings,
  getMetaValueRaw,
  getPosSettings,
  getReceiptSettings,
  getVisualCustomizationSettings,
  getWarrantySheetSettings,
  setMetaValueRaw,
  subscribeLocalMutations,
  type CloudSettingKey,
  type CloudSyncStoreName,
} from './localDb';
import {
  BLUEPRINT_LIMITS,
  BOOTSTRAP_ADMIN_EMAIL,
  clampString,
  DEFAULT_ADMIN_MENU_TABS,
  DEFAULT_STAFF_MENU_TABS,
  deriveUsernameFromEmail,
  resolveUserAllowedTabs,
  sanitizeCode,
  STORE_ID,
  type DailyReport,
  type NavTab,
  type Product,
  type RepairTicket,
  type Sale,
  type Warranty,
} from '../types/store';

export interface StoreAccessGrant {
  id: string;
  email: string;
  displayName: string;
  role: 'admin' | 'staff';
  allowedTabs: NavTab[];
  active: boolean;
  storeId: string;
  createdBy: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export type CloudSyncStatus =
  | 'disconnected'
  | 'connecting'
  | 'syncing'
  | 'synced'
  | 'unauthorized'
  | 'error';

export interface CloudSyncState {
  firebaseUser: User | null;
  uid: string | null;
  email: string | null;
  displayName: string | null;
  role: 'admin' | 'staff' | null;
  allowedTabs: NavTab[];
  authorized: boolean;
  status: CloudSyncStatus;
  pendingCount: number;
  lastSyncAtMs: number | null;
  errorMessage: string | null;
  accessGrants: StoreAccessGrant[];
}

interface PendingCloudOp {
  key: string;
  kind: 'doc' | 'setting';
  storeName?: CloudSyncStoreName;
  docId?: string;
  settingKey?: CloudSettingKey;
  op: 'upsert' | 'delete';
  queuedAtMs: number;
}

const PENDING_OPS_META_KEY = 'pending_cloud_ops_v1';
const SETTING_KEYS: CloudSettingKey[] = [
  'receipt_settings',
  'pos_settings',
  'developer_system_settings',
  'warranty_sheet_settings',
  'app_appearance_settings',
  'login_presentation_settings',
  'custom_product_categories',
  'installed_app_settings',
  'visual_customization_settings',
];
const SYNC_COLLECTIONS: CloudSyncStoreName[] = [
  'products',
  'sales',
  'warranties',
  'repairs',
  'dailyReports',
];

let state: CloudSyncState = {
  firebaseUser: null,
  uid: null,
  email: null,
  displayName: null,
  role: null,
  allowedTabs: [],
  authorized: false,
  status: 'disconnected',
  pendingCount: 0,
  lastSyncAtMs: null,
  errorMessage: null,
  accessGrants: [],
};

const stateListeners = new Set<(next: CloudSyncState) => void>();
const activeUnsubs: Unsubscribe[] = [];
const remoteDocRegistry = new Map<
  string,
  { createdAt?: Timestamp; data: Record<string, unknown> }
>();

let initialized = false;
let authObserverReady: Promise<void> = Promise.resolve();
let authInitializationError: Error | null = null;
let mirrorDeletionsReady = false;
let flushingPromise: Promise<void> | null = null;
let authSessionVersion = 0;

function emitState(patch: Partial<CloudSyncState>) {
  state = { ...state, ...patch };
  for (const cb of stateListeners) {
    try {
      cb(state);
    } catch {
      // ignore subscriber errors
    }
  }
}

function isBootstrapCloudAdmin(): boolean {
  return Boolean(
    state.uid &&
      state.authorized &&
      state.email === BOOTSTRAP_ADMIN_EMAIL.toLowerCase()
  );
}

export function getCloudSyncState(): CloudSyncState {
  return state;
}

export function subscribeCloudSyncState(
  callback: (next: CloudSyncState) => void
): () => void {
  ensureCloudSyncInitialized();
  stateListeners.add(callback);
  callback(state);
  return () => {
    stateListeners.delete(callback);
  };
}

export function emailToAccessDocId(email: string): string {
  return email
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '_')
    .slice(0, 128);
}

function registryKey(collectionName: string, docId: string): string {
  return `${collectionName}:${docId}`;
}

function isValidFirestoreId(id: string): boolean {
  return typeof id === 'string' && id.length >= 1 && id.length <= 128 && BLUEPRINT_LIMITS.idRegex.test(id);
}

function toMillisSafe(ts: unknown, fallback = Date.now()): number {
  if (ts instanceof Timestamp) return ts.toMillis();
  if (ts && typeof ts === 'object' && 'toMillis' in ts && typeof (ts as { toMillis: () => number }).toMillis === 'function') {
    return (ts as { toMillis: () => number }).toMillis();
  }
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
  return fallback;
}

function logAndExtractFirestoreError(
  err: unknown,
  op: OperationType,
  path: string
): string {
  try {
    handleFirestoreError(err, op, path);
  } catch (wrapped) {
    const raw = wrapped instanceof Error ? wrapped.message : String(wrapped);
    try {
      const parsed = JSON.parse(raw) as { error?: string };
      return parsed.error || raw;
    } catch {
      return raw;
    }
  }
}

async function readPendingOps(): Promise<Record<string, PendingCloudOp>> {
  const saved = await getMetaValueRaw<Record<string, PendingCloudOp>>(PENDING_OPS_META_KEY);
  return saved && typeof saved === 'object' ? { ...saved } : {};
}

async function writePendingOps(ops: Record<string, PendingCloudOp>): Promise<void> {
  await setMetaValueRaw(PENDING_OPS_META_KEY, ops);
  emitState({ pendingCount: Object.keys(ops).length });
}

async function enqueuePendingOp(op: Omit<PendingCloudOp, 'key' | 'queuedAtMs'>): Promise<void> {
  const key =
    op.kind === 'setting'
      ? `setting:${op.settingKey}`
      : `doc:${op.storeName}:${op.docId}`;
  const ops = await readPendingOps();
  ops[key] = {
    ...op,
    key,
    queuedAtMs: Date.now(),
  };
  await writePendingOps(ops);
}

async function enqueueAllLocalDocsForSync(): Promise<void> {
  const ops = await readPendingOps();
  for (const storeName of SYNC_COLLECTIONS) {
    const rows = await getAllLocalDocsRaw<{ id: string }>(storeName);
    for (const row of rows) {
      if (!row?.id || !isValidFirestoreId(row.id)) continue;
      const key = `doc:${storeName}:${row.id}`;
      ops[key] = {
        key,
        kind: 'doc',
        storeName,
        docId: row.id,
        op: 'upsert',
        queuedAtMs: Date.now(),
      };
    }
  }
  for (const settingKey of SETTING_KEYS) {
    const key = `setting:${settingKey}`;
    ops[key] = {
      key,
      kind: 'setting',
      settingKey,
      op: 'upsert',
      queuedAtMs: Date.now(),
    };
  }
  await writePendingOps(ops);
}

function serializeProductPayload(
  raw: Product,
  cloudUid: string,
  remoteExisting?: Record<string, unknown>
): Record<string, unknown> {
  const isAdmin = state.role === 'admin';
  const costPrice =
    !isAdmin && remoteExisting && typeof remoteExisting.costPrice === 'number'
      ? remoteExisting.costPrice
      : Math.max(0, Number(raw.costPrice) || 0);
  const active =
    !isAdmin && remoteExisting && typeof remoteExisting.active === 'boolean'
      ? remoteExisting.active
      : Boolean(raw.active !== false);

  return {
    sku: sanitizeCode(String(raw.sku || 'SKU-001'), BLUEPRINT_LIMITS.skuMax),
    barcode: sanitizeCode(String(raw.barcode || raw.sku || '7500000001'), BLUEPRINT_LIMITS.barcodeMax),
    qrCodeData: clampString(String(raw.qrCodeData || raw.barcode || raw.sku || 'TECNOVA'), BLUEPRINT_LIMITS.qrMax) || 'TECNOVA',
    name: clampString(String(raw.name || 'Producto'), BLUEPRINT_LIMITS.nameMax) || 'Producto',
    brand: clampString(String(raw.brand || 'Genérico'), BLUEPRINT_LIMITS.brandMax) || 'Genérico',
    model: clampString(String(raw.model || raw.name || 'Modelo'), BLUEPRINT_LIMITS.modelMax) || 'Modelo',
    category: clampString(String(raw.category || 'Smartphones'), 48) || 'Smartphones',
    condition: clampString(String(raw.condition || 'Nuevo'), 40) || 'Nuevo',
    storage: clampString(String(raw.storage ?? '-'), BLUEPRINT_LIMITS.storageMax),
    color: clampString(String(raw.color ?? '-'), BLUEPRINT_LIMITS.colorMax),
    costPrice,
    salePrice: Math.max(0, Number(raw.salePrice) || 0),
    stock: Math.max(0, Math.floor(Number(raw.stock) || 0)),
    minStock: Math.max(0, Math.floor(Number(raw.minStock) || 0)),
    warrantyMonths: Math.min(60, Math.max(0, Math.floor(Number(raw.warrantyMonths) || 0))),
    imeiRequired: Boolean(raw.imeiRequired),
    supplier: clampString(String(raw.supplier ?? ''), BLUEPRINT_LIMITS.supplierMax),
    location: clampString(String(raw.location ?? ''), BLUEPRINT_LIMITS.locationMax),
    description: clampString(String(raw.description ?? ''), BLUEPRINT_LIMITS.descriptionMax),
    imageUrl: clampString(String(raw.imageUrl ?? ''), BLUEPRINT_LIMITS.imageUrlMax),
    active,
    storeId: STORE_ID,
    updatedBy: cloudUid,
  };
}

function serializeSalePayload(
  raw: Sale,
  cloudUid: string,
  remoteExisting?: Record<string, unknown>
): Record<string, unknown> {
  const cleanItems = (Array.isArray(raw.items) ? raw.items : [])
    .slice(0, BLUEPRINT_LIMITS.maxSaleItems)
    .map((item) => ({
      productId: String(item.productId || 'item'),
      productName: clampString(String(item.productName || 'Producto'), 120),
      sku: sanitizeCode(String(item.sku || 'SKU'), 40),
      quantity: Math.max(1, Math.floor(Number(item.quantity) || 1)),
      unitPrice: Math.max(0, Number(item.unitPrice) || 0),
      costPrice: Math.max(0, Number(item.costPrice) || 0),
      imei: clampString(String(item.imei || ''), BLUEPRINT_LIMITS.imeiMax),
      warrantyMonths: Math.min(60, Math.max(0, Math.floor(Number(item.warrantyMonths) || 0))),
    }));

  if (cleanItems.length === 0) {
    cleanItems.push({
      productId: 'item',
      productName: 'Producto',
      sku: 'SKU',
      quantity: 1,
      unitPrice: Math.max(0, Number(raw.total) || 0),
      costPrice: Math.max(0, Number(raw.totalCost) || 0),
      imei: '',
      warrantyMonths: 0,
    });
  }

  const validDateKey = BLUEPRINT_LIMITS.dateKeyRegex.test(String(raw.dateKey || ''))
    ? raw.dateKey
    : new Date().toISOString().slice(0, 10);

  return {
    saleNumber: sanitizeCode(String(raw.saleNumber || `VTA-${Date.now()}`), 40),
    dateKey: validDateKey,
    customerName: clampString(String(raw.customerName || 'Cliente Mostrador'), BLUEPRINT_LIMITS.customerNameMax) || 'Cliente Mostrador',
    customerPhone: clampString(String(raw.customerPhone ?? ''), BLUEPRINT_LIMITS.customerPhoneMax),
    paymentMethod:
      raw.paymentMethod === 'Tarjeta' ||
      raw.paymentMethod === 'Transferencia' ||
      raw.paymentMethod === 'Mixto'
        ? raw.paymentMethod
        : 'Efectivo',
    items: cleanItems,
    subtotal: Math.max(0, Number(raw.subtotal) || 0),
    discount: Math.max(0, Number(raw.discount) || 0),
    taxRate: Math.min(100, Math.max(0, Number(raw.taxRate) || 0)),
    taxAmount: Math.max(0, Number(raw.taxAmount) || 0),
    taxIncluded: raw.taxIncluded !== false,
    taxLabel: clampString(String(raw.taxLabel || 'IVA'), 20),
    total: Math.max(0, Number(raw.total) || 0),
    amountTendered: Math.max(0, Number(raw.amountTendered ?? raw.total) || 0),
    changeAmount: Math.max(0, Number(raw.changeAmount) || 0),
    totalCost: Math.max(0, Number(raw.totalCost) || 0),
    profit: Number(raw.profit) || 0,
    sellerUid:
      remoteExisting && typeof remoteExisting.sellerUid === 'string'
        ? remoteExisting.sellerUid
        : cloudUid,
    sellerName: clampString(String(raw.sellerName || 'Vendedor'), 100) || 'Vendedor',
    status: raw.status === 'Anulada' ? 'Anulada' : 'Completada',
    cancelReason: clampString(String(raw.cancelReason || ''), 240),
    cancelledByName: clampString(String(raw.cancelledByName || ''), 100),
    cancelledAtMs: Math.max(0, Number(raw.cancelledAtMs) || 0),
    storeId: STORE_ID,
  };
}

function serializeWarrantyPayload(
  raw: Warranty,
  cloudUid: string,
  remoteExisting?: Record<string, unknown>
): Record<string, unknown> {
  const fallbackDate = new Date().toISOString().slice(0, 10);
  const purchaseDate = BLUEPRINT_LIMITS.dateKeyRegex.test(String(raw.purchaseDate || ''))
    ? raw.purchaseDate
    : fallbackDate;
  const expiresDate = BLUEPRINT_LIMITS.dateKeyRegex.test(String(raw.expiresDate || ''))
    ? raw.expiresDate
    : fallbackDate;

  return {
    warrantyCode: sanitizeCode(String(raw.warrantyCode || `GAR-${Date.now()}`), 40),
    saleId: clampString(String(raw.saleId || 'MANUAL'), 128),
    productId: clampString(String(raw.productId || 'MANUAL'), 128),
    productName: clampString(String(raw.productName || 'Producto'), 120) || 'Producto',
    imei: clampString(String(raw.imei ?? ''), BLUEPRINT_LIMITS.imeiMax),
    customerName: clampString(String(raw.customerName || 'Cliente'), 100) || 'Cliente',
    customerPhone: clampString(String(raw.customerPhone ?? ''), 32),
    purchaseDate,
    expiresDate,
    warrantyMonths: Math.min(60, Math.max(0, Math.floor(Number(raw.warrantyMonths) || 0))),
    status:
      raw.status === 'En Revisión' ||
      raw.status === 'Reclamada' ||
      raw.status === 'Vencida' ||
      raw.status === 'Anulada'
        ? raw.status
        : 'Vigente',
    notes: clampString(String(raw.notes ?? ''), 500),
    createdBy:
      remoteExisting && typeof remoteExisting.createdBy === 'string'
        ? remoteExisting.createdBy
        : cloudUid,
    storeId: STORE_ID,
  };
}

function serializeRepairPayload(
  raw: RepairTicket,
  cloudUid: string,
  remoteExisting?: Record<string, unknown>
): Record<string, unknown> {
  const validStatuses = new Set([
    'Recibido',
    'En Diagnóstico',
    'Esperando Repuesto',
    'En Reparación',
    'Listo para Entrega',
    'Entregado',
    'Cancelado',
  ]);
  const historyLog = (Array.isArray(raw.historyLog) ? raw.historyLog : [])
    .map((line) => clampString(String(line || ''), 280))
    .filter(Boolean)
    .slice(-BLUEPRINT_LIMITS.maxHistoryLog);
  if (historyLog.length === 0) {
    historyLog.push('Registro de reparación.');
  }

  return {
    ticketCode: sanitizeCode(String(raw.ticketCode || `REP-${Date.now()}`), 40),
    customerName: clampString(String(raw.customerName || 'Cliente'), 100) || 'Cliente',
    customerPhone: clampString(String(raw.customerPhone ?? ''), 32),
    deviceBrand: clampString(String(raw.deviceBrand || 'Marca'), 60) || 'Marca',
    deviceModel: clampString(String(raw.deviceModel || 'Modelo'), 80) || 'Modelo',
    imei: clampString(String(raw.imei ?? ''), 40),
    issueDescription: clampString(String(raw.issueDescription || 'Revisión'), 500) || 'Revisión',
    diagnosis: clampString(String(raw.diagnosis ?? ''), 500),
    partsUsed: clampString(String(raw.partsUsed ?? ''), 300),
    estimatedCost: Math.max(0, Number(raw.estimatedCost) || 0),
    finalCost: Math.max(0, Number(raw.finalCost) || 0),
    warrantyCovered: Boolean(raw.warrantyCovered),
    warrantyId: clampString(String(raw.warrantyId ?? ''), 128),
    status: validStatuses.has(raw.status) ? raw.status : 'Recibido',
    technicianUid:
      remoteExisting && typeof remoteExisting.technicianUid === 'string'
        ? remoteExisting.technicianUid
        : cloudUid,
    technicianName: clampString(String(raw.technicianName || 'Técnico'), 100) || 'Técnico',
    historyLog,
    storeId: STORE_ID,
  };
}

function serializeDailyReportPayload(
  raw: DailyReport,
  cloudUid: string
): Record<string, unknown> {
  const dateKey = BLUEPRINT_LIMITS.dateKeyRegex.test(String(raw.dateKey || ''))
    ? raw.dateKey
    : new Date().toISOString().slice(0, 10);

  return {
    dateKey,
    totalSalesCount: Math.max(0, Math.floor(Number(raw.totalSalesCount) || 0)),
    totalRevenue: Math.max(0, Number(raw.totalRevenue) || 0),
    totalCost: Math.max(0, Number(raw.totalCost) || 0),
    grossProfit: Number(raw.grossProfit) || 0,
    repairsRevenue: Math.max(0, Number(raw.repairsRevenue) || 0),
    cashTotal: Math.max(0, Number(raw.cashTotal) || 0),
    cardTotal: Math.max(0, Number(raw.cardTotal) || 0),
    transferTotal: Math.max(0, Number(raw.transferTotal) || 0),
    topProduct: clampString(String(raw.topProduct ?? ''), 120),
    generatedByUid: cloudUid,
    generatedByName: clampString(String(raw.generatedByName || 'Sistema'), 100) || 'Sistema',
    status: raw.status === 'Cerrado' ? 'Cerrado' : 'Abierto',
    notes: clampString(String(raw.notes ?? ''), 500),
    storeId: STORE_ID,
  };
}

async function readSettingPayload(settingKey: CloudSettingKey): Promise<unknown> {
  switch (settingKey) {
    case 'receipt_settings':
      return getReceiptSettings();
    case 'pos_settings':
      return getPosSettings();
    case 'developer_system_settings':
      return getDeveloperSystemSettings();
    case 'warranty_sheet_settings':
      return getWarrantySheetSettings();
    case 'app_appearance_settings':
      return getAppAppearanceSettings();
    case 'login_presentation_settings':
      return getLoginPresentationSettings();
    case 'custom_product_categories':
      return getCustomProductCategories();
    case 'installed_app_settings':
      return getInstalledAppSettings();
    case 'visual_customization_settings':
      return getVisualCustomizationSettings();
  }
}

async function writeSingleDocToCloud(
  storeName: CloudSyncStoreName,
  docId: string,
  op: 'upsert' | 'delete',
  cloudUid: string
): Promise<boolean> {
  if (!isValidFirestoreId(docId)) return true;
  const key = registryKey(storeName, docId);
  const existingEntry = remoteDocRegistry.get(key);
  const docRef = doc(db, storeName, docId);

  if (op === 'delete') {
    if (state.role !== 'admin') {
      // Non-admin staff cannot hard-delete cloud docs; drop from queue cleanly
      return true;
    }
    try {
      await deleteDoc(docRef);
      remoteDocRegistry.delete(key);
      return true;
    } catch (err) {
      const msg = logAndExtractFirestoreError(err, OperationType.DELETE, `${storeName}/${docId}`);
      emitState({ errorMessage: msg });
      return false;
    }
  }

  const localRecord = await getLocalDoc<Record<string, unknown>>(storeName, docId);
  if (!localRecord) return true;

  let payload: Record<string, unknown>;
  if (storeName === 'products') {
    payload = serializeProductPayload(localRecord as unknown as Product, cloudUid, existingEntry?.data);
  } else if (storeName === 'sales') {
    payload = serializeSalePayload(localRecord as unknown as Sale, cloudUid, existingEntry?.data);
  } else if (storeName === 'warranties') {
    payload = serializeWarrantyPayload(localRecord as unknown as Warranty, cloudUid, existingEntry?.data);
  } else if (storeName === 'repairs') {
    payload = serializeRepairPayload(localRecord as unknown as RepairTicket, cloudUid, existingEntry?.data);
  } else {
    payload = serializeDailyReportPayload(localRecord as unknown as DailyReport, cloudUid);
  }

  try {
    if (!existingEntry) {
      if (storeName === 'sales' && payload.status === 'Anulada') {
        // Firestore rule requires sale creation status === 'Completada' before voiding
        const createPayload = {
          ...payload,
          status: 'Completada',
          cancelReason: '',
          cancelledByName: '',
          cancelledAtMs: 0,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        };
        await setDoc(docRef, createPayload);
        if (state.role === 'admin') {
          await updateDoc(docRef, {
            status: 'Anulada',
            cancelReason: payload.cancelReason,
            cancelledByName: payload.cancelledByName,
            cancelledAtMs: payload.cancelledAtMs,
            updatedAt: serverTimestamp(),
          });
        }
      } else {
        await setDoc(docRef, {
          ...payload,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
      remoteDocRegistry.set(key, { data: payload });
      return true;
    }

    // Update existing doc respecting role-based update rules
    if (storeName === 'sales') {
      if (state.role === 'admin' && payload.status === 'Anulada' && existingEntry.data.status !== 'Anulada') {
        await updateDoc(docRef, {
          status: 'Anulada',
          cancelReason: payload.cancelReason,
          cancelledByName: payload.cancelledByName,
          cancelledAtMs: payload.cancelledAtMs,
          updatedAt: serverTimestamp(),
        });
      }
      return true;
    }

    if (storeName === 'warranties' && state.role !== 'admin') {
      if (existingEntry.data.status === 'Vencida' || existingEntry.data.status === 'Anulada') {
        return true;
      }
      await updateDoc(docRef, {
        status: payload.status,
        notes: payload.notes,
        updatedAt: serverTimestamp(),
      });
      return true;
    }

    if (storeName === 'repairs' && state.role !== 'admin') {
      if (existingEntry.data.status === 'Entregado' || existingEntry.data.status === 'Cancelado') {
        return true;
      }
      await updateDoc(docRef, {
        diagnosis: payload.diagnosis,
        partsUsed: payload.partsUsed,
        estimatedCost: payload.estimatedCost,
        finalCost: payload.finalCost,
        warrantyCovered: payload.warrantyCovered,
        warrantyId: payload.warrantyId,
        status: payload.status,
        historyLog: payload.historyLog,
        updatedAt: serverTimestamp(),
      });
      return true;
    }

    if (storeName === 'dailyReports' && state.role !== 'admin') {
      if (existingEntry.data.status === 'Cerrado') {
        return true;
      }
      await updateDoc(docRef, {
        totalSalesCount: payload.totalSalesCount,
        totalRevenue: payload.totalRevenue,
        totalCost: payload.totalCost,
        grossProfit: payload.grossProfit,
        repairsRevenue: payload.repairsRevenue,
        cashTotal: payload.cashTotal,
        cardTotal: payload.cardTotal,
        transferTotal: payload.transferTotal,
        topProduct: payload.topProduct,
        generatedByUid: cloudUid,
        generatedByName: payload.generatedByName,
        status: payload.status,
        notes: payload.notes,
        updatedAt: serverTimestamp(),
      });
      return true;
    }

    if (storeName === 'products' && state.role !== 'admin') {
      await updateDoc(docRef, {
        stock: payload.stock,
        location: payload.location,
        name: payload.name,
        brand: payload.brand,
        model: payload.model,
        category: payload.category,
        condition: payload.condition,
        storage: payload.storage,
        color: payload.color,
        salePrice: payload.salePrice,
        minStock: payload.minStock,
        warrantyMonths: payload.warrantyMonths,
        imeiRequired: payload.imeiRequired,
        supplier: payload.supplier,
        description: payload.description,
        barcode: payload.barcode,
        qrCodeData: payload.qrCodeData,
        sku: payload.sku,
        imageUrl: payload.imageUrl,
        updatedBy: cloudUid,
        updatedAt: serverTimestamp(),
      });
      return true;
    }

    await updateDoc(docRef, {
      ...payload,
      updatedAt: serverTimestamp(),
    });
    return true;
  } catch (err) {
    const msg = logAndExtractFirestoreError(err, OperationType.WRITE, `${storeName}/${docId}`);
    emitState({ errorMessage: msg });
    return false;
  }
}

async function writeSingleSettingToCloud(
  settingKey: CloudSettingKey,
  cloudUid: string
): Promise<boolean> {
  if (state.role !== 'admin' && settingKey !== 'custom_product_categories') {
    return true;
  }
  const value = await readSettingPayload(settingKey);
  const payloadJson = JSON.stringify(value);
  if (payloadJson.length > 695000) {
    emitState({
      errorMessage: `La configuración "${settingKey}" supera el límite de 695 KB en la nube (reduce el peso del logo o imagen).`,
    });
    return true;
  }
  const docRef = doc(db, 'storeSettings', settingKey);
  const key = registryKey('storeSettings', settingKey);
  const exists = remoteDocRegistry.has(key);

  try {
    if (!exists) {
      await setDoc(docRef, {
        settingKey,
        payloadJson,
        updatedBy: cloudUid,
        storeId: STORE_ID,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      remoteDocRegistry.set(key, {
        data: { settingKey, payloadJson, updatedBy: cloudUid, storeId: STORE_ID },
      });
    } else {
      await updateDoc(docRef, {
        payloadJson,
        updatedBy: cloudUid,
        updatedAt: serverTimestamp(),
      });
    }
    return true;
  } catch (err) {
    const msg = logAndExtractFirestoreError(err, OperationType.WRITE, `storeSettings/${settingKey}`);
    emitState({ errorMessage: msg });
    return false;
  }
}

async function flushPendingOps(): Promise<void> {
  if (flushingPromise) return flushingPromise;
  flushingPromise = (async () => {
    const uid = state.uid;
    if (!uid || !state.authorized) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;

    const ops = await readPendingOps();
    const entries = Object.values(ops);
    if (entries.length === 0) {
      emitState({ pendingCount: 0, status: 'synced' });
      return;
    }

    emitState({ status: 'syncing' });
    let allSucceeded = true;

    for (const item of entries) {
      if (!state.uid || !state.authorized) break;
      let ok = false;
      if (item.kind === 'doc' && item.storeName && item.docId) {
        ok = await writeSingleDocToCloud(item.storeName, item.docId, item.op, uid);
      } else if (item.kind === 'setting' && item.settingKey) {
        ok = await writeSingleSettingToCloud(item.settingKey, uid);
      } else {
        ok = true;
      }

      if (ok) {
        const latest = await readPendingOps();
        if (latest[item.key]?.queuedAtMs === item.queuedAtMs) {
          delete latest[item.key];
          await writePendingOps(latest);
        }
      } else {
        allSucceeded = false;
      }
    }

    const remaining = await readPendingOps();
    emitState({
      pendingCount: Object.keys(remaining).length,
      lastSyncAtMs: Date.now(),
      status: allSucceeded && Object.keys(remaining).length === 0 ? 'synced' : state.errorMessage ? 'error' : 'synced',
    });
  })().finally(() => {
    flushingPromise = null;
  });

  return flushingPromise;
}

function clearCloudListeners() {
  while (activeUnsubs.length > 0) {
    const unsub = activeUnsubs.pop();
    try {
      unsub?.();
    } catch {
      // ignore
    }
  }
  remoteDocRegistry.clear();
  mirrorDeletionsReady = false;
}

function getPendingIdsForStore(
  ops: Record<string, PendingCloudOp>,
  storeName: CloudSyncStoreName
): { upsertIds: Set<string>; deleteIds: Set<string> } {
  const upsertIds = new Set<string>();
  const deleteIds = new Set<string>();
  for (const op of Object.values(ops)) {
    if (op.kind === 'doc' && op.storeName === storeName && op.docId) {
      if (op.op === 'delete') deleteIds.add(op.docId);
      else upsertIds.add(op.docId);
    }
  }
  return { upsertIds, deleteIds };
}

function convertRemoteDocForLocal(
  docId: string,
  data: Record<string, unknown>
): Record<string, unknown> {
  const createdAtMs = toMillisSafe(data.createdAt, Date.now());
  const updatedAtMs = toMillisSafe(data.updatedAt, createdAtMs);
  const copy: Record<string, unknown> = { ...data };
  delete copy.createdAt;
  delete copy.updatedAt;
  return {
    ...copy,
    id: docId,
    createdAtMs,
    updatedAtMs,
  };
}

async function reconcileInitialLocalAndCloud(
  cloudUid: string,
  role: 'admin' | 'staff',
  sessionVersion: number
): Promise<void> {
  const ops = await readPendingOps();

  for (const storeName of SYNC_COLLECTIONS) {
    if (sessionVersion !== authSessionVersion) return;
    const q = query(
      collection(db, storeName),
      where('storeId', '==', STORE_ID),
      limit(500)
    );
    const snap = await getDocs(q);
    const remoteRecords: Record<string, unknown>[] = [];
    const remoteById = new Map<string, { updatedMs: number; data: Record<string, unknown> }>();

    snap.forEach((docSnap) => {
      const data = docSnap.data() as Record<string, unknown>;
      remoteDocRegistry.set(registryKey(storeName, docSnap.id), {
        createdAt: data.createdAt instanceof Timestamp ? data.createdAt : undefined,
        data,
      });
      const localFormatted = convertRemoteDocForLocal(docSnap.id, data);
      remoteRecords.push(localFormatted);
      remoteById.set(docSnap.id, {
        updatedMs: Number(localFormatted.updatedAtMs) || 0,
        data,
      });
    });

    // Identify local records that do not exist in Firestore yet or are newer offline edits
    const localRows = await getAllLocalDocsRaw<Record<string, unknown> & { id: string; updatedAtMs?: number }>(
      storeName
    );
    const batch = writeBatch(db);
    let batchOpsCount = 0;

    for (const localItem of localRows) {
      if (!localItem?.id || !isValidFirestoreId(localItem.id)) continue;
      const remote = remoteById.get(localItem.id);
      if (!remote) {
        if (batchOpsCount < 400) {
          let payload: Record<string, unknown>;
          if (storeName === 'products') {
            payload = serializeProductPayload(localItem as unknown as Product, cloudUid);
          } else if (storeName === 'sales') {
            payload = serializeSalePayload(localItem as unknown as Sale, cloudUid);
          } else if (storeName === 'warranties') {
            payload = serializeWarrantyPayload(localItem as unknown as Warranty, cloudUid);
          } else if (storeName === 'repairs') {
            payload = serializeRepairPayload(localItem as unknown as RepairTicket, cloudUid);
          } else {
            payload = serializeDailyReportPayload(localItem as unknown as DailyReport, cloudUid);
          }
          if (storeName === 'sales' && payload.status === 'Anulada') {
            await writeSingleDocToCloud('sales', localItem.id, 'upsert', cloudUid);
          } else {
            batch.set(doc(db, storeName, localItem.id), {
              ...payload,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
            remoteDocRegistry.set(registryKey(storeName, localItem.id), { data: payload });
            batchOpsCount += 1;
          }
        } else {
          const key = `doc:${storeName}:${localItem.id}`;
          ops[key] = {
            key,
            kind: 'doc',
            storeName,
            docId: localItem.id,
            op: 'upsert',
            queuedAtMs: Date.now(),
          };
        }
      } else {
        const localUpdatedMs = Number(localItem.updatedAtMs) || 0;
        const key = `doc:${storeName}:${localItem.id}`;
        if (ops[key] && localUpdatedMs > remote.updatedMs + 1500) {
          // keep queued so flushPendingOps updates remote
        }
      }
    }

    if (batchOpsCount > 0) {
      await batch.commit();
    }

    const { upsertIds, deleteIds } = getPendingIdsForStore(ops, storeName);
    await applyCloudCollectionSnapshot(storeName, remoteRecords, {
      pendingUpsertIds: upsertIds,
      pendingDeleteIds: deleteIds,
      mirrorDeletions: false,
    });
  }

  // Reconcile storeSettings
  const settingsSnap = await getDocs(
    query(collection(db, 'storeSettings'), where('storeId', '==', STORE_ID), limit(50))
  );
  const remoteSettingsMap = new Map<string, Record<string, unknown>>();
  settingsSnap.forEach((docSnap) => {
    const data = docSnap.data() as Record<string, unknown>;
    remoteDocRegistry.set(registryKey('storeSettings', docSnap.id), {
      createdAt: data.createdAt instanceof Timestamp ? data.createdAt : undefined,
      data,
    });
    remoteSettingsMap.set(docSnap.id, data);
  });

  for (const settingKey of SETTING_KEYS) {
    if (sessionVersion !== authSessionVersion) return;
    const remoteDoc = remoteSettingsMap.get(settingKey);
    if (remoteDoc && typeof remoteDoc.payloadJson === 'string') {
      try {
        const parsed = JSON.parse(remoteDoc.payloadJson);
        await applyCloudSettingSilent(settingKey, parsed);
      } catch {
        // ignore malformed setting payload
      }
    } else if (role === 'admin' || settingKey === 'custom_product_categories') {
      await writeSingleSettingToCloud(settingKey, cloudUid);
    }
  }

  await writePendingOps(ops);
  mirrorDeletionsReady = true;
}

function attachRealtimeListeners(role: 'admin' | 'staff', sessionVersion: number) {
  for (const storeName of SYNC_COLLECTIONS) {
    const q = query(
      collection(db, storeName),
      where('storeId', '==', STORE_ID),
      limit(500)
    );
    const unsub = onSnapshot(
      q,
      (snapshot) => {
        if (sessionVersion !== authSessionVersion) return;
        const remoteRecords: Record<string, unknown>[] = [];
        snapshot.forEach((docSnap) => {
          const data = docSnap.data() as Record<string, unknown>;
          remoteDocRegistry.set(registryKey(storeName, docSnap.id), {
            createdAt: data.createdAt instanceof Timestamp ? data.createdAt : undefined,
            data,
          });
          remoteRecords.push(convertRemoteDocForLocal(docSnap.id, data));
        });

        void (async () => {
          const ops = await readPendingOps();
          const { upsertIds, deleteIds } = getPendingIdsForStore(ops, storeName);
          await applyCloudCollectionSnapshot(storeName, remoteRecords, {
            pendingUpsertIds: upsertIds,
            pendingDeleteIds: deleteIds,
            mirrorDeletions: mirrorDeletionsReady,
          });
          emitState({ lastSyncAtMs: Date.now() });
        })();
      },
      (err) => {
        const msg = logAndExtractFirestoreError(err, OperationType.LIST, storeName);
        emitState({ status: 'error', errorMessage: msg });
      }
    );
    activeUnsubs.push(unsub);
  }

  const settingsQuery = query(
    collection(db, 'storeSettings'),
    where('storeId', '==', STORE_ID),
    limit(50)
  );
  const unsubSettings = onSnapshot(
    settingsQuery,
    (snapshot) => {
      if (sessionVersion !== authSessionVersion) return;
      void (async () => {
        for (const docSnap of snapshot.docs) {
          const data = docSnap.data() as Record<string, unknown>;
          remoteDocRegistry.set(registryKey('storeSettings', docSnap.id), {
            createdAt: data.createdAt instanceof Timestamp ? data.createdAt : undefined,
            data,
          });
          const key = docSnap.id as CloudSettingKey;
          if (!SETTING_KEYS.includes(key) || typeof data.payloadJson !== 'string') {
            continue;
          }
          try {
            const parsed = JSON.parse(data.payloadJson);
            await applyCloudSettingSilent(key, parsed);
          } catch {
            // ignore invalid JSON
          }
        }
        emitState({ lastSyncAtMs: Date.now() });
      })();
    },
    (err) => {
      const msg = logAndExtractFirestoreError(err, OperationType.LIST, 'storeSettings');
      emitState({ status: 'error', errorMessage: msg });
    }
  );
  activeUnsubs.push(unsubSettings);

  if (isBootstrapCloudAdmin()) {
    const accessQuery = query(
      collection(db, 'storeAccess'),
      where('storeId', '==', STORE_ID),
      limit(100)
    );
    const unsubAccess = onSnapshot(
      accessQuery,
      (snapshot) => {
        if (sessionVersion !== authSessionVersion) return;
        const grants: StoreAccessGrant[] = snapshot.docs.map((docSnap) => {
          const d = docSnap.data() as Record<string, unknown>;
          return {
            id: docSnap.id,
            email: String(d.email || ''),
            displayName: String(d.displayName || ''),
            role: d.role === 'admin' ? 'admin' : 'staff',
            allowedTabs: Array.isArray(d.allowedTabs)
              ? (d.allowedTabs as NavTab[])
              : [...DEFAULT_STAFF_MENU_TABS],
            active: d.active !== false,
            storeId: String(d.storeId || STORE_ID),
            createdBy: String(d.createdBy || ''),
            createdAtMs: toMillisSafe(d.createdAt, 0),
            updatedAtMs: toMillisSafe(d.updatedAt, 0),
          };
        });
        grants.sort((a, b) => a.email.localeCompare(b.email));
        emitState({ accessGrants: grants });
      },
      (err) => {
        const msg = logAndExtractFirestoreError(err, OperationType.LIST, 'storeAccess');
        emitState({ errorMessage: msg });
      }
    );
    activeUnsubs.push(unsubAccess);
  }
}

async function handleVerifiedFirebaseUser(fbUser: User | null): Promise<void> {
  authSessionVersion += 1;
  const sessionVersion = authSessionVersion;
  clearCloudListeners();

  if (!fbUser || !fbUser.email) {
    emitState({
      firebaseUser: null,
      uid: null,
      email: null,
      displayName: null,
      role: null,
      allowedTabs: [],
      authorized: false,
      status: 'disconnected',
      errorMessage: null,
      accessGrants: [],
    });
    return;
  }

  const email = fbUser.email.trim().toLowerCase();
  const displayName = clampString(
    fbUser.displayName || deriveUsernameFromEmail(email),
    100
  );

  emitState({
    firebaseUser: fbUser,
    uid: fbUser.uid,
    email,
    displayName,
    status: 'connecting',
    errorMessage: null,
    authorized: false,
  });

  if (!fbUser.emailVerified) {
    emitState({
      status: 'unauthorized',
      authorized: false,
      errorMessage: 'Tu cuenta de Google debe tener el correo verificado para sincronizar.',
    });
    return;
  }

  const isRootOwner = email === BOOTSTRAP_ADMIN_EMAIL.toLowerCase();
  const accessId = emailToAccessDocId(email);

  try {
    const [adminSnap, userSnap, grantSnap] = await Promise.all([
      getDoc(doc(db, 'admins', fbUser.uid)),
      getDoc(doc(db, 'users', fbUser.uid)),
      getDoc(doc(db, 'storeAccess', accessId)),
    ]);

    if (sessionVersion !== authSessionVersion) return;

    const grantData = grantSnap.exists()
      ? (grantSnap.data() as Record<string, unknown>)
      : null;
    const grantValid =
      grantData &&
      grantData.active === true &&
      grantData.storeId === STORE_ID &&
      String(grantData.email || '').toLowerCase() === email;

    const existingUserData = userSnap.exists()
      ? (userSnap.data() as Record<string, unknown>)
      : null;

    const isAuthorized =
      isRootOwner ||
      Boolean(grantValid) ||
      adminSnap.exists() ||
      Boolean(existingUserData && existingUserData.active === true && existingUserData.storeId === STORE_ID);

    if (!isAuthorized) {
      emitState({
        authorized: false,
        role: null,
        allowedTabs: [],
        status: 'unauthorized',
        errorMessage: `El correo ${email} no está autorizado en esta tienda. Pide al administrador (${BOOTSTRAP_ADMIN_EMAIL}) que lo agregue en Equipo y Roles.`,
      });
      return;
    }

    const effectiveRole: 'admin' | 'staff' =
      isRootOwner ||
      adminSnap.exists() ||
      (grantValid && grantData?.role === 'admin') ||
      existingUserData?.role === 'admin'
        ? 'admin'
        : 'staff';

    const rawTabs = isRootOwner
      ? [...DEFAULT_ADMIN_MENU_TABS]
      : grantValid && Array.isArray(grantData?.allowedTabs)
        ? (grantData.allowedTabs as NavTab[])
        : Array.isArray(existingUserData?.allowedTabs)
          ? (existingUserData.allowedTabs as NavTab[])
          : effectiveRole === 'admin'
            ? [...DEFAULT_ADMIN_MENU_TABS]
            : [...DEFAULT_STAFF_MENU_TABS];

    const effectiveTabs = resolveUserAllowedTabs(effectiveRole, rawTabs);
    const username = deriveUsernameFromEmail(email);

    if (effectiveRole === 'admin' && !adminSnap.exists()) {
      await setDoc(doc(db, 'admins', fbUser.uid), {
        uid: fbUser.uid,
        email,
        createdAt: serverTimestamp(),
      });
    }

    if (!userSnap.exists()) {
      await setDoc(doc(db, 'users', fbUser.uid), {
        uid: fbUser.uid,
        username,
        email,
        displayName,
        role: effectiveRole,
        allowedTabs: effectiveTabs,
        active: true,
        storeId: STORE_ID,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else if (effectiveRole === 'admin') {
      await updateDoc(doc(db, 'users', fbUser.uid), {
        displayName,
        role: effectiveRole,
        allowedTabs: effectiveTabs,
        active: true,
        updatedAt: serverTimestamp(),
      });
    }

    const teamSnap = await getDoc(doc(db, 'teamMembers', fbUser.uid));
    if (!teamSnap.exists()) {
      await setDoc(doc(db, 'teamMembers', fbUser.uid), {
        uid: fbUser.uid,
        username,
        displayName,
        role: effectiveRole,
        allowedTabs: effectiveTabs,
        active: true,
        storeId: STORE_ID,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else if (effectiveRole === 'admin') {
      await updateDoc(doc(db, 'teamMembers', fbUser.uid), {
        displayName,
        role: effectiveRole,
        allowedTabs: effectiveTabs,
        active: true,
        updatedAt: serverTimestamp(),
      });
    }

    if (sessionVersion !== authSessionVersion) return;

    emitState({
      authorized: true,
      role: effectiveRole,
      allowedTabs: effectiveTabs,
      status: 'syncing',
      errorMessage: null,
    });

    await reconcileInitialLocalAndCloud(fbUser.uid, effectiveRole, sessionVersion);
    if (sessionVersion !== authSessionVersion) return;

    attachRealtimeListeners(effectiveRole, sessionVersion);
    await flushPendingOps();
  } catch (err) {
    if (sessionVersion !== authSessionVersion) return;
    const msg = logAndExtractFirestoreError(err, OperationType.GET, `storeAccess/${accessId}`);
    emitState({
      authorized: false,
      status: 'error',
      errorMessage: msg,
    });
  }
}

export function ensureCloudSyncInitialized(): void {
  if (initialized) return;
  initialized = true;

  void readPendingOps().then((ops) => {
    emitState({ pendingCount: Object.keys(ops).length });
  });

  subscribeLocalMutations((event) => {
    void (async () => {
      if (event.kind === 'bulk_import') {
        await enqueueAllLocalDocsForSync();
      } else if (event.kind === 'doc') {
        await enqueuePendingOp({
          kind: 'doc',
          storeName: event.storeName,
          docId: event.docId,
          op: event.op,
        });
      } else if (event.kind === 'setting') {
        await enqueuePendingOp({
          kind: 'setting',
          settingKey: event.settingKey,
          op: 'upsert',
        });
      }

      if (state.authorized && state.uid) {
        await flushPendingOps();
      }
    })();
  });

  if (typeof window !== 'undefined') {
    window.addEventListener('online', () => {
      if (state.authorized && state.uid) {
        void flushPendingOps();
      }
    });
  }

  authObserverReady = authPersistenceReady
    .then(async () => {
      const freshLoginRequired =
        typeof window !== 'undefined' &&
        new URLSearchParams(window.location.search).get('fresh-login') === '1';
      if (freshLoginRequired) {
        await firebaseSignOut(auth);
      }
      onAuthStateChanged(auth, (fbUser) => {
        void handleVerifiedFirebaseUser(fbUser);
      });
    })
    .catch((err: unknown) => {
      authInitializationError =
        err instanceof Error
          ? err
          : new Error('No se pudo preparar la sesión de Google.');
      emitState({
        status: 'error',
        errorMessage: authInitializationError.message,
      });
    });
}

export async function signInWithGoogleCloud(): Promise<CloudSyncState> {
  ensureCloudSyncInitialized();
  await authObserverReady;
  if (authInitializationError) throw authInitializationError;
  emitState({ status: 'connecting', errorMessage: null });
  try {
    const result = await signInWithPopup(auth, googleProvider);
    await handleVerifiedFirebaseUser(result.user);
    return state;
  } catch (err) {
    const code =
      err && typeof err === 'object' && 'code' in err
        ? String((err as { code?: unknown }).code || '')
        : '';
    let message =
      err instanceof Error ? err.message : 'No se pudo iniciar sesión con Google.';
    if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
      message = 'Se cerró la ventana de Google antes de completar el acceso.';
    } else if (code === 'auth/popup-blocked') {
      message = 'El navegador bloqueó la ventana emergente de Google. Permite las ventanas emergentes e inténtalo de nuevo.';
    } else if (code === 'auth/unauthorized-domain') {
      const host =
        typeof window !== 'undefined' ? window.location.hostname : '';
      const originLabel =
        typeof window !== 'undefined' ? window.location.origin : 'este origen';
      const projectId = auth.app.options.projectId || 'tu proyecto';
      if (host === 'localhost') {
        message = `El dominio "localhost" aún no está autorizado en Firebase Authentication (proyecto ${projectId}). Entra a Firebase Console → Authentication → Settings → Authorized domains, pulsa "Add domain", escribe "localhost" y guarda.`;
      } else if (host === '127.0.0.1') {
        message = `El dominio ${originLabel} no está autorizado en Firebase Authentication. Abre desde http://localhost${window.location.port ? `:${window.location.port}` : ''} y asegúrate de tener "localhost" en Authorized domains de Firebase Console.`;
      } else {
        message = `El dominio "${host || originLabel}" no está autorizado en Firebase Authentication (proyecto ${projectId}). Agrégalo en Firebase Console → Authentication → Settings → Authorized domains.`;
      }
    } else if (code === 'auth/network-request-failed') {
      message = 'Sin conexión a internet para autenticar con Google.';
    }
    emitState({
      status: state.authorized ? state.status : 'error',
      errorMessage: message,
    });
    throw new Error(message);
  }
}

export async function signOutGoogleCloud(): Promise<void> {
  authSessionVersion += 1;
  clearCloudListeners();
  await authPersistenceReady;
  await firebaseSignOut(auth);
  emitState({
    firebaseUser: null,
    uid: null,
    email: null,
    displayName: null,
    role: null,
    allowedTabs: [],
    authorized: false,
    status: 'disconnected',
    errorMessage: null,
    accessGrants: [],
  });
}

export async function syncNowWithCloud(): Promise<void> {
  if (!state.uid || !state.authorized) {
    throw new Error('Primero conecta una cuenta de Google autorizada.');
  }
  emitState({ status: 'syncing', errorMessage: null });
  await enqueueAllLocalDocsForSync();
  await flushPendingOps();
}

export async function grantGoogleStoreAccess(input: {
  email: string;
  displayName: string;
  role: 'admin' | 'staff';
  allowedTabs: NavTab[];
}): Promise<void> {
  if (!isBootstrapCloudAdmin()) {
    throw new Error(`Solo ${BOOTSTRAP_ADMIN_EMAIL} puede autorizar nuevas computadoras o correos.`);
  }
  const cleanEmail = input.email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail) || cleanEmail.length > 160) {
    throw new Error('Ingresa un correo electrónico válido (ej. empleado@gmail.com).');
  }
  const cleanName = clampString(input.displayName || deriveUsernameFromEmail(cleanEmail), 100);
  if (!cleanName) {
    throw new Error('Ingresa el nombre del colaborador o computadora.');
  }
  const accessId = emailToAccessDocId(cleanEmail);
  const safeRole: 'admin' | 'staff' = input.role === 'admin' ? 'admin' : 'staff';
  const tabs = resolveUserAllowedTabs(safeRole, input.allowedTabs);

  const docRef = doc(db, 'storeAccess', accessId);
  try {
    const existing = await getDoc(docRef);
    if (!existing.exists()) {
      await setDoc(docRef, {
        email: cleanEmail,
        displayName: cleanName,
        role: safeRole,
        allowedTabs: tabs,
        active: true,
        storeId: STORE_ID,
        createdBy: state.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(docRef, {
        displayName: cleanName,
        role: safeRole,
        allowedTabs: tabs,
        active: true,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `storeAccess/${accessId}`);
  }
}

export async function updateGoogleStoreAccess(
  accessId: string,
  updates: {
    displayName?: string;
    role?: 'admin' | 'staff';
    allowedTabs?: NavTab[];
    active?: boolean;
  }
): Promise<void> {
  if (!isBootstrapCloudAdmin()) {
    throw new Error(`Solo ${BOOTSTRAP_ADMIN_EMAIL} puede modificar permisos en la nube.`);
  }
  const existing = state.accessGrants.find((g) => g.id === accessId);
  if (!existing) {
    throw new Error('Acceso no encontrado.');
  }
  const nextRole = updates.role ? (updates.role === 'admin' ? 'admin' : 'staff') : existing.role;
  const nextTabs = resolveUserAllowedTabs(
    nextRole,
    updates.allowedTabs ?? existing.allowedTabs
  );
  try {
    await updateDoc(doc(db, 'storeAccess', accessId), {
      displayName: clampString(updates.displayName ?? existing.displayName, 100),
      role: nextRole,
      allowedTabs: nextTabs,
      active: updates.active !== undefined ? Boolean(updates.active) : existing.active,
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `storeAccess/${accessId}`);
  }
}

export async function revokeGoogleStoreAccess(accessId: string): Promise<void> {
  if (!isBootstrapCloudAdmin()) {
    throw new Error(`Solo ${BOOTSTRAP_ADMIN_EMAIL} puede revocar accesos.`);
  }
  try {
    await deleteDoc(doc(db, 'storeAccess', accessId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `storeAccess/${accessId}`);
  }
}
