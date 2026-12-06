import { 
  doc, 
  getDoc, 
  setDoc, 
  updateDoc,
  getDocFromServer,
  getDocs,
  getDocsFromServer,
  Timestamp,
  collection,
  addDoc,
  query,
  orderBy,
  limit,
  serverTimestamp,
  deleteField,
  deleteDoc,
  runTransaction
} from "firebase/firestore";
import { auth, db } from "../firebase";
import { safeStorage } from "../lib/safeStorage";

import { Notification, Outlet } from "../types";
import { OUTLETS, normalizeOutletKey, getActiveOutletNames } from "../constants";

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
  LISTEN = 'listen'
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  }
}

const COLLECTION_NAME = "dashboards";
const GLOBAL_COLLECTION = "system_data";
const GLOBAL_DOC_ID = "global_data";
const GLOBAL_REPORTS_ID = "global_reports";
const NOTIFICATIONS_COLLECTION = "notifications";

// Helper to remove undefined values, nested arrays, and invalid numbers recursively for Firestore safety
function cleanData(obj: any, depth: number = 0): any {
  if (depth > 18) return undefined;
  if (obj === undefined) return undefined;
  if (obj === null) return null;
  if (typeof obj === 'number') {
    return Number.isFinite(obj) ? obj : 0;
  }
  if (typeof obj === 'boolean' || typeof obj === 'string') {
    return obj;
  }
  if (obj instanceof Date) {
    return Number.isNaN(obj.getTime()) ? null : obj.toISOString();
  }
  if (Array.isArray(obj)) {
    const cleanedItems: any[] = [];
    for (let i = 0; i < obj.length; i++) {
      const cleanedItem = cleanData(obj[i], depth + 1);
      if (cleanedItem === undefined) continue;
      // Firestore rejects nested arrays directly inside arrays
      if (Array.isArray(cleanedItem)) {
        cleanedItems.push(
          Object.fromEntries(cleanedItem.map((sub, idx) => [String(idx), sub]))
        );
      } else {
        cleanedItems.push(cleanedItem);
      }
    }
    return cleanedItems;
  }
  if (typeof obj === 'object') {
    if (obj instanceof Timestamp) return obj;

    const constructorName = obj.constructor ? obj.constructor.name : '';
    if (
      constructorName.includes('FieldValue') ||
      obj._methodName ||
      obj.type === 'serverTimestamp' ||
      (obj._delegate && typeof obj._delegate === 'object')
    ) {
      return obj;
    }

    const isPlain = obj.constructor === Object || Object.getPrototypeOf(obj) === null;
    if (!isPlain) return undefined;

    const result: Record<string, any> = {};
    Object.entries(obj).forEach(([k, v]) => {
      if (!k) return;
      const cleanedVal = cleanData(v, depth + 1);
      if (cleanedVal !== undefined) {
        result[k] = cleanedVal;
      }
    });
    return result;
  }
  return undefined;
}

export function toTimestampMs(val: any): number {
  if (val === null || val === undefined) return 0;
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  if (typeof val === 'string') {
    const parsed = Date.parse(val);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? 0 : val.getTime();
  if (typeof val === 'object') {
    if (typeof val.toMillis === 'function') {
      try {
        return val.toMillis();
      } catch {
        // ignore
      }
    }
    if (typeof val.toDate === 'function') {
      try {
        return val.toDate().getTime();
      } catch {
        // ignore
      }
    }
    const secs = typeof val.seconds === 'number' ? val.seconds : val._seconds;
    const nanos = typeof val.nanoseconds === 'number' ? val.nanoseconds : (val._nanoseconds || 0);
    if (typeof secs === 'number') {
      return secs * 1000 + Math.floor(nanos / 1e6);
    }
  }
  return 0;
}

function toIsoStringSafe(val: any): string | null {
  const ms = toTimestampMs(val);
  if (ms <= 0) return null;
  try {
    return new Date(ms).toISOString();
  } catch {
    return null;
  }
}

export function mergeDeep(older: any, newer: any): any {
  if (older === undefined) return newer;
  if (newer === undefined) return older;
  if (older === null || newer === null) return newer !== undefined && newer !== null ? newer : older;
  if (typeof older !== 'object' || typeof newer !== 'object') return newer !== undefined ? newer : older;

  // Newer array takes precedence over older array; if newer array is empty but older isn't, trust newer only when explicitly non-empty or handle via timestamped merge
  if (Array.isArray(older) || Array.isArray(newer)) {
    if (Array.isArray(newer)) {
      if (newer.length > 0 || !Array.isArray(older) || older.length === 0) {
        return newer;
      }
      return older;
    }
    return older;
  }

  const merged: any = { ...older };
  Object.keys(newer).forEach(key => {
    if (older[key] !== undefined) {
      merged[key] = mergeDeep(older[key], newer[key]);
    } else {
      merged[key] = newer[key];
    }
  });
  return merged;
}

// Clear any persistent stale quota exceed settings on load to make the app online again
try {
  safeStorage.removeItem('FIRESTORE_QUOTA_EXCEEDED');
  safeStorage.removeItem('FIRESTORE_QUOTA_ERROR_TIME');
} catch (e) {
  // Ignore safeStorage access errors
}

let quotaExceeded = false;
let lastQuotaErrorTime = 0;
const QUOTA_RETRY_INTERVAL = 15 * 1000; // 15 seconds fast retry instead of 1 hour lockout

export function isOfflineError(error: unknown): boolean {
  const errorMessage = error instanceof Error ? error.message : String(error);
  return (
    errorMessage.includes('client is offline') || 
    errorMessage.includes('Failed to get document because the client is offline') ||
    errorMessage.includes('offline') ||
    errorMessage.includes('Could not reach Cloud Firestore')
  );
}

function checkQuota(): boolean {
  return true;
}

async function pruneOldNotifications(maxKeep: number = 50): Promise<void> {
  try {
    const notifRef = collection(db, NOTIFICATIONS_COLLECTION);
    const q = query(notifRef, orderBy("timestamp", "desc"));
    const snap = await getDocs(q);
    if (snap.docs.length > maxKeep) {
      const staleDocs = snap.docs.slice(maxKeep);
      await Promise.all(staleDocs.map((d) => deleteDoc(d.ref).catch(() => {})));
    }
  } catch {
    // Ignore prune errors if offline or non-admin delete permission is restricted
  }
}

const NOTIF_DEDUP_WINDOW_MS = 2 * 60 * 1000;
const recentNotificationWriteCache: Record<string, number> = {};

function shouldSkipDuplicateNotification(outlet: string, message: string): boolean {
  const outletKey = normalizeOutletKey(outlet) || (outlet || '').trim().toUpperCase();
  const msgKey = (message || '').trim().toLowerCase();
  const key = `${outletKey}::${msgKey}`;
  const now = Date.now();
  const last = recentNotificationWriteCache[key] || 0;
  if (now - last < NOTIF_DEDUP_WINDOW_MS) {
    return true;
  }
  recentNotificationWriteCache[key] = now;
  return false;
}

export async function pushNotification(user: string, outlet: Outlet, message: string): Promise<boolean> {
  if (!checkQuota()) return false;
  const safeUser = (user || 'user').trim().toLowerCase().slice(0, 128) || 'user';
  const safeOutlet = (outlet || 'OUTLET').trim().slice(0, 128) || 'OUTLET';
  const safeMessage = (message || '').trim().slice(0, 2048);
  if (!safeMessage) return false;
  if (shouldSkipDuplicateNotification(safeOutlet, safeMessage)) return true;

  try {
    const notifRef = collection(db, NOTIFICATIONS_COLLECTION);
    await addDoc(notifRef, {
      user: safeUser,
      outlet: safeOutlet,
      message: safeMessage,
      timestamp: serverTimestamp()
    });
    await pruneOldNotifications(50);
    return true;
  } catch (error) {
    console.warn('[CloudSync] Notification write warning:', error);
    return false;
  }
}

let activeListeners: (() => void)[] = [];

export function handleFirestoreError(error: unknown, operationType: OperationType | string, path: string | null) {
  const errorMessage = error instanceof Error ? error.message : String(error);
  const isQuotaError = errorMessage.includes('resource-exhausted') || errorMessage.includes('Quota exceeded');
  
  if (isQuotaError) {
    quotaExceeded = true;
    lastQuotaErrorTime = Date.now();
    console.warn('[CloudSync] Firestore rate limit or quota exceeded. Writes will retry in 15 seconds. Active listeners kept alive.');
    return;
  }

  if (isOfflineError(error) || errorMessage.includes('INTERNAL ASSERTION FAILED') || errorMessage.includes('Unexpected state')) {
    console.warn(`[CloudSync] Firestore operation (${operationType}) noted offline or internal assertion at path (${path}):`, errorMessage);
    // Return gracefully for ALL operations during offline state or internal assertion instead of throwing fatal crashes
    return;
  }

  const errInfo: FirestoreErrorInfo = {
    error: errorMessage,
    operationType: operationType as OperationType,
    path,
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: (auth.currentUser as any)?.tenantId,
      providerInfo: auth.currentUser?.providerData?.map(provider => ({
        providerId: provider.providerId,
        email: provider.email,
      })) || []
    }
  };
  
  const jsonError = JSON.stringify(errInfo);
  console.error('Firestore Error: ', jsonError);
  if (operationType === 'listen' || operationType === 'get' || operationType === 'list') {
    console.warn(`[CloudSync] Non-fatal ${operationType} failure at path: ${path}`);
    return;
  }
  throw new Error(jsonError);
}

// CRITICAL: Test connection on boot without hanging or triggering 10s backend timeouts
export async function testConnection() {
  try {
    const testPromise = getDocFromServer(doc(db, 'test', 'connection'));
    const timeoutPromise = new Promise((_, reject) => 
      setTimeout(() => reject(new Error('Connection test timeout')), 4000)
    );
    await Promise.race([testPromise, timeoutPromise]);
    console.info('[CloudSync] Firebase connection test succeeded. Clearing quota exceeded state if any.');
    resetQuotaExceeded();
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const isQuotaError = errorMessage.includes('resource-exhausted') || errorMessage.includes('Quota exceeded');
    if (isQuotaError) {
      quotaExceeded = true;
      lastQuotaErrorTime = Date.now();
      try {
        safeStorage.setItem('FIRESTORE_QUOTA_EXCEEDED', 'true');
        safeStorage.setItem('FIRESTORE_QUOTA_ERROR_TIME', String(lastQuotaErrorTime));
      } catch (e) {
        // Ignore safeStorage access errors
      }
    } else if (isOfflineError(error) || errorMessage.includes('INTERNAL ASSERTION FAILED') || errorMessage.includes('Unexpected state')) {
      console.warn("[CloudSync] Client is offline or assertion:", errorMessage);
    } else {
      console.warn("[CloudSync] Connection test warning:", errorMessage);
    }
  }
}
// Removed top-level testConnection() to avoid race conditions

// Global console filter to suppress persistent Firestore quota messages
const originalError = console.error;
const originalWarn = console.warn;

console.error = (...args) => {
  const msg = args.join(' ');
  if (
    msg.includes('resource-exhausted') || 
    msg.includes('Quota exceeded') ||
    msg.includes('client is offline') ||
    msg.includes('Client is offline') ||
    msg.includes('Failed to get document because the client is offline')
  ) return;
  originalError.apply(console, args);
};

console.warn = (...args) => {
  const msg = args.join(' ');
  if (msg.includes('maximum backoff delay')) return;
  originalWarn.apply(console, args);
};

export function startNotificationListener(onUpdate: (notifications: Notification[]) => void) {
  if (!checkQuota()) return () => {};
  
  let isSubscribed = true;
  const fetchNotifsOnce = async () => {
    if (!isSubscribed) return;
    try {
      const notifRef = collection(db, NOTIFICATIONS_COLLECTION);
      const q = query(notifRef, orderBy("timestamp", "desc"), limit(50));
      let snap;
      try {
        snap = await getDocsFromServer(q);
      } catch {
        snap = await getDocs(q);
      }
      const rawNotifs: Array<Notification & { _ts: number }> = [];
      snap.forEach((docSnap) => {
        const data = docSnap.data();
        const tsMs = toTimestampMs(data.timestamp);
        rawNotifs.push({
          id: docSnap.id,
          user: data.user,
          outlet: data.outlet,
          message: data.message,
          timestamp: toIsoStringSafe(data.timestamp) || (typeof data.timestamp === 'string' ? data.timestamp : new Date().toISOString()),
          _ts: tsMs
        });
      });

      rawNotifs.sort((a, b) => b._ts - a._ts);
      const isLegacyCamelDumpMsg = (msg: string) =>
        /^Menyimpan data [a-z][a-zA-Z0-9]*(?:,\s*[a-z][a-zA-Z0-9]*)*$/.test(msg.trim());
      const seenOutletMsg = new Set<string>();
      const dedupedNotifs: Notification[] = [];
      for (const item of rawNotifs) {
        const trimmedMsg = (item.message || '').trim();
        if (!trimmedMsg || isLegacyCamelDumpMsg(trimmedMsg)) continue;
        const outletKey = normalizeOutletKey(item.outlet) || (item.outlet || '').trim().toUpperCase();
        const msgKey = trimmedMsg.toLowerCase();
        const dedupKey = `${outletKey}::${msgKey}`;
        if (seenOutletMsg.has(dedupKey)) continue;
        seenOutletMsg.add(dedupKey);
        const { _ts: _ignored, ...cleanNotif } = item;
        dedupedNotifs.push(cleanNotif);
        if (dedupedNotifs.length >= 25) break;
      }

      if (isSubscribed) {
        onUpdate(dedupedNotifs);
      }
    } catch {
      // Ignore one-shot notification fetch errors
    }
  };

  fetchNotifsOnce();

  return () => {
    isSubscribed = false;
  };
}

export async function saveNotification(notification: any): Promise<boolean> {
  if (!checkQuota()) return false;
  try {
    const notifRef = collection(db, NOTIFICATIONS_COLLECTION);
    const payload = {
      ...notification,
      timestamp: typeof notification.timestamp === 'string' ? serverTimestamp() : notification.timestamp
    };
    await addDoc(notifRef, payload);
    await pruneOldNotifications(50);
    return true;
  } catch (error) {
    console.error('Error saving notification:', error);
    return false;
  }
}

export function getFlatUpdates(newValue: any, oldValue: any, prefix = "", depth = 0): Record<string, any> {
  const updates: Record<string, any> = {};

  if (!newValue || typeof newValue !== 'object' || Array.isArray(newValue)) {
    updates[prefix] = newValue;
    return updates;
  }

  // To prevent invalid Firestore field paths when keys contain special characters or dots,
  // and to avoid excessive fragmentation, stop flattening after depth 3.
  if (depth >= 3) {
    updates[prefix] = newValue;
    return updates;
  }

  Object.keys(newValue).forEach(key => {
    // If the key itself contains dots or special characters, don't flatten inside it to prevent FieldPath errors
    const hasDot = key.includes('.');
    const fullKey = prefix ? `${prefix}.${key}` : key;
    const newVal = newValue[key];
    const oldVal = oldValue ? oldValue[key] : undefined;

    if (newVal === undefined) return;

    if (hasDot || depth >= 2) {
      if (oldVal === undefined || JSON.stringify(newVal) !== JSON.stringify(oldVal)) {
        updates[fullKey] = newVal;
      }
      return;
    }

    if (oldVal === undefined) {
      updates[fullKey] = newVal;
    } else if (JSON.stringify(newVal) !== JSON.stringify(oldVal)) {
      if (newVal && typeof newVal === 'object' && !Array.isArray(newVal)) {
        if (oldVal && typeof oldVal === 'object' && !Array.isArray(oldVal)) {
          const subUpdates = getFlatUpdates(newVal, oldVal, fullKey, depth + 1);
          Object.assign(updates, subUpdates);
        } else {
          updates[fullKey] = newVal;
        }
      } else {
        updates[fullKey] = newVal;
      }
    }
  });

  return updates;
}

export function unpackOutletDocument(docData: any): any {
  if (!docData) return {};
  const rawMonthlyData = docData.monthlyData || {};
  const monthlyData: Record<string, any> = {};
  
  // Strictly only process valid numeric month keys 0..11 to avoid key pollution and data explosion
  for (let m = 0; m < 12; m++) {
    const k = m.toString();
    if (rawMonthlyData[k] && typeof rawMonthlyData[k] === 'object') {
      const { monthlyData: _ignored, ...cleanMonth } = rawMonthlyData[k];
      monthlyData[k] = cleanMonth;
    }
  }

  // Global authoritative fields from root document
  let rootStaffList: any[] = Array.isArray(docData.staffList) ? docData.staffList : [];
  if (docData.staffList === undefined) {
    for (let m = 11; m >= 0; m--) {
      const mStaff = monthlyData[m.toString()]?.staffList;
      if (Array.isArray(mStaff) && mStaff.length > 0) {
        rootStaffList = mStaff;
        break;
      }
    }
  }

  let rootLeaveRecords: any[] = Array.isArray(docData.leaveRecords) ? docData.leaveRecords : [];
  if (docData.leaveRecords === undefined) {
    for (let m = 11; m >= 0; m--) {
      const mLeave = monthlyData[m.toString()]?.leaveRecords;
      if (Array.isArray(mLeave) && mLeave.length > 0) {
        rootLeaveRecords = mLeave;
        break;
      }
    }
  }

  let rootManpowerData: Record<string, any> = (docData.manpowerData && typeof docData.manpowerData === 'object') ? docData.manpowerData : {};
  if (docData.manpowerData === undefined || Object.keys(rootManpowerData).length === 0) {
    for (let m = 11; m >= 0; m--) {
      const mMan = monthlyData[m.toString()]?.manpowerData;
      if (mMan && typeof mMan === 'object' && Object.keys(mMan).length > 0) {
        rootManpowerData = mMan;
        break;
      }
    }
  }

  let rootDailyOvertime: Record<string, any[]> = (docData.dailyOvertime && typeof docData.dailyOvertime === 'object') ? docData.dailyOvertime : {};
  if (docData.dailyOvertime === undefined || Object.keys(rootDailyOvertime).length === 0) {
    for (let m = 11; m >= 0; m--) {
      const mOT = monthlyData[m.toString()]?.dailyOvertime;
      if (mOT && typeof mOT === 'object' && Object.keys(mOT).length > 0) {
        rootDailyOvertime = mOT;
        break;
      }
    }
  }

  const pickFallbackObject = (rootVal: any, key: string): Record<string, any> => {
    if (rootVal && typeof rootVal === 'object' && !Array.isArray(rootVal) && Object.keys(rootVal).length > 0) {
      return rootVal;
    }
    const mergedObj: Record<string, any> = (rootVal && typeof rootVal === 'object' && !Array.isArray(rootVal)) ? { ...rootVal } : {};
    for (let m = 0; m < 12; m++) {
      const mVal = monthlyData[m.toString()]?.[key];
      if (mVal && typeof mVal === 'object' && !Array.isArray(mVal)) {
        Object.assign(mergedObj, mVal);
      }
    }
    return mergedObj;
  };

  const pickFallbackArray = (rootVal: any, key: string): any[] => {
    if (Array.isArray(rootVal) && rootVal.length > 0) return rootVal;
    for (let m = 11; m >= 0; m--) {
      const mArr = monthlyData[m.toString()]?.[key];
      if (Array.isArray(mArr) && mArr.length > 0) return mArr;
    }
    return Array.isArray(rootVal) ? rootVal : [];
  };

  const rootDailyAttendance: Record<string, any[]> = pickFallbackObject(docData.dailyAttendance, 'dailyAttendance');
  const rootDailyExternalAudit: Record<string, any[]> = pickFallbackObject(docData.dailyExternalAudit, 'dailyExternalAudit');
  
  // Consolidate dailyCPA across root and all 12 months
  const combinedDailyCPA: Record<string, any[]> = {
    ...(docData.dailyCPA && typeof docData.dailyCPA === 'object' ? docData.dailyCPA : {})
  };
  for (let m = 0; m < 12; m++) {
    const mCpa = monthlyData[m.toString()]?.dailyCPA;
    if (mCpa && typeof mCpa === 'object') {
      Object.assign(combinedDailyCPA, mCpa);
    }
  }

  // Consolidate dailyGSI across root and all 12 months
  const combinedDailyGSI: Record<string, any[]> = {
    ...(docData.dailyGSI && typeof docData.dailyGSI === 'object' ? docData.dailyGSI : {})
  };
  for (let m = 0; m < 12; m++) {
    const mGsi = monthlyData[m.toString()]?.dailyGSI;
    if (mGsi && typeof mGsi === 'object') {
      Object.entries(mGsi).forEach(([dKey, rows]) => {
        if (!combinedDailyGSI[dKey] || (Array.isArray(rows) && rows.length > 0)) {
          combinedDailyGSI[dKey] = rows as any[];
        }
      });
    }
  }

  // Consolidate dailyQA across root and all 12 months
  const combinedDailyQA: Record<string, any> = {
    ...(docData.dailyQA && typeof docData.dailyQA === 'object' ? docData.dailyQA : {})
  };
  for (let m = 0; m < 12; m++) {
    const mQa = monthlyData[m.toString()]?.dailyQA;
    if (mQa && typeof mQa === 'object') {
      Object.assign(combinedDailyQA, mQa);
    }
  }

  // Consolidate dailyGoogleReview across root and all 12 months
  const combinedDailyGoogleReview: Record<string, any> = {
    ...(docData.dailyGoogleReview && typeof docData.dailyGoogleReview === 'object' ? docData.dailyGoogleReview : {})
  };
  for (let m = 0; m < 12; m++) {
    const mGr = monthlyData[m.toString()]?.dailyGoogleReview;
    if (mGr && typeof mGr === 'object') {
      Object.assign(combinedDailyGoogleReview, mGr);
    }
  }

  const rootGuestComplaints: any[] = pickFallbackArray(docData.guestComplaints, 'guestComplaints');
  const rootAffiliateHistory: any[] = pickFallbackArray(docData.affiliateHistory, 'affiliateHistory');

  const rootLogisticItems: any[] = pickFallbackArray(docData.logisticItems, 'logisticItems');
  const rootDailyLogisticRecords: Record<string, any> = pickFallbackObject(docData.dailyLogisticRecords, 'dailyLogisticRecords');
  const rootPeminjamanRecords: any[] = pickFallbackArray(docData.peminjamanRecords, 'peminjamanRecords');
  const rootLogisticBeginningStocks: Record<string, any> = pickFallbackObject(docData.logisticBeginningStocks, 'logisticBeginningStocks');
  const rootLogisticPeriodPrices: Record<string, any> = pickFallbackObject(docData.logisticPeriodPrices, 'logisticPeriodPrices');

  const filledMonthlyData: any = {};
  for (let m = 0; m < 12; m++) {
    const mKey = m.toString();
    const mData = monthlyData[mKey] || {};

    filledMonthlyData[mKey] = {
      ...mData,
      staffList: rootStaffList,
      leaveRecords: rootLeaveRecords,
      manpowerData: rootManpowerData,
      dailyOvertime: {
        ...rootDailyOvertime,
        ...(mData.dailyOvertime || {})
      },
      dailyAttendance: rootDailyAttendance,
      dailyExternalAudit: rootDailyExternalAudit,
      dailyCPA: {
        ...combinedDailyCPA,
        ...(mData.dailyCPA || {})
      },
      dailyGSI: {
        ...combinedDailyGSI,
        ...(mData.dailyGSI || {})
      },
      dailyQA: {
        ...combinedDailyQA,
        ...(mData.dailyQA || {})
      },
      dailyGoogleReview: {
        ...combinedDailyGoogleReview,
        ...(mData.dailyGoogleReview || {})
      },
      guestComplaints: rootGuestComplaints,
      affiliateHistory: rootAffiliateHistory,
      logisticItems: rootLogisticItems,
      dailyLogisticRecords: rootDailyLogisticRecords,
      peminjamanRecords: rootPeminjamanRecords,
      logisticBeginningStocks: rootLogisticBeginningStocks,
      logisticPeriodPrices: rootLogisticPeriodPrices
    };
  }

  // Attach authoritative references
  filledMonthlyData.monthlyData = monthlyData;
  filledMonthlyData.staffList = rootStaffList;
  filledMonthlyData.leaveRecords = rootLeaveRecords;
  filledMonthlyData.manpowerData = rootManpowerData;
  filledMonthlyData.dailyOvertime = rootDailyOvertime;
  filledMonthlyData.dailyAttendance = rootDailyAttendance;
  filledMonthlyData.dailyExternalAudit = rootDailyExternalAudit;
  filledMonthlyData.dailyCPA = combinedDailyCPA;
  filledMonthlyData.dailyGSI = combinedDailyGSI;
  filledMonthlyData.dailyQA = combinedDailyQA;
  filledMonthlyData.dailyGoogleReview = combinedDailyGoogleReview;
  filledMonthlyData.guestComplaints = rootGuestComplaints;
  filledMonthlyData.affiliateHistory = rootAffiliateHistory;
  filledMonthlyData.logisticItems = rootLogisticItems;
  filledMonthlyData.dailyLogisticRecords = rootDailyLogisticRecords;
  filledMonthlyData.peminjamanRecords = rootPeminjamanRecords;
  filledMonthlyData.logisticBeginningStocks = rootLogisticBeginningStocks;
  filledMonthlyData.logisticPeriodPrices = rootLogisticPeriodPrices;

  if (docData.sales) filledMonthlyData.sales = docData.sales;
  if (docData.expenses) filledMonthlyData.expenses = docData.expenses;
  if (docData.monthlyCogsData) filledMonthlyData.monthlyCogsData = docData.monthlyCogsData;
  if (docData.dailyTargets) filledMonthlyData.dailyTargets = docData.dailyTargets;
  if (docData.dailyQA) filledMonthlyData.dailyQA = docData.dailyQA;
  if (docData.dailyMainKitchenLedger) filledMonthlyData.dailyMainKitchenLedger = docData.dailyMainKitchenLedger;
  if (docData.dailyMainStoreLedger) filledMonthlyData.dailyMainStoreLedger = docData.dailyMainStoreLedger;
  if (docData.dailyChemicalLedger) filledMonthlyData.dailyChemicalLedger = docData.dailyChemicalLedger;
  if (docData.dailyCashLedger) filledMonthlyData.dailyCashLedger = docData.dailyCashLedger;
  if (docData.dailyCommodityLedger) filledMonthlyData.dailyCommodityLedger = docData.dailyCommodityLedger;
  if (docData.dailyGuestSuppliesLedger) filledMonthlyData.dailyGuestSuppliesLedger = docData.dailyGuestSuppliesLedger;
  if (docData.dailyCityLedger) filledMonthlyData.dailyCityLedger = docData.dailyCityLedger;
  if (docData.dailyTgifLedger) filledMonthlyData.dailyTgifLedger = docData.dailyTgifLedger;
  if (docData.dailySukandaLedger) filledMonthlyData.dailySukandaLedger = docData.dailySukandaLedger;
  if (docData.dailyEverestLedger) filledMonthlyData.dailyEverestLedger = docData.dailyEverestLedger;
  if (docData.dailyPanfilaLedger) filledMonthlyData.dailyPanfilaLedger = docData.dailyPanfilaLedger;
  if (docData.dailyIkigaiLedger) filledMonthlyData.dailyIkigaiLedger = docData.dailyIkigaiLedger;
  if (docData.dailyKebunkuLedger) filledMonthlyData.dailyKebunkuLedger = docData.dailyKebunkuLedger;
  if (docData.dailySaungKubilLedger) filledMonthlyData.dailySaungKubilLedger = docData.dailySaungKubilLedger;
  if (docData.dailyGasLedger) filledMonthlyData.dailyGasLedger = docData.dailyGasLedger;
  if (docData.dailyThirdPartyLedger) filledMonthlyData.dailyThirdPartyLedger = docData.dailyThirdPartyLedger;
  if (docData.energyCost) filledMonthlyData.energyCost = docData.energyCost;
  if (docData.weeklyOvertime) filledMonthlyData.weeklyOvertime = docData.weeklyOvertime;
  if (docData.dailyBreakTime) filledMonthlyData.dailyBreakTime = docData.dailyBreakTime;
  if (docData.googleReview) filledMonthlyData.googleReview = docData.googleReview;
  if (docData.dailyGoogleReview) filledMonthlyData.dailyGoogleReview = docData.dailyGoogleReview;
  if (docData.promoSettings) filledMonthlyData.promoSettings = docData.promoSettings;
  if (docData.bankingPromos) filledMonthlyData.bankingPromos = docData.bankingPromos;
  if (docData.dailyStrategy) filledMonthlyData.dailyStrategy = docData.dailyStrategy;

  return filledMonthlyData;
}

export async function saveGlobalData(email: string, data: Partial<any>, oldData?: Partial<any>, outletId?: string): Promise<boolean> {
  if (outletId) {
    return saveOutletData(email, outletId, {}, undefined, data);
  }
  return true;
}

let lastBackupTimeByOutlet: Record<string, number> = {};

// Throttling and batching Firestore writes per outlet to protect Firestore daily quota limits
export interface SaveOutletOptions {
  explicitNotifMessage?: string;
  skipNotification?: boolean;
  changedFeatureKeys?: string[];
}

const lastFirestoreWriteByOutlet: Record<string, number> = {};
const pendingFirestoreTimerByOutlet: Record<string, any> = {};
const pendingFirestorePayloadByOutlet: Record<string, {
  email: string;
  data: Record<string, any>;
  oldData?: Record<string, any>;
  hasOldDataSnapshot: boolean;
  extraGlobal?: Record<string, any>;
  options?: SaveOutletOptions;
}> = {};
const pendingFirestoreWaitersByOutlet: Record<string, Array<(ok: boolean) => void>> = {};
const FIRESTORE_MIN_WRITE_INTERVAL_MS = 2000;

const ALLOWED_DASHBOARD_GLOBALS = [
  'staffList', 'leaveRecords', 'dailyOvertime', 'weeklyOvertime', 'dailyAttendance',
  'dailyExternalAudit', 'dailyCPA', 'dailyGSI', 'guestComplaints',
  'affiliateHistory', 'manpowerData', 'logisticItems', 'dailyLogisticRecords',
  'peminjamanRecords', 'logisticBeginningStocks', 'logisticPeriodPrices', 'monthlyCogsData',
  'customSuppliers', 'promoSettings', 'bankingPromos', 'dailyStrategy',
  'dailyVoidBills', 'dailyComplimentaryLedger', 'dailyGuestSatisfaction',
  'dailyGuestSuppliesLedger', 'dailyCityLedger', 'dailyGasLedger', 'dailyChemicalLedger',
  'dailyCommodityLedger', 'dailyMainStoreLedger', 'dailyMainKitchenLedger', 'dailyCashLedger',
  'dailySukandaLedger', 'dailyTgifLedger', 'dailySaungKubilLedger',
  'dailyEverestLedger', 'dailyIkigaiLedger', 'dailyPanfilaLedger',
  'dailyKebunkuLedger', 'dailyThirdPartyLedger', 'dailyBreakTime',
  'dailyTargets', 'dailySales', 'dailyRecording', 'sales',
  'googleReview', 'dailyGoogleReview', 'dailyQA', 'energyCost'
] as const;

const HEAVY_ROOT_ONLY_MIRRORS = new Set([
  'staffList',
  'leaveRecords',
  'logisticItems',
  'peminjamanRecords',
  'guestComplaints',
  'affiliateHistory',
  'customSuppliers'
]);

const DASHBOARD_LIST_GLOBALS = new Set([
  'staffList',
  'leaveRecords',
  'guestComplaints',
  'affiliateHistory',
  'bankingPromos',
  'logisticItems',
  'peminjamanRecords'
]);

const FEATURE_NOTIFICATION_LABELS: Record<string, string> = {
  sales: 'Sales & Revenue',
  dailyRecording: 'Sales & Revenue',
  dailySales: 'Sales & Revenue',
  dailyTargets: 'Target Harian',
  expenses: 'Petty Cash / Expenses',
  dailyNonCommodityLedger: 'Petty Cash / Expenses',
  dailyMaintenanceLedger: 'Maintenance',
  dailyAssetLedger: 'Asset',
  dailyCasualLedger: 'Casual',
  dailyAtkLedger: 'ATK',
  dailyOtherLedger: 'Other Expenses',
  weeklyOvertime: 'Weekly Overtime',
  weeklyOvertimeBudgetMonthly: 'Budget Weekly Overtime',
  budgetAvgOvertimeHours: 'Budget Weekly Overtime',
  dailyOvertime: 'Daily Overtime',
  dailyAttendance: 'Attendance',
  manpowerData: 'Man Power',
  staffList: 'Data Staff',
  leaveRecords: 'Data Cuti',
  dailyGSI: 'GSI',
  dailyGuestSatisfaction: 'GSI',
  dailyCustomerSat: 'Customer Satisfaction',
  dailyQA: 'QA Audit',
  qa: 'QA Audit',
  dailyGoogleReview: 'Google Review',
  googleReview: 'Google Review',
  guestComplaints: 'Guest Complaint',
  dailyCPA: 'CPA',
  dailyExternalAudit: 'External Audit',
  logisticItems: 'Rekapan Logistik',
  dailyLogisticRecords: 'Rekapan Logistik',
  peminjamanRecords: 'Rekapan Logistik',
  logisticBeginningStocks: 'Rekapan Logistik',
  logisticPeriodPrices: 'Rekapan Logistik',
  monthlyCogsData: 'COGS',
  dailyVoidBills: 'Void Bill',
  voidBills: 'Void Bill',
  dailyComplimentaryLedger: 'Complimentary',
  energyCost: 'Energy Cost',
  dailyCityLedger: 'City Ledger',
  dailyChemicalLedger: 'Chemical',
  dailyMainStoreLedger: 'Main Store & Kitchen',
  dailyMainKitchenLedger: 'Main Store & Kitchen',
  dailyCommodityLedger: 'Supplier / Receiving',
  dailyCashLedger: 'Supplier / Receiving',
  dailySukandaLedger: 'Supplier / Receiving',
  dailyTgifLedger: 'Supplier / Receiving',
  dailySaungKubilLedger: 'Supplier / Receiving',
  dailyEverestLedger: 'Supplier / Receiving',
  dailyIkigaiLedger: 'Supplier / Receiving',
  dailyPanfilaLedger: 'Supplier / Receiving',
  dailyKebunkuLedger: 'Supplier / Receiving',
  customSuppliers: 'Supplier / Receiving',
  dailyThirdPartyLedger: '3rd Party & Gas',
  dailyGasLedger: '3rd Party & Gas',
  dailyStrategy: 'Strategi Menu',
  promoSettings: 'Promo Settings',
  bankingPromos: 'Promo Settings',
  dailyBreakTime: 'Break Time',
  dailyGuestSuppliesLedger: 'Guest Supplies',
  affiliateHistory: 'Affiliate History'
};

function isNonEmptyFeatureValue(val: any): boolean {
  if (val === undefined || val === null) return false;
  if (Array.isArray(val)) return val.length > 0;
  if (typeof val === 'object') return Object.keys(val).length > 0;
  if (typeof val === 'number') return val !== 0;
  if (typeof val === 'string') return val.trim().length > 0;
  return Boolean(val);
}

function isEffectivelyEmptyOrDefaultFeature(fKey: string, fVal: any): boolean {
  if (!isNonEmptyFeatureValue(fVal)) return true;
  if (typeof fVal !== 'object' || Array.isArray(fVal)) return false;

  if (fKey === 'sales') {
    const rev = Number(fVal.revenue) || 0;
    const cov = Number(fVal.covers) || 0;
    const todayRev = Number(fVal.todayRevenue) || 0;
    const todayCov = Number(fVal.todayCovers) || 0;
    const hasDailyRec = fVal.dailyRecording && typeof fVal.dailyRecording === 'object' && Object.keys(fVal.dailyRecording).length > 0;
    return rev === 0 && cov === 0 && todayRev === 0 && todayCov === 0 && !hasDailyRec;
  }
  if (fKey === 'googleReview') {
    const rating = Number(fVal.rating) || 0;
    const totalReviews = Number(fVal.totalReviews) || 0;
    const targetReviews = Number(fVal.targetReviews) || 0;
    return rating === 0 && totalReviews === 0 && targetReviews === 0;
  }
  if (fKey === 'qa') {
    return Object.values(fVal).every((v: any) => (
      v === null || v === undefined || v === 0 || v === '' || (Array.isArray(v) && v.length === 0)
    ));
  }
  if (fKey === 'voidBills') {
    return (Number(fVal.count) || 0) === 0 && (Number(fVal.totalAmount) || 0) === 0;
  }
  return false;
}

function sanitizeGlobalField(gKey: string, rawVal: any): any | undefined {
  if (rawVal === undefined || rawVal === null) return undefined;
  const cleaned = cleanData(rawVal);
  if (cleaned === undefined || cleaned === null) return undefined;
  if (DASHBOARD_LIST_GLOBALS.has(gKey)) {
    return Array.isArray(cleaned) ? cleaned : undefined;
  }
  if (gKey === 'customSuppliers') {
    return Array.isArray(cleaned) ? cleaned : undefined;
  }
  return (typeof cleaned === 'object' && !Array.isArray(cleaned)) ? cleaned : undefined;
}

async function executeFirestoreWrite(
  email: string,
  outletId: string,
  dataToSave: Record<string, any>,
  extraGlobalToSave?: Record<string, any>,
  oldDataToCompare?: Record<string, any>,
  hasOldDataSnapshot: boolean = false,
  options?: SaveOutletOptions
): Promise<boolean> {
  if (!checkQuota()) return false;

  if (!auth.currentUser) {
    try {
      const { signInAnonymously } = await import('firebase/auth');
      await signInAnonymously(auth);
    } catch {
      // Continue even without anonymous auth since rules permit valid dashboard payload
    }
  }

  try {
    const outletRef = doc(db, COLLECTION_NAME, outletId);
    const safeEmail = (email || 'outlet-sync').trim().toLowerCase().slice(0, 128) || 'outlet-sync';
    const completeMonthsToMerge: Record<string, any> = {};
    const promotedRootGlobals: Record<string, any> = {
      ...(extraGlobalToSave && typeof extraGlobalToSave === 'object' ? extraGlobalToSave : {})
    };
    const flatUpdates: Record<string, any> = {
      updatedAt: serverTimestamp(),
      lastUpdatedBy: safeEmail,
      isDeleted: false
    };

    let hasData = false;
    const actualChangedKeys = new Set<string>();
    const explicitKeyFilter = options?.changedFeatureKeys && options.changedFeatureKeys.length > 0
      ? new Set(options.changedFeatureKeys)
      : null;

    Object.entries(dataToSave).forEach(([monthIdx, monthData]) => {
      const mNum = parseInt(monthIdx, 10);
      if (isNaN(mNum) || mNum < 0 || mNum > 11 || !monthData || typeof monthData !== 'object') return;
      const cleanedMonthRaw = cleanData(monthData) || {};
      const { monthlyData: _ignored, ...cleanMonthAll } = cleanedMonthRaw;

      // Strip giant root-only arrays from per-month payload to prevent 1MB doc blowup
      // and promote non-empty values to root so unpackOutletDocument always preserves them.
      const compactMonth: Record<string, any> = {};
      Object.entries(cleanMonthAll).forEach(([fKey, fVal]) => {
        if (fVal === undefined) return;
        if (HEAVY_ROOT_ONLY_MIRRORS.has(fKey)) {
          if (promotedRootGlobals[fKey] === undefined && isNonEmptyFeatureValue(fVal)) {
            promotedRootGlobals[fKey] = fVal;
          }
          return;
        }
        compactMonth[fKey] = fVal;
      });
      completeMonthsToMerge[monthIdx] = compactMonth;

      const oldMonth = oldDataToCompare?.[monthIdx];
      if (oldMonth && typeof oldMonth === 'object') {
        Object.entries(compactMonth).forEach(([fKey, fVal]) => {
          if (fVal === undefined) return;
          if (!/^[a-zA-Z0-9_-]+$/.test(fKey)) return;
          const oldFVal = oldMonth[fKey];
          if (JSON.stringify(fVal) === JSON.stringify(oldFVal)) return;

          if (
            fVal && typeof fVal === 'object' && !Array.isArray(fVal) &&
            oldFVal && typeof oldFVal === 'object' && !Array.isArray(oldFVal)
          ) {
            const oldKeys = Object.keys(oldFVal);
            const newKeys = Object.keys(fVal);
            const hasDeletedKeys = oldKeys.some(k => fVal[k] === undefined);
            const allSubKeysSafe = newKeys.every(k => /^[a-zA-Z0-9_-]+$/.test(k));
            if (!hasDeletedKeys && allSubKeysSafe && newKeys.length > 0) {
              let subChanged = false;
              newKeys.forEach(subKey => {
                if (JSON.stringify(fVal[subKey]) !== JSON.stringify(oldFVal[subKey])) {
                  flatUpdates[`monthlyData.${monthIdx}.${fKey}.${subKey}`] = fVal[subKey];
                  subChanged = true;
                }
              });
              if (subChanged) {
                hasData = true;
                actualChangedKeys.add(fKey);
                return;
              }
            }
          }

          flatUpdates[`monthlyData.${monthIdx}.${fKey}`] = fVal;
          hasData = true;
          actualChangedKeys.add(fKey);
        });
      } else {
        Object.entries(compactMonth).forEach(([fKey, fVal]) => {
          if (fVal === undefined) return;
          if (!/^[a-zA-Z0-9_-]+$/.test(fKey)) return;
          if (hasOldDataSnapshot && !isNonEmptyFeatureValue(fVal)) return;
          flatUpdates[`monthlyData.${monthIdx}.${fKey}`] = fVal;
          hasData = true;
          if (!isEffectivelyEmptyOrDefaultFeature(fKey, fVal)) {
            actualChangedKeys.add(fKey);
          }
        });
      }
    });

    if (Object.keys(promotedRootGlobals).length > 0) {
      ALLOWED_DASHBOARD_GLOBALS.forEach(gKey => {
        const sanitized = sanitizeGlobalField(gKey, promotedRootGlobals[gKey]);
        if (sanitized === undefined) return;
        const isExplicitlyEdited = explicitKeyFilter ? explicitKeyFilter.has(gKey) : false;
        if (!isNonEmptyFeatureValue(sanitized) && !isExplicitlyEdited) return;
        flatUpdates[gKey] = sanitized;
        hasData = true;
        if (isExplicitlyEdited || (!explicitKeyFilter && !isEffectivelyEmptyOrDefaultFeature(gKey, sanitized))) {
          actualChangedKeys.add(gKey);
        }
      });
    }

    if (!hasData) return true;

    const buildSafeMergePayload = (stripHeavyFromMonths: boolean): Record<string, any> => {
      const safeMonthly: Record<string, any> = {};
      Object.entries(completeMonthsToMerge).forEach(([mKey, mObj]) => {
        if (!mObj || typeof mObj !== 'object') return;
        if (!stripHeavyFromMonths) {
          safeMonthly[mKey] = mObj;
          return;
        }
        const trimmed: Record<string, any> = {};
        Object.entries(mObj).forEach(([k, v]) => {
          if (
            HEAVY_ROOT_ONLY_MIRRORS.has(k) ||
            k === 'dailyLogisticRecords' ||
            k === 'logisticBeginningStocks' ||
            k === 'logisticPeriodPrices' ||
            k === 'manpowerData'
          ) {
            return;
          }
          trimmed[k] = v;
        });
        safeMonthly[mKey] = trimmed;
      });

      const initialPayload: Record<string, any> = {
        updatedAt: serverTimestamp(),
        lastUpdatedBy: safeEmail,
        isDeleted: false,
        monthlyData: safeMonthly
      };
      ALLOWED_DASHBOARD_GLOBALS.forEach(gKey => {
        const sanitized = sanitizeGlobalField(gKey, promotedRootGlobals[gKey]);
        if (sanitized !== undefined) {
          initialPayload[gKey] = sanitized;
        }
      });
      return cleanData(initialPayload) || initialPayload;
    };

    try {
      await updateDoc(outletRef, cleanData(flatUpdates));
    } catch (updateErr: any) {
      const errCode = updateErr?.code || '';
      const errMsg = String(updateErr?.message || '');
      const isNotFound = errCode === 'not-found' || errMsg.includes('No document to update');
      if (isNotFound) {
        await setDoc(outletRef, buildSafeMergePayload(false), { merge: true });
      } else if (
        errCode === 'invalid-argument' ||
        errMsg.includes('maximum') ||
        errMsg.includes('invalid') ||
        errMsg.includes('Unsupported field value')
      ) {
        // Fallback to compacted merge payload if dot-path or size limit rejected updateDoc
        await setDoc(outletRef, buildSafeMergePayload(true), { merge: true });
      } else {
        throw updateErr;
      }
    }

    lastFirestoreWriteByOutlet[outletId] = Date.now();
    try {
      if (!options?.skipNotification) {
        const explicitMsg = (options?.explicitNotifMessage || '').trim();
        let notifMessage = '';
        if (explicitMsg) {
          notifMessage = explicitMsg;
        } else {
          const candidateKeys = Array.from(actualChangedKeys).filter(k =>
            explicitKeyFilter ? explicitKeyFilter.has(k) : true
          );
          const meaningfulKeys = candidateKeys.filter(k => k !== 'dailyTargets');
          const labels = Array.from(
            new Set(
              meaningfulKeys
                .map(k => FEATURE_NOTIFICATION_LABELS[k])
                .filter(Boolean)
            )
          ).slice(0, 3);
          if (labels.length > 0) {
            notifMessage = `Menyimpan data ${labels.join(', ')}`;
          }
        }

        if (notifMessage) {
          const safeOutlet = (outletId || 'OUTLET').trim().slice(0, 128) || 'OUTLET';
          const boundedMsg = notifMessage.slice(0, 2048);
          if (!shouldSkipDuplicateNotification(safeOutlet, boundedMsg)) {
            await addDoc(collection(db, NOTIFICATIONS_COLLECTION), {
              user: safeEmail,
              outlet: safeOutlet,
              message: boundedMsg,
              timestamp: serverTimestamp()
            });
            await pruneOldNotifications(50);
          }
        }
      }
    } catch {
      // Do not fail data save if notification write/prune fails
    }
    console.log(`[CloudSync] Outlet data (${outletId}) successfully synced to Firestore.`);
    return true;
  } catch (error) {
    console.error(`[CloudSync] Failed writing outlet (${outletId}):`, error);
    const errorMessage = error instanceof Error ? error.message : String(error);
    if (errorMessage.includes('resource-exhausted') || errorMessage.includes('Quota exceeded')) {
      quotaExceeded = true;
      lastQuotaErrorTime = Date.now();
    }
    return false;
  }
}

async function flushOutletPayloadById(outletId: string, serverSyncSuccess: boolean = false): Promise<boolean> {
  if (pendingFirestoreTimerByOutlet[outletId]) {
    clearTimeout(pendingFirestoreTimerByOutlet[outletId]);
    delete pendingFirestoreTimerByOutlet[outletId];
  }
  const payloadToExecute = pendingFirestorePayloadByOutlet[outletId];
  delete pendingFirestorePayloadByOutlet[outletId];
  const waiters = pendingFirestoreWaitersByOutlet[outletId] || [];
  delete pendingFirestoreWaitersByOutlet[outletId];

  let ok = true;
  if (payloadToExecute) {
    ok = await executeFirestoreWrite(
      payloadToExecute.email,
      outletId,
      payloadToExecute.data,
      payloadToExecute.extraGlobal,
      payloadToExecute.oldData,
      payloadToExecute.hasOldDataSnapshot,
      payloadToExecute.options
    );
  }

  const resultOk = ok || (isQuotaExceeded() && serverSyncSuccess);
  waiters.forEach(resolve => resolve(resultOk));
  return resultOk;
}

export async function flushPendingOutletSaves(targetOutletId?: string): Promise<boolean> {
  const outletIds = targetOutletId
    ? (pendingFirestorePayloadByOutlet[targetOutletId] || pendingFirestoreTimerByOutlet[targetOutletId] ? [targetOutletId] : [])
    : Array.from(new Set([...Object.keys(pendingFirestorePayloadByOutlet), ...Object.keys(pendingFirestoreTimerByOutlet)]));
  if (outletIds.length === 0) return true;
  const results = await Promise.all(outletIds.map(id => flushOutletPayloadById(id, false).catch(() => false)));
  return results.every(Boolean);
}

export async function saveOutletData(
  email: string, 
  outletId: string, 
  data: Record<string, any>, 
  oldData?: Record<string, any>,
  extraGlobal?: Record<string, any>,
  isPriority: boolean = false,
  options?: SaveOutletOptions
): Promise<boolean> {
  // 1. Save to Cloud Server API (fast cache for same-instance reads)
  let serverSyncSuccess = false;
  try {
    const res = await fetch(`/api/sync/outlet/${encodeURIComponent(outletId)}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ data, email, extraGlobal })
    });
    if (res.ok) {
      serverSyncSuccess = true;
    }
  } catch (err) {
    console.warn('[ServerSync] Server endpoint notice:', err);
  }

  // 2. Accumulate pending Firestore payload cleanly without losing month fields or earliest baseline
  if (!pendingFirestorePayloadByOutlet[outletId]) {
    pendingFirestorePayloadByOutlet[outletId] = {
      email,
      data: {},
      oldData: oldData ? { ...oldData } : undefined,
      hasOldDataSnapshot: oldData !== undefined,
      extraGlobal: {},
      options: options ? {
        ...options,
        changedFeatureKeys: options.changedFeatureKeys ? [...options.changedFeatureKeys] : undefined
      } : undefined
    };
  } else if (options || pendingFirestorePayloadByOutlet[outletId].options) {
    const prevOpts = pendingFirestorePayloadByOutlet[outletId].options;
    const prevSkip = prevOpts ? Boolean(prevOpts.skipNotification) : false;
    const nextSkip = options ? Boolean(options.skipNotification) : false;
    pendingFirestorePayloadByOutlet[outletId].options = {
      skipNotification: prevSkip && nextSkip,
      explicitNotifMessage: options?.explicitNotifMessage || prevOpts?.explicitNotifMessage,
      changedFeatureKeys: Array.from(new Set([
        ...(prevOpts?.changedFeatureKeys || []),
        ...(options?.changedFeatureKeys || [])
      ]))
    };
  }
  const entry = pendingFirestorePayloadByOutlet[outletId];
  entry.email = email;
  if (data && typeof data === 'object') {
    Object.entries(data).forEach(([mKey, mVal]) => {
      if (mVal && typeof mVal === 'object' && entry.data[mKey] && typeof entry.data[mKey] === 'object') {
        entry.data[mKey] = { ...entry.data[mKey], ...mVal };
      } else {
        entry.data[mKey] = mVal;
      }
    });
  }
  if (oldData !== undefined) {
    entry.hasOldDataSnapshot = true;
    if (!entry.oldData) entry.oldData = {};
    Object.entries(oldData).forEach(([mKey, oldVal]) => {
      // Preserve earliest unsynced baseline for this month
      if (entry.oldData![mKey] === undefined) {
        entry.oldData![mKey] = oldVal;
      }
    });
  }
  if (extraGlobal) {
    entry.extraGlobal = {
      ...entry.extraGlobal,
      ...extraGlobal
    };
  }

  const now = Date.now();
  const lastWrite = lastFirestoreWriteByOutlet[outletId] || 0;
  const timeSinceLast = now - lastWrite;

  if (isPriority || timeSinceLast >= FIRESTORE_MIN_WRITE_INTERVAL_MS) {
    return flushOutletPayloadById(outletId, serverSyncSuccess);
  }

  // Coalesce throttled writes and resolve once the Firestore write actually finishes
  return new Promise<boolean>((resolve) => {
    if (!pendingFirestoreWaitersByOutlet[outletId]) {
      pendingFirestoreWaitersByOutlet[outletId] = [];
    }
    pendingFirestoreWaitersByOutlet[outletId].push(resolve);

    if (!pendingFirestoreTimerByOutlet[outletId]) {
      const delay = Math.max(50, FIRESTORE_MIN_WRITE_INTERVAL_MS - timeSinceLast);
      pendingFirestoreTimerByOutlet[outletId] = setTimeout(() => {
        delete pendingFirestoreTimerByOutlet[outletId];
        flushOutletPayloadById(outletId, serverSyncSuccess).catch(() => false);
      }, delay);
    }
  });
}

export async function saveUserData(email: string, data: any, outletId?: string): Promise<boolean> {
  try {
    const globalSuccess = await saveGlobalData(email, data);
    let outletSuccess = true;
    if (outletId) {
      const { staffList, leaveRecords, dailyOvertime, dailyMeetings, ...outletData } = data;
      outletSuccess = await saveOutletData(email, outletId, outletData);
    }
    return globalSuccess && outletSuccess;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, outletId ? `${COLLECTION_NAME}/${outletId}` : COLLECTION_NAME);
    return false;
  }
}

async function fetchSingleOutletCombined(outletId: string): Promise<{ data: any; timestampMs: number } | null> {
  const fetchServer = async () => {
    try {
      const sRes = await fetch(`/api/sync/outlet/${encodeURIComponent(outletId)}`);
      if (sRes.ok) {
        const sJson = await sRes.json();
        if (sJson?.outlet) {
          return sJson.outlet;
        }
      }
    } catch (e) {
      console.warn('[ServerSync] Server fetch notice:', e);
    }
    return null;
  };

  const fetchFirestore = async () => {
    if (!checkQuota()) return null;
    try {
      const outletRef = doc(db, COLLECTION_NAME, outletId);
      let outletSnap;
      try {
        outletSnap = await getDocFromServer(outletRef);
      } catch {
        outletSnap = await getDoc(outletRef);
      }
      if (outletSnap && outletSnap.exists()) {
        return outletSnap.data();
      }
    } catch (e) {
      if (!isOfflineError(e)) {
        handleFirestoreError(e, OperationType.GET, `${COLLECTION_NAME}/${outletId}`);
      }
    }
    return null;
  };

  const [serverRaw, cloudRaw] = await Promise.all([fetchServer(), fetchFirestore()]);
  if (!serverRaw && !cloudRaw) return null;

  const serverMs = toTimestampMs(serverRaw?.updatedAt);
  const cloudMs = toTimestampMs(cloudRaw?.updatedAt);

  const serverUnpacked = serverRaw ? unpackOutletDocument(serverRaw) : null;
  const cloudUnpacked = cloudRaw ? unpackOutletDocument(cloudRaw) : null;

  if (cloudUnpacked && serverUnpacked) {
    if (cloudMs >= serverMs) {
      return { data: mergeDeep(serverUnpacked, cloudUnpacked), timestampMs: cloudMs };
    }
    return { data: mergeDeep(cloudUnpacked, serverUnpacked), timestampMs: serverMs };
  }
  if (cloudUnpacked) {
    return { data: cloudUnpacked, timestampMs: cloudMs };
  }
  return { data: serverUnpacked, timestampMs: serverMs };
}

export async function fetchUserData(email: string, outletId?: string): Promise<any | null> {
  const cacheKey = `BARN_OFFLINE_CACHE_${email.toLowerCase()}_${outletId || 'ALL'}`;
  let combinedData: any = {};

  if (outletId) {
    const combined = await fetchSingleOutletCombined(outletId);
    if (combined?.data) {
      combinedData = combined.data;
    }
  }

  if (Object.keys(combinedData).length === 0) {
    const cached = safeStorage.getItem(cacheKey);
    if (cached) {
      try {
        return JSON.parse(cached);
      } catch (e) {}
    }
    return {};
  }

  try {
    safeStorage.setItem(cacheKey, JSON.stringify(combinedData));
  } catch (cacheErr) {}

  return combinedData;
}

export async function fetchAllOutletsData(): Promise<Record<string, any> | null> {
  const cacheKey = "BARN_OFFLINE_CACHE_ALL_OUTLETS";
  const results: Record<string, any> = {};
  const timestampById: Record<string, number> = {};

  const fetchServerAll = async () => {
    try {
      const sRes = await fetch('/api/sync/all-outlets');
      if (sRes.ok) {
        const sJson = await sRes.json();
        if (sJson?.outlets && typeof sJson.outlets === 'object') {
          return sJson.outlets as Record<string, any>;
        }
      }
    } catch (err) {
      console.warn('[ServerSync] Fetch all outlets notice:', err);
    }
    return null;
  };

  const fetchFirestoreAll = async () => {
    if (!checkQuota()) return null;
    try {
      const colRef = collection(db, COLLECTION_NAME);
      let snap;
      try {
        snap = await Promise.race([
          getDocsFromServer(colRef),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('getDocsFromServer timeout')), 12000))
        ]);
      } catch {
        snap = await getDocs(colRef);
      }
      const docsMap: Record<string, any> = {};
      snap.forEach(docSnap => {
        docsMap[docSnap.id] = docSnap.data();
      });
      return docsMap;
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, COLLECTION_NAME);
      return null;
    }
  };

  const [serverOutlets, firestoreOutlets] = await Promise.all([fetchServerAll(), fetchFirestoreAll()]);

  // Helper to resolve canonical key across configured active outlets, OUTLETS, and aliases (e.g. SH ALSUT -> SH ALAM SUTERA)
  const knownOutletNames = Array.from(new Set([...getActiveOutletNames(), ...OUTLETS]));
  const resolveCanonicalId = (rawId: string): string => {
    const trimmed = rawId.trim();
    const normRaw = normalizeOutletKey(trimmed);
    const matchedKnown = knownOutletNames.find(o => {
      const upO = o.toUpperCase();
      const upRaw = trimmed.toUpperCase();
      return upO === upRaw || upO === `SH ${upRaw}` || (normRaw && normalizeOutletKey(o) === normRaw);
    });
    return matchedKnown || trimmed;
  };

  if (serverOutlets) {
    Object.entries(serverOutlets).forEach(([rawId, data]: [string, any]) => {
      if (!data) return;
      const id = resolveCanonicalId(rawId);
      const ms = toTimestampMs(data.updatedAt);
      const filled = unpackOutletDocument(data);
      const existing = results[id];
      const existingMs = timestampById[id] || 0;
      if (!existing || ms >= existingMs) {
        results[id] = {
          ...(existing ? mergeDeep(existing, filled) : filled),
          isDeleted: Boolean(data.isDeleted),
          _googleReview: data.googleReview || existing?._googleReview || null,
          _lastUpdated: toIsoStringSafe(data.updatedAt) || existing?._lastUpdated || null
        };
        timestampById[id] = ms;
      }
    });
  }

  if (firestoreOutlets) {
    Object.entries(firestoreOutlets).forEach(([rawId, data]: [string, any]) => {
      if (!data) return;
      const id = resolveCanonicalId(rawId);
      const cloudMs = toTimestampMs(data.updatedAt);
      const filled = unpackOutletDocument(data);
      const existing = results[id];
      const existingMs = timestampById[id] || 0;
      const cloudIso = toIsoStringSafe(data.updatedAt);

      if (!existing || cloudMs >= existingMs) {
        results[id] = {
          ...(existing ? mergeDeep(existing, filled) : filled),
          isDeleted: Boolean(data.isDeleted),
          _googleReview: data.googleReview || existing?._googleReview || null,
          _lastUpdated: cloudIso || existing?._lastUpdated || null
        };
        timestampById[id] = cloudMs;
      } else {
        // Even if server is newer, backfill any months/fields missing from server snapshot
        results[id] = {
          ...mergeDeep(filled, existing),
          isDeleted: existing.isDeleted ?? Boolean(data.isDeleted),
          _googleReview: existing._googleReview || data.googleReview || null,
          _lastUpdated: existing._lastUpdated || cloudIso || null
        };
      }
    });
  }

  if (Object.keys(results).length > 0) {
    try {
      safeStorage.setItem(cacheKey, JSON.stringify(results));
    } catch {}
    return results;
  }

  const cached = safeStorage.getItem(cacheKey);
  if (cached) {
    try { return JSON.parse(cached); } catch {}
  }
  return results;
}

export function startAllOutletsListener(onUpdate: (data: Record<string, any>) => void) {
  let isSubscribed = true;

  const fetchOnce = async () => {
    if (!isSubscribed) return;
    try {
      const processed = await fetchAllOutletsData();
      if (processed && Object.keys(processed).length > 0 && isSubscribed) {
        onUpdate(processed);
      }
    } catch {
      // Ignore fetch errors
    }
  };

  fetchOnce();

  const cleanup = () => {
    isSubscribed = false;
  };

  activeListeners.push(cleanup);
  return () => {
    cleanup();
    activeListeners = activeListeners.filter(u => u !== cleanup);
  };
}

export function startRealtimeListener(
  email: string, 
  outletId: string,
  onUpdate: (data: any) => void,
  onStatusChange?: (status: 'connected' | 'disconnected' | 'reconnecting') => void
) {
  let isSubscribed = true;

  const fetchDataOnce = async () => {
    if (!isSubscribed) return;
    try {
      const combined = await fetchSingleOutletCombined(outletId);
      if (combined?.data && isSubscribed) {
        onUpdate(combined.data);
      }
      onStatusChange?.('connected');
    } catch (error) {
      handleFirestoreError(error, OperationType.GET, `${COLLECTION_NAME}/${outletId}`);
    }
  };

  fetchDataOnce();
  onStatusChange?.('connected');

  const cleanup = () => {
    isSubscribed = false;
  };

  activeListeners.push(cleanup);
  return () => {
    cleanup();
    activeListeners = activeListeners.filter(u => u !== cleanup);
  };
}

// Note: testConnection and quota check logic is now managed by explicit calls rather than top-level side effects
// to prevent "The operation is insecure" errors on module load.

export function resetQuotaExceeded() {
  quotaExceeded = false;
  lastQuotaErrorTime = 0;
  try {
    safeStorage.removeItem('FIRESTORE_QUOTA_EXCEEDED');
    safeStorage.removeItem('FIRESTORE_QUOTA_ERROR_TIME');
  } catch (e) {
    // Ignore safeStorage access errors
  }
  console.info('[CloudSync] Quota state reset. Sync resumed.');
}

export function isQuotaExceeded(): boolean {
  return !checkQuota();
}

const SESSION_LOCK_TTL_MS = 10 * 60 * 1000; // 10 menit
let fallbackTabSessionId = '';

export function getDeviceSessionId(): string {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      let sid = window.sessionStorage.getItem('BARN_TAB_SESSION_ID');
      if (!sid) {
        sid = `sess_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
        window.sessionStorage.setItem('BARN_TAB_SESSION_ID', sid);
      }
      return sid;
    }
  } catch {
    // Fallback below
  }
  if (!fallbackTabSessionId) {
    fallbackTabSessionId = `sess_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  }
  return fallbackTabSessionId;
}

function getEmailLockDocId(email: string): string {
  const normalized = (email || '').trim().toLowerCase();
  let hash = 0;
  for (let i = 0; i < normalized.length; i++) {
    hash = ((hash << 5) - hash + normalized.charCodeAt(i)) | 0;
  }
  const hashHex = Math.abs(hash).toString(36);
  const safePart = normalized.replace(/@/g, '_at_').replace(/[^a-z0-9_.-]/g, '_').slice(0, 95) || 'user';
  return `email_lock_${safePart}_${hashHex}`.slice(0, 128);
}

export async function checkEmailSessionLock(email: string): Promise<{ locked: boolean; activeOutlet?: string }> {
  const normalized = (email || '').trim().toLowerCase();
  if (!normalized) return { locked: false };
  try {
    const lockRef = doc(db, 'system_config', getEmailLockDocId(normalized));
    let snap;
    try {
      snap = await getDocFromServer(lockRef);
    } catch {
      snap = await getDoc(lockRef);
    }
    if (snap.exists()) {
      const d = snap.data();
      const mySessionId = getDeviceSessionId();
      const lastActiveAt = Number(d.lastActiveAt || 0);
      const isLockedByOther =
        d.active === true &&
        Boolean(d.sessionId) &&
        d.sessionId !== mySessionId &&
        lastActiveAt > 0 &&
        Date.now() - lastActiveAt < SESSION_LOCK_TTL_MS;
      if (isLockedByOther) {
        return { locked: true, activeOutlet: d.outlet || 'outlet lain' };
      }
    }
  } catch {
    // Ignore network error during pre-check
  }
  return { locked: false };
}

export async function claimEmailSessionLock(
  email: string,
  outlet: string
): Promise<{ allowed: boolean; activeOutlet?: string }> {
  const normalized = (email || '').trim().toLowerCase();
  if (!normalized) return { allowed: false };
  const mySessionId = getDeviceSessionId();
  const lockRef = doc(db, 'system_config', getEmailLockDocId(normalized));

  try {
    const result = await runTransaction(db, async (tx) => {
      const snap = await tx.get(lockRef);
      if (snap.exists()) {
        const d = snap.data();
        const lastActiveAt = Number(d.lastActiveAt || 0);
        const isLockedByOther =
          d.active === true &&
          Boolean(d.sessionId) &&
          d.sessionId !== mySessionId &&
          lastActiveAt > 0 &&
          Date.now() - lastActiveAt < SESSION_LOCK_TTL_MS;
        if (isLockedByOther) {
          return { allowed: false, activeOutlet: d.outlet || 'outlet lain' };
        }
      }
      tx.set(
        lockRef,
        {
          email: normalized,
          outlet: outlet || 'OUTLET',
          sessionId: mySessionId,
          active: true,
          lastActiveAt: Date.now(),
          updatedAt: serverTimestamp()
        },
        { merge: true }
      );
      return { allowed: true };
    });
    return result;
  } catch (err) {
    console.warn('[SessionLock] Transaction notice:', err);
    const fallbackCheck = await checkEmailSessionLock(normalized);
    if (fallbackCheck.locked) {
      return { allowed: false, activeOutlet: fallbackCheck.activeOutlet };
    }
    return { allowed: true };
  }
}

export async function refreshEmailSessionLock(
  email: string,
  outlet: string,
  lastActiveAtMs: number
): Promise<void> {
  const normalized = (email || '').trim().toLowerCase();
  if (!normalized) return;
  const mySessionId = getDeviceSessionId();
  const lockRef = doc(db, 'system_config', getEmailLockDocId(normalized));
  try {
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(lockRef);
      if (snap.exists()) {
        const d = snap.data();
        if (d.active === true && d.sessionId && d.sessionId !== mySessionId) {
          return;
        }
      }
      tx.set(
        lockRef,
        {
          email: normalized,
          outlet: outlet || 'OUTLET',
          sessionId: mySessionId,
          active: true,
          lastActiveAt: lastActiveAtMs,
          updatedAt: serverTimestamp()
        },
        { merge: true }
      );
    });
  } catch {
    // Ignore background heartbeat failure
  }
}

export async function releaseEmailSessionLock(email: string): Promise<void> {
  const normalized = (email || '').trim().toLowerCase();
  if (!normalized) return;
  const mySessionId = getDeviceSessionId();
  const lockRef = doc(db, 'system_config', getEmailLockDocId(normalized));
  try {
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(lockRef);
      if (!snap.exists()) return;
      const d = snap.data();
      if (d.sessionId && d.sessionId !== mySessionId) {
        return;
      }
      tx.set(
        lockRef,
        {
          active: false,
          sessionId: '',
          outlet: '',
          lastActiveAt: 0,
          updatedAt: serverTimestamp()
        },
        { merge: true }
      );
    });
  } catch {
    // Ignore release failure
  }
}
