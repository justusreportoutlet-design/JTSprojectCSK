import React, { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { ModuleType, AppState, User, SyncStatus, Outlet, Notification, LeaveRecord, CustomSupplier } from './types';
import { INITIAL_STATE, ROLES_BY_DIVISION, DIVISIONS, getActiveOutletNames, getAllOutletConfigs, saveActiveOutletConfigs, isOutletInactive, getStoredCustomSuppliers, normalizeOutletKey } from './constants';
import { fetchUserData, saveOutletData, startNotificationListener, isQuotaExceeded, resetQuotaExceeded, fetchAllOutletsData, testConnection, claimEmailSessionLock, refreshEmailSessionLock, releaseEmailSessionLock, syncLatestChangesIfNeeded, fetchSharedSystemConfigsFromServer, getSyncManifestSnapshot, isBackendSyncAvailable, fetchServerJson, subscribeOutletDocument, subscribeDashboardsCollection, getLastFirestoreWriteErrorReason, clearLastFirestoreWriteErrorReason, claimOutletLock, refreshOutletLock, releaseOutletLock, releaseLocksOnUnload } from './services/cloudService';
import { safeStorage, safeClipboard, safeWindow } from './lib/safeStorage';
import { toLocalDateStr } from './lib/dateUtils';
import { calculateLeaveEntitlement } from './lib/staffUtils';
import { auth, db } from './firebase';
import { doc, getDoc, getDocFromServer } from 'firebase/firestore';
import { onAuthStateChanged, signOut } from 'firebase/auth';
import { motion, AnimatePresence } from 'motion/react';
import Header from './components/Header';
import Sidebar from './components/Sidebar';
import Dashboard from './components/Dashboard';
import LoginModule from './components/LoginModule';
import CogsModule from './components/CogsModule';
import OvertimeRekapanModule from './components/OvertimeRekapanModule';
import PattyCashOpexRekapanModule from './components/PattyCashOpexRekapanModule';
import ReportingModule from './components/ReportingModule';
import ReceivingSheetModule from './components/ReceivingSheetModule';
import SalesModule from './components/SalesModule';
import AdminModule from './components/AdminModule';
import OvertimeModule from './components/OvertimeModule';
import { LogisticsModule, LogisticsInputModal } from './components/LogisticsModule';
import RegionalManagerModule from './components/RegionalManagerModule';
import TutorialModule from './components/TutorialModule';
import ThirdPartyGasModule from './components/ThirdPartyGasModule';
import OutletPerformanceModule from './components/OutletPerformanceModule';
import PattyCashExpenseModule from './components/PattyCashExpenseModule';
import ChemicalExpenseModule from './components/ChemicalExpenseModule';
import MainStoreKitchenModule from './components/MainStoreKitchenModule';
import SupplierExpenseModule from './components/SupplierExpenseModule';
import CityLedgerModule from './components/CityLedgerModule';
import GuestSatisfactionModule from './components/GuestSatisfactionModule';
import ComplimentaryModule from './components/ComplimentaryModule';
import EnergyCostModule from './components/EnergyCostModule';
import WeeklyOvertimeInputModule from './components/WeeklyOvertimeInputModule';
import { StrategiMenuModule } from './components/StrategiMenuModule';
import RealtimeFeatures from './components/RealtimeFeatures';
import DailyReminderPopup from './components/DailyReminderPopup';
import { OutletControlModal } from './components/OutletControlModal';
import VoidBillModule from './components/VoidBillModule';

const INACTIVITY_TIMEOUT_MS = 10 * 60 * 1000; // 10 menit

const sortStaffList = (a: any, b: any) => {
  if (a.status === 'ACTIVE' && b.status !== 'ACTIVE') return -1;
  if (a.status !== 'ACTIVE' && b.status === 'ACTIVE') return 1;
  
  const divA = DIVISIONS.indexOf(a.division || '');
  const divB = DIVISIONS.indexOf(b.division || '');
  const finalDivA = divA === -1 ? 999 : divA;
  const finalDivB = divB === -1 ? 999 : divB;
  
  if (finalDivA !== finalDivB) return finalDivA - finalDivB;
  
  const roles = ROLES_BY_DIVISION[a.division] || [];
  const roleA = roles.indexOf(a.role?.toUpperCase() || '');
  const roleB = roles.indexOf(b.role?.toUpperCase() || '');
  const finalRoleA = roleA === -1 ? 999 : roleA;
  const finalRoleB = roleB === -1 ? 999 : roleB;
  
  if (finalRoleA !== finalRoleB) return finalRoleA - finalRoleB;
  
  const dateA = a.joinDate || '9999-12-31';
  const dateB = b.joinDate || '9999-12-31';
  return dateA.localeCompare(dateB);
};

const mergeArrayById = (localArr: any[], cloudArr: any[]): any[] => {
  if (!Array.isArray(localArr)) return cloudArr || [];
  if (!Array.isArray(cloudArr)) return localArr || [];
  
  const mergedMap = new Map<string, any>();
  
  localArr.forEach(item => {
    if (item && item.id) {
      mergedMap.set(String(item.id), item);
    }
  });
  
  cloudArr.forEach(item => {
    if (item && item.id) {
      const idStr = String(item.id);
      const existing = mergedMap.get(idStr);
      if (existing) {
        mergedMap.set(idStr, { ...existing, ...item });
      } else {
        mergedMap.set(idStr, item);
      }
    }
  });
  
  return Array.from(mergedMap.values());
};

const mergeDeep = (local: any, cloud: any): any => {
  if (local === undefined) return cloud;
  if (cloud === undefined) return local;
  
  if (local === null || cloud === null) {
    return cloud !== undefined ? cloud : local;
  }
  
  if (typeof local !== 'object' || typeof cloud !== 'object') {
    return cloud;
  }
  
  if (Array.isArray(local) || Array.isArray(cloud)) {
    const hasIds = (Array.isArray(local) && local.some(x => x && x.id)) || 
                   (Array.isArray(cloud) && cloud.some(x => x && x.id));
    if (hasIds) {
      return mergeArrayById(local, cloud);
    }
    return Array.isArray(cloud) ? cloud : local;
  }
  
  const merged: any = { ...local };
  
  Object.keys(cloud).forEach(key => {
    if (local[key] !== undefined) {
      merged[key] = mergeDeep(local[key], cloud[key]);
    } else {
      merged[key] = cloud[key];
    }
  });
  
  return merged;
};

const isNonEmptyValue = (val: any): boolean => {
  if (val === undefined || val === null) return false;
  if (typeof val === 'string') return val.trim().length > 0;
  if (typeof val === 'number') return !Number.isNaN(val);
  if (typeof val === 'boolean') return true;
  if (Array.isArray(val)) return val.length > 0;
  if (typeof val === 'object') return Object.values(val).some(v => isNonEmptyValue(v));
  return true;
};

const mergeDraftIntoCloud = (cloudVal: any, draftVal: any, preferDraft: boolean = false): any => {
  if (draftVal === undefined || draftVal === null) return cloudVal;
  if (cloudVal === undefined || cloudVal === null) return draftVal;

  if (Array.isArray(cloudVal) || Array.isArray(draftVal)) {
    const cArr = Array.isArray(cloudVal) ? cloudVal : [];
    const dArr = Array.isArray(draftVal) ? draftVal : [];
    if (cArr.length === 0 && dArr.length > 0) return dArr;
    if (dArr.length === 0) return cArr;
    const allHaveIds =
      cArr.every(x => x && typeof x === 'object' && x.id) &&
      dArr.every(x => x && typeof x === 'object' && x.id);
    if (allHaveIds) {
      return preferDraft ? mergeArrayById(cArr, dArr) : mergeArrayById(dArr, cArr);
    }
    return preferDraft ? dArr : cArr;
  }

  if (typeof cloudVal !== 'object' || typeof draftVal !== 'object') {
    return preferDraft ? draftVal : cloudVal;
  }

  const result: any = { ...cloudVal };
  Object.keys(draftVal).forEach(key => {
    const dChild = draftVal[key];
    if (dChild === undefined || dChild === null) return;
    const cChild = cloudVal[key];
    if (cChild === undefined || cChild === null) {
      if (isNonEmptyValue(dChild)) {
        result[key] = dChild;
      }
      return;
    }
    result[key] = mergeDraftIntoCloud(cChild, dChild, preferDraft);
  });
  return result;
};

const FORM_DISPLAY_NAMES: Record<string, string> = {
  [ModuleType.SALES]: 'Sales & Revenue',
  [ModuleType.WEEKLY_OVERTIME]: 'Weekly Overtime',
  [ModuleType.COGS]: 'COGS',
  [ModuleType.PATTY_CASH_EXPENSE]: 'Petty Cash / Expenses',
  [ModuleType.ENERGY_COST]: 'Energy Cost',
  [ModuleType.CHEMICAL]: 'Chemical Expense',
  [ModuleType.MAIN_STORE_KITCHEN]: 'Main Store & Kitchen',
  [ModuleType.SUPPLIER_EXPENSE]: 'Supplier Expense',
  [ModuleType.CITY_LEDGER]: 'City Ledger',
  [ModuleType.GUEST_SATISFACTION]: 'Guest Satisfaction (GSI)',
  [ModuleType.COMPLIMENTARY]: 'Complimentary',
  [ModuleType.RECEIVING_SHEET]: 'Receiving Sheet',
  [ModuleType.OVERTIME]: 'Daily Overtime',
  [ModuleType.LOGISTICS]: 'Logistics',
  LOGISTICS_MODAL: 'Logistics Quick Input',
  [ModuleType.EXTERNAL_AUDIT]: '3rd Party & Gas',
  [ModuleType.STRATEGI]: 'Strategi Menu',
  [ModuleType.VOID_BILL]: 'Void Bill',
  [ModuleType.ADMIN]: 'Admin & Staff Database'
};

const getFormDraftStorageKey = (outletId: string, namaForm: string): string => {
  const cleanOutlet = (outletId || 'OUTLET').trim();
  const cleanForm = (namaForm || 'FORM').trim();
  return `BARN_FORM_DRAFT_${cleanOutlet}_${cleanForm}`;
};

const EMPTY_CUSTOMER_SAT_MAP: Record<string, any> = {};

const getFailedSubmitMarkersKey = (outletId: string): string => {
  const cleanOutlet = (outletId || 'OUTLET').trim();
  return `BARN_FAILED_SUBMIT_MARKERS_${cleanOutlet}`;
};

interface FailedSubmitMarker {
  namaForm: string;
  date: string;
  updatedAt: number;
}

const readFailedSubmitMarkers = (outletId?: string): Record<string, FailedSubmitMarker> => {
  if (!outletId || typeof window === 'undefined') return {};
  try {
    const raw = safeStorage.getItem(getFailedSubmitMarkersKey(outletId));
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
};

const writeFailedSubmitMarkers = (outletId: string, markers: Record<string, FailedSubmitMarker>): void => {
  if (!outletId || typeof window === 'undefined') return;
  const key = getFailedSubmitMarkersKey(outletId);
  try {
    if (!markers || Object.keys(markers).length === 0) {
      safeStorage.removeItem(key);
    } else {
      safeStorage.setItem(key, JSON.stringify(markers));
    }
  } catch {}
};

interface UniversalDraftFieldItem {
  key: string;
  tag: string;
  type: string;
  name: string;
  id: string;
  placeholder: string;
  index: number;
  value: string;
  checked?: boolean;
}

interface UniversalFormDateDraft {
  date: string;
  updatedAt: number;
  domFields: UniversalDraftFieldItem[];
  globalPatch?: Record<string, any>;
  monthlyPatch?: Record<string, any>;
  submitFailed?: boolean;
}

interface UniversalFormDraftPayload {
  outletId: string;
  namaForm: string;
  updatedAt: number;
  domFields: UniversalDraftFieldItem[];
  globalPatch?: Record<string, any>;
  monthlyPatch?: Record<string, any>;
  submitFailed?: boolean;
  entriesByDate?: Record<string, UniversalFormDateDraft>;
}

interface OutletFormDraftEntry {
  outletId: string;
  namaForm: string;
  formLabel: string;
  date: string;
  updatedAt: number;
  domFields: UniversalDraftFieldItem[];
  globalPatch?: Record<string, any>;
  monthlyPatch?: Record<string, any>;
  hasStatePatch: boolean;
  submitFailed?: boolean;
  source: 'universal' | 'sales_local';
}

const DATE_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const extractDateKeysFromPatch = (obj: any, depth: number = 0): string[] => {
  if (!obj || typeof obj !== 'object' || depth > 3) return [];
  const dates = new Set<string>();
  if (Array.isArray(obj)) {
    obj.forEach(item => {
      if (item && typeof item === 'object' && typeof item.date === 'string' && DATE_KEY_PATTERN.test(item.date)) {
        dates.add(item.date);
      }
    });
    return Array.from(dates);
  }
  Object.entries(obj).forEach(([k, v]) => {
    if (DATE_KEY_PATTERN.test(k) && isNonEmptyValue(v)) {
      dates.add(k);
    } else if (v && typeof v === 'object' && depth < 3) {
      extractDateKeysFromPatch(v, depth + 1).forEach(d => dates.add(d));
    }
  });
  return Array.from(dates);
};

const hasMeaningfulDomFields = (fields?: UniversalDraftFieldItem[]): boolean => {
  if (!Array.isArray(fields) || fields.length === 0) return false;
  return fields.some(f => {
    if (!f || f.type === 'date') return false;
    if (f.type === 'checkbox' || f.type === 'radio') return Boolean(f.checked);
    return typeof f.value === 'string' && f.value.trim().length > 0 && f.value.trim() !== '0';
  });
};

const getFormDraftEntriesMap = (
  payload: UniversalFormDraftPayload | null | undefined,
  fallbackDate: string
): Record<string, UniversalFormDateDraft> => {
  if (!payload || typeof payload !== 'object') return {};
  const result: Record<string, UniversalFormDateDraft> = {};

  if (payload.entriesByDate && typeof payload.entriesByDate === 'object') {
    Object.entries(payload.entriesByDate).forEach(([dateKey, entry]) => {
      if (!entry || typeof entry !== 'object') return;
      const validDate = DATE_KEY_PATTERN.test(dateKey) ? dateKey : (DATE_KEY_PATTERN.test(entry.date) ? entry.date : fallbackDate);
      const hasDom = hasMeaningfulDomFields(entry.domFields);
      const hasG = Boolean(entry.globalPatch && isNonEmptyValue(entry.globalPatch));
      const hasM = Boolean(entry.monthlyPatch && isNonEmptyValue(entry.monthlyPatch));
      const isFailed = Boolean(entry.submitFailed);
      if (hasDom || hasG || hasM || isFailed) {
        result[validDate] = {
          date: validDate,
          updatedAt: entry.updatedAt || payload.updatedAt || Date.now(),
          domFields: Array.isArray(entry.domFields) ? entry.domFields : [],
          ...(hasG ? { globalPatch: entry.globalPatch } : {}),
          ...(hasM ? { monthlyPatch: entry.monthlyPatch } : {}),
          ...(isFailed ? { submitFailed: true } : {})
        };
      }
    });
  }

  if (Object.keys(result).length === 0) {
    const hasDom = hasMeaningfulDomFields(payload.domFields);
    const hasG = Boolean(payload.globalPatch && isNonEmptyValue(payload.globalPatch));
    const hasM = Boolean(payload.monthlyPatch && isNonEmptyValue(payload.monthlyPatch));
    const isFailed = Boolean(payload.submitFailed);
    if (hasDom || hasG || hasM || isFailed) {
      const detectedDates = [
        ...extractDateKeysFromPatch(payload.globalPatch),
        ...extractDateKeysFromPatch(payload.monthlyPatch)
      ];
      const legacyDate =
        detectedDates[0] ||
        (payload.updatedAt ? toLocalDateStr(new Date(payload.updatedAt)) : fallbackDate) ||
        fallbackDate;
      result[legacyDate] = {
        date: legacyDate,
        updatedAt: payload.updatedAt || Date.now(),
        domFields: Array.isArray(payload.domFields) ? payload.domFields : [],
        ...(hasG ? { globalPatch: payload.globalPatch } : {}),
        ...(hasM ? { monthlyPatch: payload.monthlyPatch } : {}),
        ...(isFailed ? { submitFailed: true } : {})
      };
    }
  }

  return result;
};

const collectOutletFormDraftEntries = (
  outletId?: string,
  fallbackDate: string = toLocalDateStr(new Date()),
  failedOnly: boolean = true
): OutletFormDraftEntry[] => {
  if (!outletId || typeof window === 'undefined') return [];
  const entries: OutletFormDraftEntry[] = [];
  const cleanOutlet = outletId.trim();
  const prefix = `BARN_FORM_DRAFT_${cleanOutlet}_`;
  const salesPrefix = `BARN_SALES_FORM_DRAFT_${cleanOutlet}_`;
  const failedMarkers = readFailedSubmitMarkers(cleanOutlet);
  const seenFormDate = new Set<string>();

  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key) continue;

      if (key.startsWith(prefix)) {
        const namaForm = key.slice(prefix.length);
        const raw = safeStorage.getItem(key);
        if (!raw) continue;
        try {
          const parsed: UniversalFormDraftPayload = JSON.parse(raw);
          const dateMap = getFormDraftEntriesMap(parsed, fallbackDate);
          Object.values(dateMap).forEach(entry => {
            const sig = `${namaForm}::${entry.date}`;
            const isFailed = Boolean(entry.submitFailed || failedMarkers[sig]);
            if (failedOnly && !isFailed) return;
            const hasStatePatch = Boolean(
              (entry.globalPatch && isNonEmptyValue(entry.globalPatch)) ||
              (entry.monthlyPatch && isNonEmptyValue(entry.monthlyPatch))
            );
            seenFormDate.add(sig);
            entries.push({
              outletId: cleanOutlet,
              namaForm,
              formLabel: FORM_DISPLAY_NAMES[namaForm] || namaForm,
              date: entry.date,
              updatedAt: entry.updatedAt || parsed.updatedAt || Date.now(),
              domFields: entry.domFields || [],
              globalPatch: entry.globalPatch,
              monthlyPatch: entry.monthlyPatch,
              hasStatePatch,
              submitFailed: isFailed,
              source: 'universal'
            });
          });
        } catch {
          // Ignore malformed draft JSON
        }
      } else if (key.startsWith(salesPrefix)) {
        const dateStr = key.slice(salesPrefix.length);
        if (!DATE_KEY_PATTERN.test(dateStr)) continue;
        const sig = `${ModuleType.SALES}::${dateStr}`;
        if (seenFormDate.has(sig)) continue;
        const isFailed = Boolean(failedMarkers[sig]);
        if (failedOnly && !isFailed) continue;
        const raw = safeStorage.getItem(key);
        if (!raw) continue;
        try {
          const parsed = JSON.parse(raw);
          if (parsed && isNonEmptyValue(parsed)) {
            seenFormDate.add(sig);
            entries.push({
              outletId: cleanOutlet,
              namaForm: ModuleType.SALES,
              formLabel: FORM_DISPLAY_NAMES[ModuleType.SALES] || 'Sales & Revenue',
              date: dateStr,
              updatedAt: parsed.updatedAt || failedMarkers[sig]?.updatedAt || Date.now(),
              domFields: [],
              hasStatePatch: false,
              submitFailed: isFailed,
              source: 'sales_local'
            });
          }
        } catch {
          // Ignore malformed draft
        }
      }
    }

    // Include any failed submit markers whose form had no separate BARN_FORM_DRAFT payload yet
    Object.entries(failedMarkers).forEach(([sig, marker]) => {
      if (seenFormDate.has(sig) || !marker) return;
      seenFormDate.add(sig);
      entries.push({
        outletId: cleanOutlet,
        namaForm: marker.namaForm,
        formLabel: FORM_DISPLAY_NAMES[marker.namaForm] || marker.namaForm,
        date: marker.date,
        updatedAt: marker.updatedAt || Date.now(),
        domFields: [],
        hasStatePatch: false,
        submitFailed: true,
        source: marker.namaForm === ModuleType.SALES ? 'sales_local' : 'universal'
      });
    });
  } catch {
    // Ignore storage enumeration failure
  }

  entries.sort((a, b) => {
    if (b.date !== a.date) return b.date.localeCompare(a.date);
    return b.updatedAt - a.updatedAt;
  });
  return entries;
};

const formatIndoShortDate = (dateStr: string): string => {
  if (!DATE_KEY_PATTERN.test(dateStr)) return dateStr;
  try {
    const [y, m, d] = dateStr.split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    return dt.toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric' });
  } catch {
    return dateStr;
  }
};

const captureDomFormFields = (container: HTMLElement | null): UniversalDraftFieldItem[] => {
  if (!container) return [];
  const elements = Array.from(
    container.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>('input, textarea, select')
  );
  const seenCounts: Record<string, number> = {};
  const captured: UniversalDraftFieldItem[] = [];

  elements.forEach((el, idx) => {
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || (tag === 'select' ? 'select' : tag)).toLowerCase();
    if (type === 'file' || type === 'password' || type === 'hidden' || type === 'button' || type === 'submit' || type === 'reset') {
      return;
    }
    const name = el.getAttribute('name') || '';
    const id = el.id || '';
    const placeholder = el.getAttribute('placeholder') || '';
    const baseSig = `${tag}|${type}|${name}|${id}|${placeholder}`;
    const occ = seenCounts[baseSig] || 0;
    seenCounts[baseSig] = occ + 1;

    const item: UniversalDraftFieldItem = {
      key: `${baseSig}#${occ}`,
      tag,
      type,
      name,
      id,
      placeholder,
      index: idx,
      value: el.value ?? ''
    };
    if (el instanceof HTMLInputElement && (type === 'checkbox' || type === 'radio')) {
      item.checked = el.checked;
    }
    captured.push(item);
  });
  return captured;
};

const applyDomFormFields = (container: HTMLElement | null, fields: UniversalDraftFieldItem[] | undefined): void => {
  if (!container || !Array.isArray(fields) || fields.length === 0) return;
  const elements = Array.from(
    container.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>('input, textarea, select')
  );
  const seenCounts: Record<string, number> = {};
  const byKey = new Map<string, HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>();

  elements.forEach(el => {
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || (tag === 'select' ? 'select' : tag)).toLowerCase();
    if (type === 'file' || type === 'password' || type === 'hidden' || type === 'button' || type === 'submit' || type === 'reset') {
      return;
    }
    const name = el.getAttribute('name') || '';
    const id = el.id || '';
    const placeholder = el.getAttribute('placeholder') || '';
    const baseSig = `${tag}|${type}|${name}|${id}|${placeholder}`;
    const occ = seenCounts[baseSig] || 0;
    seenCounts[baseSig] = occ + 1;
    byKey.set(`${baseSig}#${occ}`, el);
  });

  const inputValueSetter = typeof window !== 'undefined'
    ? Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
    : undefined;
  const inputCheckedSetter = typeof window !== 'undefined'
    ? Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'checked')?.set
    : undefined;
  const textareaValueSetter = typeof window !== 'undefined'
    ? Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set
    : undefined;
  const selectValueSetter = typeof window !== 'undefined'
    ? Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')?.set
    : undefined;

  fields.forEach(saved => {
    let target = byKey.get(saved.key);
    if (!target && elements[saved.index]) {
      const fallbackEl = elements[saved.index];
      if (fallbackEl.tagName.toLowerCase() === saved.tag) {
        target = fallbackEl;
      }
    }
    if (!target) return;

    try {
      if (target instanceof HTMLInputElement && (saved.type === 'checkbox' || saved.type === 'radio')) {
        const desiredChecked = Boolean(saved.checked);
        if (target.checked !== desiredChecked) {
          inputCheckedSetter?.call(target, desiredChecked);
          target.dispatchEvent(new Event('change', { bubbles: true }));
        }
      } else if (target instanceof HTMLInputElement) {
        if (target.value !== saved.value) {
          inputValueSetter?.call(target, saved.value);
          target.dispatchEvent(new Event('input', { bubbles: true }));
          target.dispatchEvent(new Event('change', { bubbles: true }));
        }
      } else if (target instanceof HTMLTextAreaElement) {
        if (target.value !== saved.value) {
          textareaValueSetter?.call(target, saved.value);
          target.dispatchEvent(new Event('input', { bubbles: true }));
          target.dispatchEvent(new Event('change', { bubbles: true }));
        }
      } else if (target instanceof HTMLSelectElement) {
        if (target.value !== saved.value) {
          selectValueSetter?.call(target, saved.value);
          target.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }
    } catch {
      // Ignore individual element restore error
    }
  });
};

const cleanLogisticItemsList = (itemsList: any[]) => {
  if (!Array.isArray(itemsList)) return [];
  return itemsList.filter((item: any) => {
    if (!item) return false;
    const desc = (item.description || '').toLowerCase();
    const id = String(item.id);
    if (id === 'item_1' || id === 'item_2' || id === 'item_3' || id === 'item_4' || id === 'item_5') {
      return false;
    }
    if (desc === 'piring makan sh' || desc === 'gelas minum kaca' || desc === 'sendok stainless' || desc === 'garpu stainless' || desc === 'nampan saji kayu') {
      return false;
    }
    return true;
  });
};

const cleanOutletDataOfDefaultLogistics = (outletData: any) => {
  if (!outletData) return {};
  const cleaned = { ...outletData };
  Object.keys(cleaned).forEach(monthKey => {
    if (cleaned[monthKey]) {
      const monthData = cleaned[monthKey];
      if (monthData.logisticItems) {
        cleaned[monthKey] = {
          ...monthData,
          logisticItems: cleanLogisticItemsList(monthData.logisticItems)
        };
      }
    }
  });
  return cleaned;
};

class AppErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { hasError: boolean; errorMessage: string }
> {
  declare props: { children: React.ReactNode };
  state: { hasError: boolean; errorMessage: string } = { hasError: false, errorMessage: '' };
  declare setState: (state: { hasError: boolean; errorMessage: string }) => void;

  constructor(props: { children: React.ReactNode }) {
    super(props);
  }

  static getDerivedStateFromError(error: Error) {
    return { hasError: true, errorMessage: error?.message || 'Terjadi kesalahan tampilan' };
  }

  componentDidCatch(error: Error) {
    console.error('[AppErrorBoundary] UI render error caught:', error);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-slate-900 flex items-center justify-center p-6 text-center">
          <div className="max-w-md w-full bg-slate-800/90 border border-white/10 rounded-3xl p-8 space-y-5 shadow-2xl">
            <div className="w-16 h-16 mx-auto rounded-2xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-400">
              <i className="fas fa-rotate-right text-2xl"></i>
            </div>
            <div className="space-y-2">
              <h2 className="text-lg font-black text-white uppercase tracking-tight">Tampilan Perlu Disegarkan</h2>
              <p className="text-xs text-slate-300 font-semibold leading-relaxed">
                Sesi login berhasil, namun ada komponen yang gagal dimuat. Klik tombol di bawah untuk melanjutkan.
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                this.setState({ hasError: false, errorMessage: '' });
              }}
              className="w-full py-3.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl font-black text-xs uppercase tracking-wider transition-all cursor-pointer"
            >
              Buka Kembali Aplikasi
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

const App: React.FC = () => {
  const [user, setUser] = useState<User>({ email: '', isLoggedIn: false });
  const [isAuthReady, setIsAuthReady] = useState(false);
  const [syncStatus, setSyncStatus] = useState<SyncStatus>('offline');
  const syncTimeout = useRef<any>(null);
  const toastTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const [globalData, setGlobalDataState] = useState({
    staffList: INITIAL_STATE.staffList,
    leaveRecords: INITIAL_STATE.leaveRecords,
    manpowerData: {} as Record<string, any>,
    dailyOvertime: INITIAL_STATE.dailyOvertime,
    weeklyOvertime: (INITIAL_STATE as any).weeklyOvertime || {},
    dailyAttendance: INITIAL_STATE.dailyAttendance,
    dailyExternalAudit: INITIAL_STATE.dailyExternalAudit || {},
    dailyCPA: INITIAL_STATE.dailyCPA || {},
    dailyGSI: INITIAL_STATE.dailyGSI || {},
    guestComplaints: INITIAL_STATE.guestComplaints || [],
    affiliateHistory: INITIAL_STATE.affiliateHistory || [],
    customSuppliers: getStoredCustomSuppliers()
  });
  const [outletMonthlyData, setOutletMonthlyDataState] = useState<Record<string, any>>({});
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [birthdayNotifications, setBirthdayNotifications] = useState<Notification[]>([]);
  const [allOutletsData, setAllOutletsData] = useState<Record<string, any>>({});
  const [isAllOutletsLoading, setIsAllOutletsLoading] = useState(false);

  const [activeModule, setActiveModule] = useState<ModuleType>(() => {
    const saved = safeStorage.getItem('BARN_ACTIVE_MODULE');
    if (saved === 'PROJECT_REPORT' || saved === ModuleType.REGIONAL_REPORT) return ModuleType.DASHBOARD;
    return (saved as ModuleType) || ModuleType.DASHBOARD;
  });
  const [activeRMTab, setActiveRMTab] = useState<any>(() => {
    return safeStorage.getItem('BARN_ACTIVE_RM_TAB') || 'REVENUE_MTD';
  });
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const [isAdmin, setIsAdmin] = useState(() => {
    return safeStorage.getItem('BARN_ADMIN_MODE') === 'true';
  });
  const [isFullScreen, setIsFullScreen] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'error' | 'info' } | null>(null);
  const [showConfirm, setShowConfirm] = useState<{ title: string; message: string; onConfirm: () => void } | null>(null);
  const [syncTrigger, setSyncTrigger] = useState(0);
  const [showLogisticsInputModal, setShowLogisticsInputModal] = useState(false);
  const [quotaExceededState, setQuotaExceededState] = useState(isQuotaExceeded());
  const [isPublicView, setIsPublicView] = useState(false);
  const [isOutletControlOpen, setIsOutletControlOpen] = useState(false);
  const [outletControlTab, setOutletControlTab] = useState<'OUTLETS' | 'PROMO' | 'STRATEGI' | 'SUPPLIER'>('OUTLETS');
  const [lastSyncInfo, setLastSyncInfo] = useState<{ at: string | null; by?: string | null; outlet?: string | null }>({ at: null });
  const [hasPendingSubmit, setHasPendingSubmit] = useState(false);
  const [pendingFormDraftPrompt, setPendingFormDraftPrompt] = useState<{
    outletId: string;
    namaForm: string;
    formLabel: string;
    activeDate: string;
    entries: OutletFormDraftEntry[];
    draft: UniversalFormDraftPayload;
  } | null>(null);
  const [draftRevision, setDraftRevision] = useState(0);
  const [submitFailedPopup, setSubmitFailedPopup] = useState<{
    featureName: string;
    reason: 'quota' | 'offline' | 'error';
    targetForm?: string | null;
    targetDate?: string | null;
  } | null>(null);

  const isViewOnlyOrReportModule =
    isPublicView ||
    (!showLogisticsInputModal && (
      activeModule === ModuleType.DASHBOARD ||
      activeModule === ModuleType.REKAPAN ||
      activeModule === ModuleType.REGIONAL_REPORT ||
      activeModule === ModuleType.TUTORIAL
    ));

  const activeFormName: string | null = useMemo(() => {
    if (!user.isLoggedIn || !user.selectedOutlet || isPublicView) return null;
    if (showLogisticsInputModal) return 'LOGISTICS_MODAL';
    if (isViewOnlyOrReportModule) return null;
    return activeModule;
  }, [user.isLoggedIn, user.selectedOutlet, isPublicView, showLogisticsInputModal, isViewOnlyOrReportModule, activeModule]);

  useEffect(() => {
    const handleOpenOutletControl = (e: any) => {
      if (e?.detail?.tab) {
        setOutletControlTab(e.detail.tab);
      } else {
        setOutletControlTab('OUTLETS');
      }
      setIsOutletControlOpen(true);
    };
    window.addEventListener('openOutletControl', handleOpenOutletControl);
    return () => window.removeEventListener('openOutletControl', handleOpenOutletControl);
  }, []);

  useEffect(() => {
    const handleSupChange = (e: any) => {
      if (e?.detail && Array.isArray(e.detail)) {
        setGlobalDataState(prev => ({
          ...prev,
          customSuppliers: e.detail
        }));
      }
    };
    window.addEventListener('appCustomSuppliersChanged', handleSupChange);
    return () => window.removeEventListener('appCustomSuppliersChanged', handleSupChange);
  }, []);

  const lastSyncedGlobal = useRef<Record<string, string>>({});
  const lastSyncedOutlet = useRef<Record<string, string>>({});
  const isHydrated = useRef(false);
  const isPrioritySync = useRef(false);
  const userEditedKeysRef = useRef<Set<string>>(new Set());
  const pendingSubmitFeatureRef = useRef<string | null>(null);
  const maxDailyInputLimitRef = useRef<number>(2500);
  const flushPendingSyncRef = useRef<(() => Promise<boolean>) | null>(null);
  const isLoggingOutRef = useRef(false);
  const lastActivityRef = useRef<number>(Date.now());
  const seenNotifIdsRef = useRef<Set<string> | null>(null);
  const unloadReleasedAtRef = useRef<number>(0);
  const submitInFlightPromiseRef = useRef<Promise<boolean> | null>(null);
  const selectedOutletRef = useRef<Outlet | undefined>(undefined);
  const userEmailRef = useRef<string>('');
  const isViewOnlyOrReportModeRef = useRef<boolean>(isViewOnlyOrReportModule);
  const activeFormNameRef = useRef<string | null>(activeFormName);
  const formContainerRef = useRef<HTMLDivElement | null>(null);
  const logisticsModalContainerRef = useRef<HTMLDivElement | null>(null);
  const isRestoringFormDraftRef = useRef<boolean>(false);
  const promptedFormVisitKeyRef = useRef<string | null>(null);
  const pendingFormDraftPromptRef = useRef(pendingFormDraftPrompt);
  const filtersStartDateRef = useRef<string>(toLocalDateStr(new Date()));
  const activeDomDateRef = useRef<string | null>(null);
  const draftCaptureTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loginInFlightKeyRef = useRef<string | null>(null);
  const activeSessionKeyRef = useRef<string | null>(null);
  useEffect(() => {
    selectedOutletRef.current = user.selectedOutlet;
    userEmailRef.current = (user.email || '').trim().toLowerCase();
  }, [user.selectedOutlet, user.email]);
  useEffect(() => {
    isViewOnlyOrReportModeRef.current = isViewOnlyOrReportModule;
    activeFormNameRef.current = activeFormName;
  }, [isViewOnlyOrReportModule, activeFormName]);
  useEffect(() => {
    pendingFormDraftPromptRef.current = pendingFormDraftPrompt;
  }, [pendingFormDraftPrompt]);

  const hasUnsavedOutletDraft = useCallback((outletId?: string, email?: string): boolean => {
    if (userEditedKeysRef.current.size > 0 || flushPendingSyncRef.current !== null || isPrioritySync.current) {
      return true;
    }
    if (!outletId) return false;
    try {
      const rawDraft = safeStorage.getItem(`BARN_OUTLET_DRAFT_${outletId}`);
      if (rawDraft) {
        const parsed = JSON.parse(rawDraft);
        if (parsed && parsed.isPendingSync !== false) return true;
      }
      const eKey = (email || '').trim().toLowerCase();
      if (eKey && safeStorage.getItem(`HAS_PENDING_SYNC_${eKey}_${outletId}`) === 'true') return true;
    } catch {
      // Ignore storage check errors
    }
    return false;
  }, []);

  // Synchronize dynamic settings (like Batas Maksimal Input Harian) across users
  useEffect(() => {
    if (!user.isLoggedIn || !user.email) return;

    if (isBackendSyncAvailable()) {
      fetchServerJson<{ config?: { maxDailyInputs?: number } }>('/api/sync/system-config')
        .then(data => {
          if (data?.config?.maxDailyInputs !== undefined) {
            maxDailyInputLimitRef.current = data.config.maxDailyInputs;
            try { localStorage.setItem('MAX_DAILY_INPUT_LIMIT', data.config.maxDailyInputs.toString()); } catch {}
          }
        })
        .catch(() => {});
    }

    try {
      const saved = localStorage.getItem('MAX_DAILY_INPUT_LIMIT');
      if (saved) maxDailyInputLimitRef.current = parseInt(saved, 10);
    } catch {
      // Ignore
    }

    if (!auth.currentUser) return;

    const configRef = doc(db, 'system_data', 'system_config');
    getDocFromServer(configRef)
      .catch(() => getDoc(configRef))
      .then((snapshot) => {
        if (snapshot.exists()) {
          const data = snapshot.data();
          if (data.maxDailyInputs !== undefined) {
            maxDailyInputLimitRef.current = data.maxDailyInputs;
            try { localStorage.setItem('MAX_DAILY_INPUT_LIMIT', data.maxDailyInputs.toString()); } catch {}
          }
        }
      })
      .catch((error) => {
        console.warn("[App] Could not fetch system config:", error);
      });
  }, [user.isLoggedIn, user.email]);

  const [filters, setFilters] = useState(() => {
    const defaultFilters = {
      month: new Date().getMonth().toString(),
      year: new Date().getFullYear().toString(),
      startDate: toLocalDateStr(new Date()),
      endDate: toLocalDateStr(new Date())
    };
    const saved = safeStorage.getItem('BARN_FILTERS');
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        return { ...defaultFilters, ...parsed };
      } catch (e) {
        // Fallback to default
      }
    }
    return defaultFilters;
  });

  // Save state to localStorage on changes
  useEffect(() => {
    if (user.isLoggedIn) {
      safeStorage.setItem('BARN_ACTIVE_MODULE', activeModule);
    }
  }, [activeModule, user.isLoggedIn]);

  useEffect(() => {
    safeStorage.setItem('BARN_ACTIVE_RM_TAB', activeRMTab);
  }, [activeRMTab]);

  useEffect(() => {
    safeStorage.setItem('BARN_FILTERS', JSON.stringify(filters));
    filtersStartDateRef.current = filters.startDate;
    activeDomDateRef.current = filters.startDate;
  }, [filters]);

  useEffect(() => {
    safeStorage.setItem('BARN_ADMIN_MODE', isAdmin.toString());
  }, [isAdmin]);
  const [orientation, setOrientation] = useState<string>('portrait');

  // Initial connection test
  useEffect(() => {
    testConnection().finally(() => {
      setSyncTrigger(prev => prev + 1);
    });
  }, []);

  // Handle Orientation Changes with safe property access
  useEffect(() => {
    const handleOrientation = () => {
      safeWindow.run((win: any) => {
        const screen = win.screen;
        
        if (screen && screen.orientation) {
          setOrientation(screen.orientation.type);
        } else {
          setOrientation(win.innerHeight > win.innerWidth ? 'portrait' : 'landscape');
        }
        // Force scroll to top on rotation
        safeWindow.scrollTo(0, 0);
      });
    };

    const win = safeWindow.obj();
    if (win) {
      win.addEventListener('orientationchange', handleOrientation);
      
      try {
        if (win.screen && win.screen.orientation) {
          win.screen.orientation.addEventListener('change', handleOrientation);
        }
      } catch (e) {
        // Ignore security errors when adding listeners to restricted objects
      }
    }

    // Initial run
    handleOrientation();

    return () => {
      const w = safeWindow.obj();
      if (w) {
        w.removeEventListener('orientationchange', handleOrientation);
        try {
          if (w.screen && w.screen.orientation) {
            w.screen.orientation.removeEventListener('change', handleOrientation);
          }
        } catch (e) {
          // Ignore
        }
      }
    };
  }, []);

  // Listen to Firebase Auth state & auto-ensure authenticated connection across all devices (PC, iOS, Android)
  useEffect(() => {
    let isMounted = true;
    let authTimeout: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      if (isMounted) {
        setIsAuthReady(true);
      }
    }, 3000);

    const clearAuthTimeout = () => {
      if (authTimeout) {
        clearTimeout(authTimeout);
        authTimeout = null;
      }
    };

    const ensureAuth = async () => {
      try {
        if (!auth.currentUser) {
          const { signInAnonymously } = await import('firebase/auth');
          await signInAnonymously(auth);
        }
      } catch (err) {
        console.warn('[Auth] Anonymous bootstrap skipped/failed:', err);
      }
    };

    const unsubscribe = onAuthStateChanged(auth, (firebaseUser) => {
      if (!isMounted || isLoggingOutRef.current) return;
      clearAuthTimeout();

      const lastActivityRaw = safeStorage.getItem('BARN_LAST_ACTIVITY_AT');
      const lastActivityTs = lastActivityRaw ? parseInt(lastActivityRaw, 10) : 0;
      const isSessionExpired =
        safeStorage.getItem('BARN_INACTIVITY_LOGGED_OUT') === 'true' ||
        (lastActivityTs > 0 && Date.now() - lastActivityTs >= INACTIVITY_TIMEOUT_MS);

      if (isSessionExpired) {
        safeStorage.removeItem('BARN_USER_SESSION');
        safeStorage.removeItem('MANUAL_USER_EMAIL');
        safeStorage.removeItem('BARN_SELECTED_OUTLET');
        safeStorage.removeItem('BARN_LAST_ACTIVITY_AT');
        safeStorage.removeItem('BARN_ACTIVE_MODULE');
        signOut(auth).catch(() => {});
        setUser({ email: '', isLoggedIn: false });
        setIsAuthReady(true);
        return;
      }

      const manualEmail = safeStorage.getItem('MANUAL_USER_EMAIL') || safeStorage.getItem('BARN_USER_SESSION') || '';
      const resolvedEmail = (firebaseUser && firebaseUser.email) || (firebaseUser && firebaseUser.isAnonymous ? manualEmail : null) || (manualEmail || null);

      if (resolvedEmail && !isLoggingOutRef.current) {
        const savedOutlet = safeStorage.getItem('BARN_SELECTED_OUTLET') as Outlet;
        if (savedOutlet && !isOutletInactive(savedOutlet) && !isLoggingOutRef.current) {
          handleLogin(resolvedEmail, savedOutlet, false);
        } else {
          if (savedOutlet && isOutletInactive(savedOutlet)) {
            safeStorage.removeItem('BARN_SELECTED_OUTLET');
          }
          setUser({ email: resolvedEmail, isLoggedIn: false });
        }
      } else {
        setUser({ email: '', isLoggedIn: false });
      }
      setIsAuthReady(true);
    });

    ensureAuth();

    return () => {
      isMounted = false;
      clearAuthTimeout();
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    // Only attach live notifications onSnapshot in View-Only / Dashboard / Report pages (never on Form Input)
    if ((!user.isLoggedIn && !isPublicView) || !isViewOnlyOrReportModule) return;
    const unsubscribe = startNotificationListener((notifs) => {
      setNotifications(notifs);
      seenNotifIdsRef.current = new Set(notifs.map(n => n.id).filter(Boolean));
    });
    return unsubscribe;
  }, [user.isLoggedIn, user.selectedOutlet, isPublicView, isViewOnlyOrReportModule]);
  
  useEffect(() => {
    if (!globalData.staffList) return;
    
    const today = new Date();
    const tomorrow = new Date();
    tomorrow.setDate(today.getDate() + 1);

    const todayMonth = today.getMonth() + 1;
    const todayDay = today.getDate();
    const tomorrowMonth = tomorrow.getMonth() + 1;
    const tomorrowDay = tomorrow.getDate();

    const bdayNotifs: Notification[] = [];

    globalData.staffList.forEach(staff => {
      if (!staff.birthDate || staff.status === 'RESIGNED_PROSEDUR' || staff.status === 'RESIGNED_NON_PROSEDUR') return;
      
      const birthDateObj = new Date(staff.birthDate);
      const bMonth = birthDateObj.getMonth() + 1;
      const bDay = birthDateObj.getDate();
      
      if (bMonth === todayMonth && bDay === todayDay) {
        bdayNotifs.push({
          id: `bday-today-${staff.id}`,
          user: 'SYSTEM',
          outlet: staff.outlet || 'ALL',
          timestamp: new Date().toISOString(),
          message: `HARI INI BERULANG TAHUN! 🎉 Selamat ulang tahun untuk ${staff.name}!`
        });
      } else if (bMonth === tomorrowMonth && bDay === tomorrowDay) {
        bdayNotifs.push({
          id: `bday-tomorrow-${staff.id}`,
          user: 'SYSTEM',
          outlet: staff.outlet || 'ALL',
          timestamp: new Date().toISOString(),
          message: `BESOK BERULANG TAHUN! 🎂 Persiapkan kejutan untuk ${staff.name}!`
        });
      }
    });

    setBirthdayNotifications(bdayNotifs);
  }, [globalData.staffList]);

  const currentData = useMemo(() => {
    const monthKey = filters.month;
    const monthBase = { ...INITIAL_STATE, ...(outletMonthlyData[monthKey] || {}) };
    
    // Fetch month-specific staffList or fallback to most recent previous month of this outlet
    let staffList = monthBase.staffList;
    if (!outletMonthlyData[monthKey]?.staffList) {
      for (let m = parseInt(monthKey) - 1; m >= 0; m--) {
        if (outletMonthlyData[m.toString()]?.staffList) {
          staffList = outletMonthlyData[m.toString()].staffList;
          break;
        }
      }
    }
    if (!staffList) staffList = INITIAL_STATE.staffList;

    // Fetch month-specific leaveRecords or fallback to most recent previous month of this outlet
    let leaveRecords = monthBase.leaveRecords;
    if (!outletMonthlyData[monthKey]?.leaveRecords) {
      for (let m = parseInt(monthKey) - 1; m >= 0; m--) {
        if (outletMonthlyData[m.toString()]?.leaveRecords) {
          leaveRecords = outletMonthlyData[m.toString()].leaveRecords;
          break;
        }
      }
    }
    if (!leaveRecords) leaveRecords = INITIAL_STATE.leaveRecords;

    // Fetch month-specific logisticItems or fallback to most recent previous month of this outlet
    let rawLogisticItems = monthBase.logisticItems;
    if (!rawLogisticItems || rawLogisticItems.length === 0) {
      for (let m = parseInt(monthKey) - 1; m >= 0; m--) {
        const prev = outletMonthlyData[m.toString()]?.logisticItems;
        if (prev && prev.length > 0) {
          rawLogisticItems = prev;
          break;
        }
      }
    }
    if (!rawLogisticItems || rawLogisticItems.length === 0) {
      for (let m = 0; m < 12; m++) {
        const anyItems = outletMonthlyData[m.toString()]?.logisticItems;
        if (anyItems && anyItems.length > 0) {
          rawLogisticItems = anyItems;
          break;
        }
      }
    }
    const logisticItems = cleanLogisticItemsList(rawLogisticItems || []);

    // Aggregate logistics data across all 12 months for this outlet so all period records are available
    const mergedBeginningStocks: Record<string, Record<string, number>> = {};
    const mergedDailyRecords: Record<string, any> = {};
    const mergedPeminjaman: any[] = [];
    const mergedPeriodPrices: Record<string, Record<string, number>> = {};

    for (let m = 0; m < 12; m++) {
      const mData = outletMonthlyData[m.toString()];
      if (mData) {
        if (mData.logisticBeginningStocks) {
          Object.entries(mData.logisticBeginningStocks).forEach(([pKey, itemMap]) => {
            mergedBeginningStocks[pKey] = {
              ...(mergedBeginningStocks[pKey] || {}),
              ...(itemMap as Record<string, number>)
            };
          });
        }
        if (mData.dailyLogisticRecords) {
          Object.entries(mData.dailyLogisticRecords).forEach(([dateStr, itemMap]) => {
            mergedDailyRecords[dateStr] = {
              ...(mergedDailyRecords[dateStr] || {}),
              ...(itemMap as any)
            };
          });
        }
        if (mData.peminjamanRecords && Array.isArray(mData.peminjamanRecords)) {
          mData.peminjamanRecords.forEach(p => {
            if (!mergedPeminjaman.some(existing => existing.id === p.id)) {
              mergedPeminjaman.push(p);
            }
          });
        }
        if (mData.logisticPeriodPrices) {
          Object.entries(mData.logisticPeriodPrices).forEach(([pKey, itemMap]) => {
            mergedPeriodPrices[pKey] = {
              ...(mergedPeriodPrices[pKey] || {}),
              ...(itemMap as Record<string, number>)
            };
          });
        }
      }
    }

    const mergedDailyOvertime: Record<string, any[]> = {};
    for (let m = 0; m < 12; m++) {
      const mData = outletMonthlyData[m.toString()];
      if (mData && mData.dailyOvertime) {
        Object.entries(mData.dailyOvertime).forEach(([dateStr, entries]) => {
          if (Array.isArray(entries) && entries.length > 0) {
            mergedDailyOvertime[dateStr] = entries;
          }
        });
      }
    }
    if (globalData.dailyOvertime) {
      Object.entries(globalData.dailyOvertime).forEach(([dateStr, entries]) => {
        if (Array.isArray(entries) && entries.length > 0) {
          mergedDailyOvertime[dateStr] = entries;
        }
      });
    }

    // Consolidate manpowerData across all 12 months, globalData, and monthBase so filled manpower is never lost when changing months
    const mergedManpowerData: Record<string, any> = {};
    if (globalData.manpowerData && typeof globalData.manpowerData === 'object') {
      Object.assign(mergedManpowerData, globalData.manpowerData);
    }
    for (let m = 0; m < 12; m++) {
      const mData = outletMonthlyData[m.toString()];
      if (mData?.manpowerData && typeof mData.manpowerData === 'object') {
        Object.assign(mergedManpowerData, mData.manpowerData);
      }
    }
    if (monthBase.manpowerData && typeof monthBase.manpowerData === 'object') {
      Object.assign(mergedManpowerData, monthBase.manpowerData);
    }

    const activeDailyRec = {
      ...(monthBase.dailyRecording || {}),
      ...((monthBase.sales && monthBase.sales.dailyRecording) || {})
    };

    let activeCustomSuppliers: CustomSupplier[] = [];
    if (globalData.customSuppliers && globalData.customSuppliers.length > 0) {
      activeCustomSuppliers = globalData.customSuppliers;
    } else if (monthBase.customSuppliers && monthBase.customSuppliers.length > 0) {
      activeCustomSuppliers = monthBase.customSuppliers;
    } else {
      activeCustomSuppliers = getStoredCustomSuppliers();
    }

    const mergedDailyGSI: Record<string, any[]> = {
      ...((globalData as any).dailyGSI || {})
    };
    for (let m = 0; m < 12; m++) {
      const mGsi = outletMonthlyData[m.toString()]?.dailyGSI;
      if (mGsi && typeof mGsi === 'object') {
        Object.entries(mGsi).forEach(([dKey, rows]) => {
          if (!mergedDailyGSI[dKey] || (Array.isArray(rows) && rows.length > 0)) {
            mergedDailyGSI[dKey] = rows as any[];
          }
        });
      }
    }
    if (monthBase.dailyGSI && typeof monthBase.dailyGSI === 'object') {
      Object.assign(mergedDailyGSI, monthBase.dailyGSI);
    }

    return {
      ...monthBase,
      dailyRecording: activeDailyRec,
      sales: {
        ...(monthBase.sales || {}),
        dailyRecording: activeDailyRec
      },
      staffList: (globalData.staffList && globalData.staffList.length > 0) ? globalData.staffList : staffList,
      leaveRecords: (globalData.leaveRecords && globalData.leaveRecords.length > 0) ? globalData.leaveRecords : leaveRecords,
      logisticItems,
      manpowerData: mergedManpowerData,
      customSuppliers: activeCustomSuppliers,
      dailyOvertime: { ...(monthBase.dailyOvertime || {}), ...mergedDailyOvertime },
      weeklyOvertime: { ...(globalData.weeklyOvertime || {}), ...(monthBase.weeklyOvertime || {}) },
      dailyAttendance: { ...(globalData.dailyAttendance || {}), ...(monthBase.dailyAttendance || {}) },
      dailyExternalAudit: { ...(globalData.dailyExternalAudit || {}), ...(monthBase.dailyExternalAudit || {}) },
      dailyCPA: { ...(globalData.dailyCPA || {}), ...(monthBase.dailyCPA || {}) },
      dailyGSI: mergedDailyGSI,
      guestComplaints: (globalData.guestComplaints && globalData.guestComplaints.length > 0) ? globalData.guestComplaints : (monthBase.guestComplaints || []),
      affiliateHistory: (globalData.affiliateHistory && globalData.affiliateHistory.length > 0) ? globalData.affiliateHistory : (monthBase.affiliateHistory || []),
      logisticBeginningStocks: mergedBeginningStocks,
      dailyLogisticRecords: mergedDailyRecords,
      peminjamanRecords: mergedPeminjaman,
      logisticPeriodPrices: mergedPeriodPrices
    } as AppState;
  }, [outletMonthlyData, filters.month, globalData]);

  const dataRef = useRef<AppState>(currentData);
  useEffect(() => {
    dataRef.current = currentData;
  }, [currentData]);

  // Synchronize globalData state with the current selected month's values (without wiping populated globalData)
  useEffect(() => {
    const monthKey = filters.month;
    const monthData = outletMonthlyData[monthKey] || {};
    
    let staffList = monthData.staffList;
    if (!staffList || staffList.length === 0) {
      for (let m = parseInt(monthKey) - 1; m >= 0; m--) {
        if (outletMonthlyData[m.toString()]?.staffList?.length > 0) {
          staffList = outletMonthlyData[m.toString()].staffList;
          break;
        }
      }
    }

    let leaveRecords = monthData.leaveRecords;
    if (!leaveRecords || leaveRecords.length === 0) {
      for (let m = parseInt(monthKey) - 1; m >= 0; m--) {
        if (outletMonthlyData[m.toString()]?.leaveRecords?.length > 0) {
          leaveRecords = outletMonthlyData[m.toString()].leaveRecords;
          break;
        }
      }
    }

    const mergedMp: Record<string, any> = {};
    for (let m = 0; m < 12; m++) {
      const mData = outletMonthlyData[m.toString()];
      if (mData?.manpowerData && typeof mData.manpowerData === 'object') {
        Object.assign(mergedMp, mData.manpowerData);
      }
    }
    if (monthData.manpowerData && typeof monthData.manpowerData === 'object') {
      Object.assign(mergedMp, monthData.manpowerData);
    }

    setGlobalDataState(prev => {
      const nextGlobal: any = {
        ...prev,
        staffList: (staffList && staffList.length > 0) ? staffList : (prev.staffList || INITIAL_STATE.staffList),
        leaveRecords: (leaveRecords && leaveRecords.length > 0) ? leaveRecords : (prev.leaveRecords || INITIAL_STATE.leaveRecords),
        manpowerData: Object.keys(mergedMp).length > 0 ? { ...(prev.manpowerData || {}), ...mergedMp } : (prev.manpowerData || {}),
        dailyOvertime: { ...(prev.dailyOvertime || {}), ...(monthData.dailyOvertime || {}) },
        weeklyOvertime: { ...(prev.weeklyOvertime || {}), ...(monthData.weeklyOvertime || {}) },
        dailyAttendance: { ...(prev.dailyAttendance || {}), ...(monthData.dailyAttendance || {}) },
        dailyExternalAudit: { ...(prev.dailyExternalAudit || {}), ...(monthData.dailyExternalAudit || {}) },
        dailyCPA: { ...(prev.dailyCPA || {}), ...(monthData.dailyCPA || {}) },
        dailyGSI: { ...(prev.dailyGSI || {}), ...(monthData.dailyGSI || {}) },
        guestComplaints: monthData.guestComplaints && Array.isArray(monthData.guestComplaints) && monthData.guestComplaints.length > 0
          ? mergeArrayById(prev.guestComplaints || [], monthData.guestComplaints)
          : (prev.guestComplaints || []),
        affiliateHistory: monthData.affiliateHistory && Array.isArray(monthData.affiliateHistory) && monthData.affiliateHistory.length > 0
          ? mergeArrayById(prev.affiliateHistory || [], monthData.affiliateHistory)
          : (prev.affiliateHistory || [])
      };

      const mergeFields = [
        'staffList', 'leaveRecords', 'manpowerData', 'dailyOvertime',
        'weeklyOvertime', 'dailyAttendance', 'dailyExternalAudit',
        'dailyCPA', 'dailyGSI', 'guestComplaints', 'affiliateHistory'
      ];
      let anyChanged = false;
      const monthIsCleanlySynced =
        lastSyncedOutlet.current[monthKey] !== undefined &&
        lastSyncedOutlet.current[monthKey] === JSON.stringify(outletMonthlyData[monthKey]);

      mergeFields.forEach(field => {
        const prevJson = JSON.stringify((prev as any)[field]);
        const nextJson = JSON.stringify(nextGlobal[field]);
        if (nextJson !== prevJson) {
          anyChanged = true;
        }
        // Keep baseline hash aligned only when prev was already synced (never mask restored draft diffs)
        const wasAlreadySynced =
          lastSyncedGlobal.current[field] === undefined ||
          lastSyncedGlobal.current[field] === prevJson;
        if (monthIsCleanlySynced && wasAlreadySynced && !userEditedKeysRef.current.has(field)) {
          lastSyncedGlobal.current[field] = nextJson;
        }
      });

      return anyChanged ? nextGlobal : prev;
    });
  }, [filters.month, outletMonthlyData]);

  const [outletConfigVersion, setOutletConfigVersion] = useState<number>(0);
  useEffect(() => {
    const handleConfigChange = () => {
      setOutletConfigVersion(v => v + 1);
    };
    window.addEventListener('appOutletConfigsChanged', handleConfigChange);
    window.addEventListener('appOutletDeleted', handleConfigChange);
    return () => {
      window.removeEventListener('appOutletConfigsChanged', handleConfigChange);
      window.removeEventListener('appOutletDeleted', handleConfigChange);
    };
  }, []);

  const applySubmittedOutletSnapshot = useCallback((outletId: string, incomingRaw: any, meta?: { lastUpdatedBy?: string | null; updatedAtIso?: string | null }) => {
    if (!outletId || !incomingRaw) return;
    const nowIso = meta?.updatedAtIso || incomingRaw._lastUpdated || new Date().toISOString();

    // Always update view-only reports state (allOutletsData) immediately
    setAllOutletsData(prev => ({
      ...prev,
      [outletId]: {
        ...(prev[outletId] || {}),
        ...incomingRaw,
        isDeleted: Boolean(incomingRaw.isDeleted),
        _lastUpdated: nowIso
      }
    }));

    setLastSyncInfo({
      at: nowIso,
      by: meta?.lastUpdatedBy ?? incomingRaw.lastUpdatedBy ?? null,
      outlet: outletId
    });

    // Strict Isolation: NEVER overwrite form state when on a Form Input page, when another outlet updated, or when local draft exists
    const activeOutlet = selectedOutletRef.current;
    if (!activeOutlet || !isViewOnlyOrReportModeRef.current) return;
    const sameOutlet =
      activeOutlet.trim().toUpperCase() === outletId.trim().toUpperCase() ||
      (normalizeOutletKey(activeOutlet) && normalizeOutletKey(activeOutlet) === normalizeOutletKey(outletId));
    if (!sameOutlet) return;
    if (hasUnsavedOutletDraft(activeOutlet, userEmailRef.current)) return;

    const cleanIncoming = cleanOutletDataOfDefaultLogistics(incomingRaw);
    const {
      staffList: sStaff,
      leaveRecords: sLeave,
      dailyOvertime: sDailyOT,
      weeklyOvertime: sWeeklyOT,
      dailyAttendance: sDailyAtt,
      dailyExternalAudit: sExtAudit,
      dailyCPA: sCPA,
      dailyGSI: sGSI,
      guestComplaints: sComplaints,
      affiliateHistory: sAff,
      manpowerData: sManpower,
      customSuppliers: sSups,
      monthlyData: _sMonthly,
      _updatedAtMs: _sTsMs,
      _lastUpdated: _sTsIso,
      _googleReview: _sGoogleRev,
      lastUpdatedBy: _sLastBy,
      isDeleted: _sIsDel,
      ...sMonths
    } = cleanIncoming;

    const incomingGlobals: Record<string, any> = {
      staffList: sStaff,
      leaveRecords: sLeave,
      dailyOvertime: sDailyOT,
      weeklyOvertime: sWeeklyOT,
      dailyAttendance: sDailyAtt,
      dailyExternalAudit: sExtAudit,
      dailyCPA: sCPA,
      dailyGSI: sGSI,
      guestComplaints: sComplaints,
      affiliateHistory: sAff,
      manpowerData: sManpower,
      customSuppliers: sSups
    };

    let savedOutletDraft: any = null;
    try {
      const rawDraft = safeStorage.getItem(`BARN_OUTLET_DRAFT_${activeOutlet}`);
      if (rawDraft) {
        const parsed = JSON.parse(rawDraft);
        if (parsed && typeof parsed === 'object') savedOutletDraft = parsed;
      }
    } catch {
      // Ignore malformed draft
    }
    const preferLocalDraft = Boolean(savedOutletDraft && savedOutletDraft.isPendingSync !== false);

    Object.entries(incomingGlobals).forEach(([gKey, gVal]) => {
      if (gVal !== undefined) {
        lastSyncedGlobal.current[gKey] = JSON.stringify(gVal);
      }
    });

    setGlobalDataState(prev => {
      const next = { ...prev } as any;
      Object.entries(incomingGlobals).forEach(([gKey, gVal]) => {
        if (gVal === undefined) return;
        const draftGlobalVal = savedOutletDraft?.globalData?.[gKey];
        next[gKey] = draftGlobalVal !== undefined
          ? mergeDraftIntoCloud(gVal, draftGlobalVal, preferLocalDraft)
          : gVal;
      });
      return next;
    });

    setOutletMonthlyDataState(prev => {
      const next = { ...prev };
      Object.entries(sMonths).forEach(([mKey, mVal]) => {
        const mNum = parseInt(mKey, 10);
        if (isNaN(mNum) || mNum < 0 || mNum > 11 || !mVal || typeof mVal !== 'object') return;
        lastSyncedOutlet.current[mKey] = JSON.stringify(mVal);
        const draftMonthVal = savedOutletDraft?.outletMonthlyData?.[mKey];
        next[mKey] = draftMonthVal !== undefined
          ? mergeDraftIntoCloud(mVal, draftMonthVal, preferLocalDraft)
          : mVal;
      });
      if (savedOutletDraft?.outletMonthlyData && typeof savedOutletDraft.outletMonthlyData === 'object') {
        Object.entries(savedOutletDraft.outletMonthlyData).forEach(([mKey, draftMVal]) => {
          const mNum = parseInt(mKey, 10);
          if (isNaN(mNum) || mNum < 0 || mNum > 11 || !draftMVal || typeof draftMVal !== 'object') return;
          if (!next[mKey] && isNonEmptyValue(draftMVal)) {
            next[mKey] = draftMVal;
          }
        });
      }
      return next;
    });
  }, [hasUnsavedOutletDraft]);

  const applyDeltaSyncResult = useCallback((res: Awaited<ReturnType<typeof syncLatestChangesIfNeeded>>, forceApplyActiveOutlet: boolean = false) => {
    if (!res) return;
    if (res.lastSyncAt) {
      setLastSyncInfo({
        at: res.lastSyncAt,
        by: res.lastUpdatedBy || null,
        outlet: res.lastUpdatedOutlet || null
      });
    }
    if (res.configsUpdated) {
      setOutletConfigVersion(v => v + 1);
      if (res.customSuppliers) {
        setGlobalDataState(prev => ({
          ...prev,
          customSuppliers: res.customSuppliers!
        }));
      }
    }
    if (res.notifications) {
      setNotifications(res.notifications);
      seenNotifIdsRef.current = new Set(res.notifications.map(n => n.id).filter(Boolean));
    }
    const changedKeys = Object.keys(res.changedOutlets || {});
    if (changedKeys.length > 0) {
      setAllOutletsData(prev => ({ ...prev, ...res.changedOutlets }));

      const activeOutlet = selectedOutletRef.current;
      // Never touch form state unless explicitly forced or in clean View-Only mode with matching outlet and no draft
      if (activeOutlet && (forceApplyActiveOutlet || (isViewOnlyOrReportModeRef.current && !hasUnsavedOutletDraft(activeOutlet, userEmailRef.current)))) {
        const matchedKey = changedKeys.find(k =>
          k.trim().toUpperCase() === activeOutlet.trim().toUpperCase() ||
          (normalizeOutletKey(activeOutlet) && normalizeOutletKey(k) === normalizeOutletKey(activeOutlet))
        );
        const incomingRaw = matchedKey ? res.changedOutlets[matchedKey] : null;
        if (incomingRaw) {
          applySubmittedOutletSnapshot(matchedKey!, incomingRaw, {
            lastUpdatedBy: res.lastUpdatedBy,
            updatedAtIso: res.lastSyncAt
          });
        }
      }
    }
  }, [applySubmittedOutletSnapshot, hasUnsavedOutletDraft]);

  useEffect(() => {
    fetchSharedSystemConfigsFromServer(true)
      .then((cfg) => {
        if (cfg.outlets && cfg.outlets.length > 0) {
          setOutletConfigVersion(v => v + 1);
        }
        if (cfg.customSuppliers) {
          setGlobalDataState(prev => ({
            ...prev,
            customSuppliers: cfg.customSuppliers!
          }));
        }
      })
      .catch(() => {});
  }, []);

  // Separated Listeners:
  // 1. Form Input pages: ZERO onSnapshot listeners (pure local state + localStorage draft only).
  // 2. Halaman Laporan (REKAPAN / REGIONAL_REPORT / Public / ALL): direct onSnapshot on dashboards collection.
  // 3. View-Only Dashboard single-outlet: direct onSnapshot on dashboards/{outletId}.
  useEffect(() => {
    if ((!user.isLoggedIn && !isPublicView) || !isViewOnlyOrReportModule) {
      return;
    }

    const activeOutlet = user.selectedOutlet;
    const isReportCollectionMode =
      isPublicView ||
      activeModule === ModuleType.REKAPAN ||
      activeModule === ModuleType.REGIONAL_REPORT ||
      !activeOutlet ||
      activeOutlet === 'ALL';

    if (isReportCollectionMode) {
      setIsAllOutletsLoading(true);
      const unsubscribeDashboards = subscribeDashboardsCollection((changedOutlets, meta) => {
        const changedKeys = Object.keys(changedOutlets || {});
        if (changedKeys.length > 0) {
          setAllOutletsData(prev => ({ ...prev, ...changedOutlets }));

          const currentOutlet = selectedOutletRef.current;
          if (currentOutlet && currentOutlet !== 'ALL') {
            const matchedKey = changedKeys.find(
              k =>
                k.trim().toUpperCase() === currentOutlet.trim().toUpperCase() ||
                (normalizeOutletKey(currentOutlet) && normalizeOutletKey(k) === normalizeOutletKey(currentOutlet))
            );
            if (matchedKey && changedOutlets[matchedKey]) {
              applySubmittedOutletSnapshot(matchedKey, changedOutlets[matchedKey], {
                lastUpdatedBy: meta.lastUpdatedBy,
                updatedAtIso: meta.updatedAtIso
              });
            }
          }
        }

        if (meta.updatedAtIso || meta.lastUpdatedBy || meta.lastUpdatedOutlet) {
          setLastSyncInfo(prev => ({
            at: meta.updatedAtIso || prev.at || new Date().toISOString(),
            by: meta.lastUpdatedBy || prev.by || null,
            outlet: meta.lastUpdatedOutlet || prev.outlet || null
          }));
        }
        setIsAllOutletsLoading(false);
        setSyncStatus('online');
      });

      return () => {
        unsubscribeDashboards();
      };
    }

    if (activeOutlet) {
      const unsubscribeOutlet = subscribeOutletDocument(activeOutlet, ({ outletId, data, lastUpdatedBy, updatedAtIso }) => {
        applySubmittedOutletSnapshot(outletId, data, { lastUpdatedBy, updatedAtIso });
        setSyncStatus('online');
      });
      return () => {
        unsubscribeOutlet();
      };
    }
  }, [user.isLoggedIn, user.selectedOutlet, isPublicView, isViewOnlyOrReportModule, activeModule, applySubmittedOutletSnapshot]);

  // Load saved localStorage draft automatically when opening a Form Input page
  useEffect(() => {
    if (isViewOnlyOrReportModule || !user.isLoggedIn || !user.selectedOutlet || !isHydrated.current) return;
    if (userEditedKeysRef.current.size > 0) return;

    const outletKey = user.selectedOutlet;
    try {
      const savedDraftStr = safeStorage.getItem(`BARN_OUTLET_DRAFT_${outletKey}`);
      if (!savedDraftStr) return;
      const parsedDraft = JSON.parse(savedDraftStr);
      if (!parsedDraft || typeof parsedDraft !== 'object') return;

      const preferDraft = parsedDraft.isPendingSync !== false;
      if (parsedDraft.globalData && typeof parsedDraft.globalData === 'object') {
        setGlobalDataState(prev => {
          const merged = mergeDraftIntoCloud(prev, parsedDraft.globalData, preferDraft);
          return JSON.stringify(merged) !== JSON.stringify(prev) ? merged : prev;
        });
      }
      if (parsedDraft.outletMonthlyData && typeof parsedDraft.outletMonthlyData === 'object') {
        setOutletMonthlyDataState(prev => {
          const merged = mergeDraftIntoCloud(prev, parsedDraft.outletMonthlyData, preferDraft);
          return JSON.stringify(merged) !== JSON.stringify(prev) ? merged : prev;
        });
      }
      const failedEntries = collectOutletFormDraftEntries(outletKey, filtersStartDateRef.current, true);
      if (failedEntries.length > 0) {
        setHasPendingSubmit(true);
      }
    } catch {
      // Ignore malformed draft
    }
  }, [isViewOnlyOrReportModule, user.isLoggedIn, user.selectedOutlet]);

  // Draft popup MUST ONLY appear after Submit fails to save to the server (never on form open or date switch).
  useEffect(() => {
    promptedFormVisitKeyRef.current = null;
    setPendingFormDraftPrompt(null);
  }, [user.isLoggedIn, user.selectedOutlet, activeFormName]);

  const resolveActiveContainerDate = useCallback((namaForm?: string | null): string => {
    const container = namaForm === 'LOGISTICS_MODAL' ? logisticsModalContainerRef.current : formContainerRef.current;
    if (activeDomDateRef.current && DATE_KEY_PATTERN.test(activeDomDateRef.current)) {
      return activeDomDateRef.current;
    }
    if (container) {
      const dateInput = container.querySelector<HTMLInputElement>('input[type="date"]');
      if (dateInput?.value && DATE_KEY_PATTERN.test(dateInput.value)) {
        return dateInput.value;
      }
    }
    return filtersStartDateRef.current || toLocalDateStr(new Date());
  }, []);

  const saveUniversalFormDraftNow = useCallback((
    extraGlobalPatch?: Record<string, any>,
    extraMonthlyPatch?: Record<string, any>,
    explicitDate?: string,
    markSubmitFailed?: boolean,
    explicitFormName?: string | null
  ) => {
    const outletId = selectedOutletRef.current;
    const namaForm = explicitFormName || activeFormNameRef.current;
    if (!outletId || !namaForm || !isHydrated.current) return;
    if (isRestoringFormDraftRef.current || pendingFormDraftPromptRef.current) return;

    const container = namaForm === 'LOGISTICS_MODAL' ? logisticsModalContainerRef.current : formContainerRef.current;
    const domFields = captureDomFormFields(container);
    const hasDomValues = hasMeaningfulDomFields(domFields);
    const hasG = Boolean(extraGlobalPatch && isNonEmptyValue(extraGlobalPatch));
    const hasM = Boolean(extraMonthlyPatch && isNonEmptyValue(extraMonthlyPatch));
    if (!hasDomValues && !hasG && !hasM && !markSubmitFailed) return;

    const key = getFormDraftStorageKey(outletId, namaForm);
    const fallbackDate = explicitDate || resolveActiveContainerDate(namaForm);

    let prevDraft: Partial<UniversalFormDraftPayload> = {};
    try {
      const existingRaw = safeStorage.getItem(key);
      if (existingRaw) {
        prevDraft = JSON.parse(existingRaw) || {};
      }
    } catch {}

    const prevEntries = getFormDraftEntriesMap(prevDraft as UniversalFormDraftPayload, fallbackDate);
    const detectedDates = Array.from(new Set([
      ...extractDateKeysFromPatch(extraGlobalPatch),
      ...extractDateKeysFromPatch(extraMonthlyPatch)
    ]));
    const targetDates = detectedDates.length > 0 ? detectedDates : [fallbackDate];
    const nowTs = Date.now();

    const nextEntries: Record<string, UniversalFormDateDraft> = { ...prevEntries };
    targetDates.forEach(dateKey => {
      const prevDateEntry: UniversalFormDateDraft = nextEntries[dateKey] || {
        date: dateKey,
        updatedAt: nowTs,
        domFields: []
      };
      const mergedG = hasG
        ? mergeDraftIntoCloud(prevDateEntry.globalPatch || {}, extraGlobalPatch, true)
        : prevDateEntry.globalPatch;
      const mergedM = hasM
        ? mergeDraftIntoCloud(prevDateEntry.monthlyPatch || {}, extraMonthlyPatch, true)
        : prevDateEntry.monthlyPatch;
      const isFailed = Boolean(markSubmitFailed || prevDateEntry.submitFailed);

      nextEntries[dateKey] = {
        date: dateKey,
        updatedAt: nowTs,
        domFields: dateKey === fallbackDate && domFields.length > 0 ? domFields : (prevDateEntry.domFields || []),
        ...(mergedG && isNonEmptyValue(mergedG) ? { globalPatch: mergedG } : {}),
        ...(mergedM && isNonEmptyValue(mergedM) ? { monthlyPatch: mergedM } : {}),
        ...(isFailed ? { submitFailed: true } : {})
      };
    });

    if (markSubmitFailed) {
      const markers = readFailedSubmitMarkers(outletId);
      targetDates.forEach(dKey => {
        markers[`${namaForm}::${dKey}`] = {
          namaForm,
          date: dKey,
          updatedAt: nowTs
        };
      });
      writeFailedSubmitMarkers(outletId, markers);
    }

    const nextGlobalPatch = hasG
      ? mergeDraftIntoCloud(prevDraft.globalPatch || {}, extraGlobalPatch, true)
      : prevDraft.globalPatch;
    const nextMonthlyPatch = hasM
      ? mergeDraftIntoCloud(prevDraft.monthlyPatch || {}, extraMonthlyPatch, true)
      : prevDraft.monthlyPatch;

    const payload: UniversalFormDraftPayload = {
      outletId,
      namaForm,
      updatedAt: nowTs,
      domFields: domFields.length > 0 ? domFields : (prevDraft.domFields || []),
      ...(nextGlobalPatch && Object.keys(nextGlobalPatch).length > 0 ? { globalPatch: nextGlobalPatch } : {}),
      ...(nextMonthlyPatch && Object.keys(nextMonthlyPatch).length > 0 ? { monthlyPatch: nextMonthlyPatch } : {}),
      entriesByDate: nextEntries
    };

    try {
      safeStorage.setItem(key, JSON.stringify(payload));
      if (markSubmitFailed) {
        setDraftRevision(v => v + 1);
      }
    } catch {
      // Ignore storage quota errors
    }
  }, [resolveActiveContainerDate]);

  const handleFormInputCapture = useCallback((e?: React.FormEvent<HTMLDivElement>) => {
    if (!activeFormNameRef.current || !selectedOutletRef.current || !isHydrated.current) return;
    if (isRestoringFormDraftRef.current || pendingFormDraftPromptRef.current) return;

    const targetEl = e?.target as HTMLElement | null;
    if (targetEl instanceof HTMLInputElement && targetEl.type === 'date') {
      if (DATE_KEY_PATTERN.test(targetEl.value)) {
        activeDomDateRef.current = targetEl.value;
      }
      return;
    }

    // Debounce silent localStorage backup with ZERO React setState calls while typing
    // so input columns never lag, jump layout, or show draft UI before Submit.
    if (draftCaptureTimeoutRef.current) {
      clearTimeout(draftCaptureTimeoutRef.current);
    }
    draftCaptureTimeoutRef.current = setTimeout(() => {
      draftCaptureTimeoutRef.current = null;
      saveUniversalFormDraftNow();
    }, 350);
  }, [saveUniversalFormDraftNow]);

  const clearSubmittedFormDraft = useCallback((
    outletId?: string,
    namaForm?: string | null,
    targetDate?: string | null
  ) => {
    if (!outletId) return;
    const formTarget = namaForm || activeFormNameRef.current;
    if (!formTarget) return;

    const key = getFormDraftStorageKey(outletId, formTarget);
    const activeDate = targetDate || resolveActiveContainerDate(formTarget);
    const markers = readFailedSubmitMarkers(outletId);

    try {
      const raw = safeStorage.getItem(key);
      if (raw) {
        const parsed: UniversalFormDraftPayload = JSON.parse(raw);
        const dateMap = getFormDraftEntriesMap(parsed, activeDate);
        if (targetDate) {
          delete dateMap[targetDate];
          delete markers[`${formTarget}::${targetDate}`];
        } else {
          // Remove the active date and any date whose data was synced via state patch;
          // preserve other dates that still only have unflushed DOM inputs so they never get lost silently!
          Object.entries(dateMap).forEach(([dKey, entry]) => {
            const hasStatePatch = Boolean(
              (entry.globalPatch && isNonEmptyValue(entry.globalPatch)) ||
              (entry.monthlyPatch && isNonEmptyValue(entry.monthlyPatch))
            );
            if (dKey === activeDate || hasStatePatch) {
              delete dateMap[dKey];
              delete markers[`${formTarget}::${dKey}`];
            }
          });
        }

        const remainingKeys = Object.keys(dateMap);
        if (remainingKeys.length === 0) {
          safeStorage.removeItem(key);
        } else {
          const nextGlobalPatch = remainingKeys.reduce<Record<string, any>>((acc, k) => {
            return dateMap[k]?.globalPatch ? mergeDraftIntoCloud(acc, dateMap[k].globalPatch, true) : acc;
          }, {});
          const nextMonthlyPatch = remainingKeys.reduce<Record<string, any>>((acc, k) => {
            return dateMap[k]?.monthlyPatch ? mergeDraftIntoCloud(acc, dateMap[k].monthlyPatch, true) : acc;
          }, {});
          const latestEntry = dateMap[remainingKeys.sort().slice(-1)[0]];
          safeStorage.setItem(key, JSON.stringify({
            outletId,
            namaForm: formTarget,
            updatedAt: latestEntry?.updatedAt || Date.now(),
            domFields: latestEntry?.domFields || [],
            ...(Object.keys(nextGlobalPatch).length > 0 ? { globalPatch: nextGlobalPatch } : {}),
            ...(Object.keys(nextMonthlyPatch).length > 0 ? { monthlyPatch: nextMonthlyPatch } : {}),
            entriesByDate: dateMap
          }));
        }
      } else {
        delete markers[`${formTarget}::${activeDate}`];
      }
      writeFailedSubmitMarkers(outletId, markers);
      if (formTarget === ModuleType.SALES) {
        safeStorage.removeItem(`BARN_SALES_FORM_DRAFT_${outletId}_${activeDate}`);
      }
    } catch {
      safeStorage.removeItem(key);
      delete markers[`${formTarget}::${activeDate}`];
      writeFailedSubmitMarkers(outletId, markers);
    }
    setDraftRevision(v => v + 1);
  }, [resolveActiveContainerDate]);


  const mergedAllOutletsData = useMemo(() => {
    const activeNames = new Set(getActiveOutletNames());
    const merged: Record<string, any> = {};

    // Strict Submit Rule: Regional & Cross-User reports ONLY display submitted Firestore/onSnapshot data (allOutletsData).
    // Unsubmitted edits stay in local cache until the user presses Submit.
    Object.entries(allOutletsData).forEach(([oName, oVal]: [string, any]) => {
      if (oVal && !oVal.isDeleted && !isOutletInactive(oName)) {
        merged[oName] = { ...oVal, isDeleted: false };
      }
    });

    activeNames.forEach(name => {
      if (!isOutletInactive(name) && !merged[name]) {
        merged[name] = { monthlyData: {}, isDeleted: false };
      }
    });

    return merged;
  }, [allOutletsData, outletConfigVersion]);

  const outletRegionalData = useMemo(() => {
    if (!user.isLoggedIn || !user.selectedOutlet || user.selectedOutlet === 'ALL') {
      return mergedAllOutletsData;
    }
    const targetOutlet = user.selectedOutlet;
    if (isOutletInactive(targetOutlet)) {
      return {};
    }
    const matchedKey = Object.keys(mergedAllOutletsData || {}).find(
      k => k.trim().toUpperCase() === targetOutlet.trim().toUpperCase()
    );
    const entry = matchedKey ? mergedAllOutletsData[matchedKey] : mergedAllOutletsData[targetOutlet];
    return {
      [targetOutlet]: entry || { monthlyData: {}, outlet: targetOutlet, isDeleted: false }
    };
  }, [mergedAllOutletsData, user.isLoggedIn, user.selectedOutlet, outletConfigVersion]);

  const submittedMonthlyData = useMemo(() => {
    const targetOutlet = user.selectedOutlet;
    if (!targetOutlet || targetOutlet === 'ALL') return {};
    const matchedKey = Object.keys(allOutletsData || {}).find(
      k => k.trim().toUpperCase() === targetOutlet.trim().toUpperCase()
    );
    const outletDoc = matchedKey ? allOutletsData[matchedKey] : allOutletsData[targetOutlet];
    if (!outletDoc) return {};
    const mMap: Record<string, any> = {};
    if (outletDoc.monthlyData && typeof outletDoc.monthlyData === 'object') {
      Object.assign(mMap, outletDoc.monthlyData);
    }
    for (let m = 0; m < 12; m++) {
      const k = String(m);
      if (outletDoc[k] && typeof outletDoc[k] === 'object') {
        mMap[k] = { ...(mMap[k] || {}), ...outletDoc[k] };
      }
    }
    return mMap;
  }, [allOutletsData, user.selectedOutlet]);

  const submittedCurrentData = useMemo(() => {
    const targetOutlet = user.selectedOutlet;
    if (!targetOutlet || targetOutlet === 'ALL') return INITIAL_STATE;
    const matchedKey = Object.keys(allOutletsData || {}).find(
      k => k.trim().toUpperCase() === targetOutlet.trim().toUpperCase()
    );
    const outletDoc = matchedKey ? allOutletsData[matchedKey] : allOutletsData[targetOutlet];
    if (!outletDoc) return INITIAL_STATE;
    const mKey = filters.month;
    const monthSlice = submittedMonthlyData[mKey] || {};
    return {
      ...INITIAL_STATE,
      ...outletDoc,
      ...monthSlice,
      sales: monthSlice.sales || outletDoc.sales || INITIAL_STATE.sales,
      dailyRecording: monthSlice.dailyRecording || monthSlice.sales?.dailyRecording || outletDoc.dailyRecording || {},
      dailyTargets: monthSlice.dailyTargets || outletDoc.dailyTargets || {}
    } as AppState;
  }, [allOutletsData, submittedMonthlyData, user.selectedOutlet, filters.month]);

  const showToast = useCallback((message: string, type: 'success' | 'error' | 'info' = 'success') => {
    if (toastTimeoutRef.current) clearTimeout(toastTimeoutRef.current);
    setToast({ message, type });
    toastTimeoutRef.current = setTimeout(() => {
      setToast(null);
      toastTimeoutRef.current = null;
    }, 3000);
  }, []);

  const applyDateToMountedForm = useCallback((targetDate: string, targetForm: string) => {
    if (!DATE_KEY_PATTERN.test(targetDate)) return;
    const [yStr, mStr] = targetDate.split('-');
    const mZero = String(Math.max(0, parseInt(mStr, 10) - 1));
    filtersStartDateRef.current = targetDate;
    activeDomDateRef.current = targetDate;
    setFilters(prev => ({
      ...prev,
      startDate: targetDate,
      endDate: targetDate,
      month: mZero,
      year: yStr
    }));

    const syncDateInputDom = () => {
      const container = targetForm === 'LOGISTICS_MODAL' ? logisticsModalContainerRef.current : formContainerRef.current;
      const dateInput = container?.querySelector<HTMLInputElement>('input[type="date"]');
      if (dateInput && dateInput.value !== targetDate) {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
        setter?.call(dateInput, targetDate);
        dateInput.dispatchEvent(new Event('change', { bubbles: true }));
      }
    };
    setTimeout(syncDateInputDom, 40);
    setTimeout(syncDateInputDom, 180);
  }, []);

  const handleResumeDraftEntry = useCallback((entry: OutletFormDraftEntry) => {
    const { outletId, namaForm, date, domFields, globalPatch, monthlyPatch, formLabel } = entry;
    isRestoringFormDraftRef.current = true;
    promptedFormVisitKeyRef.current = `${outletId}::${namaForm}::${date}`;
    setPendingFormDraftPrompt(null);

    if (namaForm === 'LOGISTICS_MODAL') {
      setShowLogisticsInputModal(true);
    } else if (activeModule !== namaForm) {
      setActiveModule(namaForm as ModuleType);
    }

    if (globalPatch && typeof globalPatch === 'object' && Object.keys(globalPatch).length > 0) {
      Object.keys(globalPatch).forEach(k => userEditedKeysRef.current.add(k));
      setGlobalDataState(prev => mergeDraftIntoCloud(prev, globalPatch, true));
    }
    if (monthlyPatch && typeof monthlyPatch === 'object' && Object.keys(monthlyPatch).length > 0) {
      setOutletMonthlyDataState(prev => mergeDraftIntoCloud(prev, monthlyPatch, true));
    }

    applyDateToMountedForm(date, namaForm);

    const applyFields = () => {
      const container = namaForm === 'LOGISTICS_MODAL' ? logisticsModalContainerRef.current : formContainerRef.current;
      applyDomFormFields(container, domFields);
    };

    setTimeout(applyFields, 100);
    setTimeout(applyFields, 320);
    setTimeout(() => {
      isRestoringFormDraftRef.current = false;
      setHasPendingSubmit(true);
    }, 420);
    showToast(`Draft ${formLabel} tanggal ${formatIndoShortDate(date)} dimuat.`, 'info');
  }, [activeModule, applyDateToMountedForm, showToast]);

  const handleResumeFormDraft = useCallback((specificEntry?: OutletFormDraftEntry) => {
    const promptData = pendingFormDraftPromptRef.current;
    if (!promptData) return;
    const chosenEntry =
      specificEntry ||
      promptData.entries.find(e => e.date === promptData.activeDate) ||
      promptData.entries[0];
    if (chosenEntry) {
      handleResumeDraftEntry(chosenEntry);
    } else {
      setPendingFormDraftPrompt(null);
    }
  }, [handleResumeDraftEntry]);

  const handleDiscardDraftEntry = useCallback((entry: OutletFormDraftEntry) => {
    const { outletId, namaForm, date, formLabel } = entry;
    clearSubmittedFormDraft(outletId, namaForm, date);

    const remainingAll = collectOutletFormDraftEntries(outletId, filtersStartDateRef.current, true);
    const remainingForForm = remainingAll.filter(e => e.namaForm === namaForm);
    if (remainingAll.length === 0) {
      try {
        const emailKey = userEmailRef.current;
        if (emailKey) {
          safeStorage.removeItem(`PENDING_SYNC_GLOBAL_${emailKey}_${outletId}`);
          safeStorage.removeItem(`PENDING_SYNC_OUTLET_${emailKey}_${outletId}`);
          safeStorage.setItem(`HAS_PENDING_SYNC_${emailKey}_${outletId}`, 'false');
        }
        const outletDraftRaw = safeStorage.getItem(`BARN_OUTLET_DRAFT_${outletId}`);
        if (outletDraftRaw) {
          const parsed = JSON.parse(outletDraftRaw);
          if (parsed && typeof parsed === 'object') {
            safeStorage.setItem(`BARN_OUTLET_DRAFT_${outletId}`, JSON.stringify({ ...parsed, isPendingSync: false }));
          }
        }
      } catch {}
      setHasPendingSubmit(false);
    }

    if (pendingFormDraftPromptRef.current && pendingFormDraftPromptRef.current.namaForm === namaForm) {
      if (remainingForForm.length === 0) {
        setPendingFormDraftPrompt(null);
      } else {
        setPendingFormDraftPrompt(prev => (prev ? { ...prev, entries: remainingForForm } : null));
      }
    }
    setSubmitFailedPopup(null);
    isRestoringFormDraftRef.current = false;
    showToast(`Draft ${formLabel} tanggal ${formatIndoShortDate(date)} dihapus. Anda tetap bisa mengisi data di kolom input.`, 'info');
  }, [clearSubmittedFormDraft, showToast]);

  const handleDeleteFailedSubmitDraft = useCallback(() => {
    const popupInfo = submitFailedPopup;
    const outletId = selectedOutletRef.current;
    const targetForm = popupInfo?.targetForm || activeFormNameRef.current;
    const targetDate = popupInfo?.targetDate || null;

    // Close popup immediately so input columns are never blocked
    setSubmitFailedPopup(null);
    setPendingFormDraftPrompt(null);
    isRestoringFormDraftRef.current = false;
    if (draftCaptureTimeoutRef.current) {
      clearTimeout(draftCaptureTimeoutRef.current);
      draftCaptureTimeoutRef.current = null;
    }

    if (outletId) {
      if (targetForm) {
        if (targetDate) {
          clearSubmittedFormDraft(outletId, targetForm, targetDate);
        } else {
          safeStorage.removeItem(getFormDraftStorageKey(outletId, targetForm));
          const markers = readFailedSubmitMarkers(outletId);
          Object.keys(markers).forEach(sig => {
            if (sig.startsWith(`${targetForm}::`)) delete markers[sig];
          });
          writeFailedSubmitMarkers(outletId, markers);
          if (targetForm === ModuleType.SALES) {
            try {
              const salesPrefix = `BARN_SALES_FORM_DRAFT_${outletId}_`;
              for (let i = localStorage.length - 1; i >= 0; i--) {
                const k = localStorage.key(i);
                if (k && k.startsWith(salesPrefix)) {
                  localStorage.removeItem(k);
                }
              }
            } catch {}
          }
        }
      }

      const remaining = collectOutletFormDraftEntries(outletId, filtersStartDateRef.current, true);
      if (remaining.length === 0) {
        try {
          const emailKey = userEmailRef.current;
          if (emailKey) {
            safeStorage.removeItem(`PENDING_SYNC_GLOBAL_${emailKey}_${outletId}`);
            safeStorage.removeItem(`PENDING_SYNC_OUTLET_${emailKey}_${outletId}`);
            safeStorage.setItem(`HAS_PENDING_SYNC_${emailKey}_${outletId}`, 'false');
          }
          const outletDraftRaw = safeStorage.getItem(`BARN_OUTLET_DRAFT_${outletId}`);
          if (outletDraftRaw) {
            const parsed = JSON.parse(outletDraftRaw);
            if (parsed && typeof parsed === 'object') {
              safeStorage.setItem(`BARN_OUTLET_DRAFT_${outletId}`, JSON.stringify({ ...parsed, isPendingSync: false }));
            }
          }
        } catch {}
        userEditedKeysRef.current.clear();
        pendingSubmitFeatureRef.current = null;
        flushPendingSyncRef.current = null;
        setHasPendingSubmit(false);
      }
    }

    setDraftRevision(v => v + 1);
    showToast('Draft dihapus. Kolom penginputan siap untuk diisi ulang.', 'info');
  }, [submitFailedPopup, clearSubmittedFormDraft, showToast]);

  const handleDiscardFormDraft = useCallback(() => {
    const promptData = pendingFormDraftPromptRef.current;
    if (!promptData) return;
    const { outletId, namaForm, draft } = promptData;

    setPendingFormDraftPrompt(null);
    safeStorage.removeItem(getFormDraftStorageKey(outletId, namaForm));

    if (namaForm === ModuleType.SALES) {
      try {
        const salesPrefix = `BARN_SALES_FORM_DRAFT_${outletId}_`;
        for (let i = localStorage.length - 1; i >= 0; i--) {
          const k = localStorage.key(i);
          if (k && k.startsWith(salesPrefix)) {
            localStorage.removeItem(k);
          }
        }
      } catch {}
    }

    if (draft.globalPatch && typeof draft.globalPatch === 'object') {
      const keysToRevert = Object.keys(draft.globalPatch);
      keysToRevert.forEach(k => userEditedKeysRef.current.delete(k));
      setGlobalDataState(prev => {
        const next: any = { ...prev };
        keysToRevert.forEach(k => {
          if (lastSyncedGlobal.current[k] !== undefined) {
            try {
              next[k] = JSON.parse(lastSyncedGlobal.current[k]);
            } catch {}
          }
        });
        return next;
      });
    }

    if (draft.monthlyPatch && typeof draft.monthlyPatch === 'object') {
      const monthKeys = Object.keys(draft.monthlyPatch);
      setOutletMonthlyDataState(prev => {
        const next: Record<string, any> = { ...prev };
        monthKeys.forEach(mKey => {
          if (lastSyncedOutlet.current[mKey] !== undefined) {
            try {
              next[mKey] = JSON.parse(lastSyncedOutlet.current[mKey]);
            } catch {}
          }
        });
        return next;
      });
    }

    setDraftRevision(v => v + 1);
    showToast(`Draft ${promptData.formLabel} dibuang.`, 'info');
  }, [showToast]);

  const outletDraftEntries = useMemo(() => {
    if (!user.isLoggedIn || !user.selectedOutlet || isPublicView) return [];
    // Draft UI ONLY shows drafts that failed to save after Submit (never while typing)
    return collectOutletFormDraftEntries(user.selectedOutlet, filters.startDate, true);
  }, [user.isLoggedIn, user.selectedOutlet, isPublicView, filters.startDate, draftRevision]);

  const handleSubmitDraftEntry = useCallback(async (entry: OutletFormDraftEntry) => {
    if (entry.hasStatePatch || entry.source === 'universal') {
      // Ensure state contains any saved globalPatch/monthlyPatch before dispatching 1x Submit
      if (entry.globalPatch && isNonEmptyValue(entry.globalPatch)) {
        Object.keys(entry.globalPatch).forEach(k => userEditedKeysRef.current.add(k));
        setGlobalDataState(prev => mergeDraftIntoCloud(prev, entry.globalPatch, true));
      }
      if (entry.monthlyPatch && isNonEmptyValue(entry.monthlyPatch)) {
        setOutletMonthlyDataState(prev => mergeDraftIntoCloud(prev, entry.monthlyPatch, true));
      }

      if (entry.hasStatePatch) {
        setPendingFormDraftPrompt(null);
        window.dispatchEvent(
          new CustomEvent('appSubmitSyncFeature', {
            detail: {
              featureName: `${entry.formLabel} (${formatIndoShortDate(entry.date)})`,
              targetDate: entry.date,
              targetForm: entry.namaForm,
              timestamp: Date.now()
            }
          })
        );
        return;
      }
    }

    // If the draft only has raw DOM fields (not yet saved to feature state), load that date's form so user can submit cleanly
    handleResumeDraftEntry(entry);
    showToast(`Draft tanggal ${formatIndoShortDate(entry.date)} dibuka. Klik tombol Submit di form untuk mengirim ke Firebase.`, 'info');
  }, [handleResumeDraftEntry, showToast]);

  const getTodayStr = (): string => {
    const date = new Date();
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  };

  const getDailyCounts = useCallback((dataStore: any) => {
    const today = getTodayStr();
    let complaintCount = 0;
    let overtimeCount = 0;
    let attendanceCount = 0;
    let cpaCount = 0;
    let auditCount = 0;
    let leaveCount = 0;
    let revenueCount = 0;
    let gsiCount = 0;
    let googleReviewCount = 0;
    let targetCount = 0;
    let expenseCount = 0;

    if (dataStore) {
      if (dataStore.guestComplaints) {
        complaintCount = dataStore.guestComplaints.filter((c: any) => c.date === today).length;
      }
      if (dataStore.dailyOvertime?.[today]) {
        overtimeCount = dataStore.dailyOvertime[today].length;
      }
      if (dataStore.dailyAttendance?.[today]) {
        attendanceCount = dataStore.dailyAttendance[today].length;
      }
      if (dataStore.dailyCPA?.[today]) {
        cpaCount = dataStore.dailyCPA[today].length;
      }
      if (dataStore.dailyExternalAudit?.[today]) {
        auditCount = dataStore.dailyExternalAudit[today].length;
      }
      if (dataStore.leaveRecords) {
        leaveCount = dataStore.leaveRecords.filter((r: any) => r.date === today).length;
      }
      // New requested additions
      if (dataStore.sales?.dailyRecording?.[today]) {
        revenueCount = 1;
      }
      if (dataStore.dailyGSI?.[today]) {
        gsiCount = dataStore.dailyGSI[today].length;
      }
      if (dataStore.dailyGoogleReview?.[today]) {
        googleReviewCount = 1;
      }
      if (dataStore.dailyTargets?.[today] !== undefined) {
        targetCount = 1;
      }
      if (dataStore.expenses?.[today]) {
        expenseCount = 1;
      }
    }
    return (
      complaintCount +
      overtimeCount +
      attendanceCount +
      cpaCount +
      auditCount +
      leaveCount +
      revenueCount +
      gsiCount +
      googleReviewCount +
      targetCount +
      expenseCount
    );
  }, []);

  const setGlobalData = useCallback((updater: any) => {
    setGlobalDataState(prev => {
      const next = typeof updater === 'function' ? updater(prev) : { ...prev, ...updater };
      return next;
    });
  }, []);

  const setOutletMonthlyData = useCallback((updater: any) => {
    setOutletMonthlyDataState(prev => {
      const next = typeof updater === 'function' ? updater(prev) : { ...prev, ...updater };
      return next;
    });
  }, []);

  const persistSyncedHashes = useCallback(() => {}, []);

  // Synchronously serialize and persist state to localStorage to prevent data loss on refresh/crash
  useEffect(() => {
    if (!user.selectedOutlet || !isHydrated.current) return;
    try {
      safeStorage.setItem(`BARN_LOCAL_BACKUP_${user.selectedOutlet}`, JSON.stringify({
        globalData,
        outletMonthlyData,
        timestamp: Date.now()
      }));
    } catch (e) {
      // quota or storage unavailable
    }
  }, [globalData, outletMonthlyData, user.selectedOutlet]);

  const handleLogin = async (email: string, outlet: Outlet, redirectToDashboard: boolean = true) => {
    if (isLoggingOutRef.current) return;

    const cleanEmail = (email || '').trim().toLowerCase();
    const outletKey = outlet;
    const sessionKey = `${cleanEmail}::${outletKey}`;

    if (loginInFlightKeyRef.current === sessionKey) return;
    if (!redirectToDashboard && activeSessionKeyRef.current === sessionKey) return;

    loginInFlightKeyRef.current = sessionKey;
    isHydrated.current = false;
    setIsRefreshing(true);

    const nowMs = Date.now();
    lastActivityRef.current = nowMs;
    safeStorage.setItem('BARN_LAST_ACTIVITY_AT', String(nowMs));
    safeStorage.removeItem('BARN_INACTIVITY_LOGGED_OUT');

    if (redirectToDashboard) {
      setActiveModule(ModuleType.DASHBOARD);
      safeStorage.setItem('BARN_ACTIVE_MODULE', ModuleType.DASHBOARD);
    }

    let loginAborted = false;
    const withLockTimeout = <T,>(promise: Promise<T>, fallback: T, ms: number = 4000): Promise<T> =>
      Promise.race([
        promise.catch(() => fallback),
        new Promise<T>(resolve => setTimeout(() => resolve(fallback), ms))
      ]);

    try {
      // 1. Ensure Firebase authentication is initialized (non-blocking race)
      if (!auth.currentUser) {
        try {
          const { signInAnonymously } = await import('firebase/auth');
          await Promise.race([
            signInAnonymously(auth),
            new Promise(res => setTimeout(res, 2000))
          ]);
        } catch (authErr) {
          console.warn('[handleLogin] Auth anonymous notice:', authErr);
        }
      }

      // Enforce exclusive outlet lock: reject other users while this outlet is open
      const outletLockRes = await withLockTimeout(
        claimOutletLock(outletKey, cleanEmail),
        { allowed: true } as { allowed: boolean; lockedByEmail?: string; lockedOutlet?: string },
        4000
      );
      if (!outletLockRes.allowed) {
        loginAborted = true;
        activeSessionKeyRef.current = null;
        safeStorage.removeItem('BARN_USER_SESSION');
        safeStorage.removeItem('MANUAL_USER_EMAIL');
        safeStorage.removeItem('BARN_SELECTED_OUTLET');
        safeStorage.removeItem('BARN_LAST_ACTIVITY_AT');
        await signOut(auth).catch(() => {});
        setUser({ email: '', isLoggedIn: false, selectedOutlet: undefined });
        setIsPublicView(false);
        setIsRefreshing(false);
        showToast(
          `Outlet ${outletKey} sedang dibuka oleh ${outletLockRes.lockedByEmail || 'user lain'}. Akses ditolak sementara agar pengisian data tidak terganggu.`,
          'error'
        );
        return;
      }

      // Enforce single active user per email across all outlets/devices
      const lockRes = await withLockTimeout(
        claimEmailSessionLock(cleanEmail, outletKey),
        { allowed: true } as { allowed: boolean; activeOutlet?: string },
        4000
      );
      if (!lockRes.allowed) {
        loginAborted = true;
        activeSessionKeyRef.current = null;
        await releaseOutletLock(outletKey).catch(() => {});
        safeStorage.removeItem('BARN_USER_SESSION');
        safeStorage.removeItem('MANUAL_USER_EMAIL');
        safeStorage.removeItem('BARN_SELECTED_OUTLET');
        safeStorage.removeItem('BARN_LAST_ACTIVITY_AT');
        await signOut(auth).catch(() => {});
        setUser({ email: '', isLoggedIn: false, selectedOutlet: undefined });
        setIsPublicView(false);
        setIsRefreshing(false);
        showToast(
          `Email ${cleanEmail} sedang login di outlet ${lockRes.activeOutlet || 'lain'} dan tidak dapat digunakan login oleh user lain.`,
          'error'
        );
        return;
      }

      // Check for local instant backup & unsaved draft isolated per outletId
      const localBackupKey = `BARN_LOCAL_BACKUP_${outletKey}`;
      const outletDraftKey = `BARN_OUTLET_DRAFT_${outletKey}`;
      let localBackupData: any = null;
      const savedBackupStr = safeStorage.getItem(localBackupKey);
      if (savedBackupStr) {
        try {
          localBackupData = JSON.parse(savedBackupStr);
        } catch (e) {}
      }
      let outletDraftData: any = null;
      const savedDraftStr = safeStorage.getItem(outletDraftKey);
      if (savedDraftStr) {
        try {
          outletDraftData = JSON.parse(savedDraftStr);
        } catch (e) {}
      }

      // 2. Fetch authoritative user data & shared configs from Firestore server in parallel
      const [cloudDataRaw, sharedCfg] = await Promise.all([
        Promise.race([
          fetchUserData(cleanEmail, outletKey),
          new Promise<any>((resolve) => {
            setTimeout(() => {
              console.warn('[handleLogin] fetchUserData timeout, using local fallback');
              resolve(null);
            }, 10000);
          })
        ]),
        fetchSharedSystemConfigsFromServer(true).catch(() => ({}))
      ]);
      if ((sharedCfg as any)?.outlets?.length > 0) {
        setOutletConfigVersion(v => v + 1);
      }
      let cloudData: any = cloudDataRaw;

      // Only restore from saved local draft / localBackupData if remote cloudData is empty/unavailable
      const hasCloudContent = cloudData && typeof cloudData === 'object' && Object.keys(cloudData).length > 0;
      if (!hasCloudContent && (outletDraftData || localBackupData)) {
        const fallbackSource = outletDraftData || localBackupData;
        cloudData = {
          ...(fallbackSource.outletMonthlyData || {}),
          ...(fallbackSource.globalData || {})
        };
      }

      if (!cloudData || Object.keys(cloudData).length === 0) {
        cloudData = { ...INITIAL_STATE };
      }

      const cleanCloudSnapshot = cleanOutletDataOfDefaultLogistics(cloudData);
      const {
        staffList: sStaffList,
        leaveRecords: sLeaveRecords,
        dailyOvertime: sDailyOvertime,
        weeklyOvertime: sWeeklyOvertime,
        dailyAttendance: sDailyAttendance,
        dailyExternalAudit: sDailyExternalAudit,
        dailyCPA: sDailyCPA,
        dailyGSI: sDailyGSI,
        guestComplaints: sGuestComplaints,
        affiliateHistory: sAffiliateHistory,
        manpowerData: sManpowerData,
        customSuppliers: sCustomSuppliers,
        monthlyData: _sIgnoredMonthly,
        _updatedAtMs: sCloudUpdatedAtMs,
        _lastUpdated: sCloudLastUpdated,
        ...serverRest
      } = cleanCloudSnapshot;

      const activeMonthServerData = (serverRest && serverRest[filters.month]) || {};
      const serverGlobalBase: any = {
        staffList: (Array.isArray(sStaffList) && sStaffList.length > 0) ? sStaffList : (activeMonthServerData.staffList || INITIAL_STATE.staffList),
        leaveRecords: (Array.isArray(sLeaveRecords) && sLeaveRecords.length > 0) ? sLeaveRecords : (activeMonthServerData.leaveRecords || INITIAL_STATE.leaveRecords),
        dailyOvertime: { ...(sDailyOvertime || INITIAL_STATE.dailyOvertime), ...(activeMonthServerData.dailyOvertime || {}) },
        weeklyOvertime: { ...(sWeeklyOvertime || (INITIAL_STATE as any).weeklyOvertime || {}), ...(activeMonthServerData.weeklyOvertime || {}) },
        dailyAttendance: { ...(sDailyAttendance || INITIAL_STATE.dailyAttendance), ...(activeMonthServerData.dailyAttendance || {}) },
        dailyExternalAudit: { ...(sDailyExternalAudit || {}), ...(activeMonthServerData.dailyExternalAudit || {}) },
        dailyCPA: { ...(sDailyCPA || {}), ...(activeMonthServerData.dailyCPA || {}) },
        dailyGSI: { ...(sDailyGSI || INITIAL_STATE.dailyGSI || {}), ...(activeMonthServerData.dailyGSI || {}) },
        guestComplaints: sGuestComplaints || activeMonthServerData.guestComplaints || [],
        affiliateHistory: sAffiliateHistory || activeMonthServerData.affiliateHistory || [],
        manpowerData: { ...(sManpowerData || {}), ...(activeMonthServerData.manpowerData || {}) },
        customSuppliers: (sharedCfg as any)?.customSuppliers || sCustomSuppliers || getStoredCustomSuppliers()
      };

      const globalFieldsList = ['staffList', 'leaveRecords', 'dailyOvertime', 'weeklyOvertime', 'dailyAttendance', 'dailyExternalAudit', 'dailyCPA', 'dailyGSI', 'guestComplaints', 'affiliateHistory', 'manpowerData'];
      const nextGlobalHashes: Record<string, string> = {};
      globalFieldsList.forEach(field => {
        nextGlobalHashes[field] = JSON.stringify((serverGlobalBase as any)[field] ?? {});
      });

      const nextOutletHashes: Record<string, string> = {};
      Object.keys(serverRest || {}).forEach(monthKey => {
        const mNum = parseInt(monthKey, 10);
        if (isNaN(mNum) || mNum < 0 || mNum > 11) return;
        nextOutletHashes[monthKey] = JSON.stringify(serverRest[monthKey]);
      });

      // Always preserve & deep-merge local feature drafts per outletId across re-login
      // (never delete PENDING_SYNC or discard local drafts just because serverTimestamp >= client timestamp)
      let mergedData: any = { ...cleanCloudSnapshot };
      const cloudTsMs = Number(sCloudUpdatedAtMs || 0);
      const draftTsMs = Number(outletDraftData?.timestamp || 0);
      const isLocalDraftNewerThanCloud = cloudTsMs === 0 || draftTsMs > cloudTsMs;
      const hasPending = safeStorage.getItem(`HAS_PENDING_SYNC_${cleanEmail}_${outletKey}`) === 'true';
      const hasPendingDraftSync = Boolean(outletDraftData && outletDraftData.isPendingSync !== false);

      if (hasPending) {
        const pendingGlobalStr = safeStorage.getItem(`PENDING_SYNC_GLOBAL_${cleanEmail}_${outletKey}`);
        const pendingOutletStr = safeStorage.getItem(`PENDING_SYNC_OUTLET_${cleanEmail}_${outletKey}`);
        if (pendingGlobalStr || pendingOutletStr) {
          try {
            if (pendingGlobalStr) {
              const parsedGlobal = JSON.parse(pendingGlobalStr);
              if (parsedGlobal && typeof parsedGlobal === 'object') {
                Object.keys(parsedGlobal).forEach(fKey => {
                  mergedData[fKey] = mergeDraftIntoCloud(mergedData[fKey], parsedGlobal[fKey], true);
                });
              }
            }
            if (pendingOutletStr) {
              const parsedOutlet = JSON.parse(pendingOutletStr);
              if (parsedOutlet && typeof parsedOutlet === 'object') {
                Object.keys(parsedOutlet).forEach(mKey => {
                  mergedData[mKey] = mergeDraftIntoCloud(mergedData[mKey] || {}, parsedOutlet[mKey], true);
                });
              }
            }
          } catch (e) {
            console.error('[Offline Recovery] Error parsing pending sync data:', e);
          }
        }
      }

      if (outletDraftData && typeof outletDraftData === 'object') {
        const preferOutletDraft = Boolean(hasPendingDraftSync || isLocalDraftNewerThanCloud);
        if (outletDraftData.globalData && typeof outletDraftData.globalData === 'object') {
          Object.keys(outletDraftData.globalData).forEach(fKey => {
            mergedData[fKey] = mergeDraftIntoCloud(mergedData[fKey], outletDraftData.globalData[fKey], preferOutletDraft);
          });
        }
        if (outletDraftData.outletMonthlyData && typeof outletDraftData.outletMonthlyData === 'object') {
          Object.keys(outletDraftData.outletMonthlyData).forEach(mKey => {
            mergedData[mKey] = mergeDraftIntoCloud(mergedData[mKey] || {}, outletDraftData.outletMonthlyData[mKey], preferOutletDraft);
          });
        }
        // Keep BARN_OUTLET_DRAFT_${outletKey} persisted per outlet across login/logout/submit
        // so submitted & unsubmitted feature data stay available locally without retyping.
      } else if (!hasPending && localBackupData && typeof localBackupData === 'object') {
        if (localBackupData.globalData && typeof localBackupData.globalData === 'object') {
          Object.keys(localBackupData.globalData).forEach(fKey => {
            mergedData[fKey] = mergeDraftIntoCloud(mergedData[fKey], localBackupData.globalData[fKey], false);
          });
        }
        if (localBackupData.outletMonthlyData && typeof localBackupData.outletMonthlyData === 'object') {
          Object.keys(localBackupData.outletMonthlyData).forEach(mKey => {
            mergedData[mKey] = mergeDraftIntoCloud(mergedData[mKey] || {}, localBackupData.outletMonthlyData[mKey], false);
          });
        }
      }

      if (mergedData) {
        mergedData = cleanOutletDataOfDefaultLogistics(mergedData);

        if (mergedData.staffList) {
          const seen = new Set();
          mergedData.staffList = mergedData.staffList
            .sort(sortStaffList)
            .filter((s: any) => {
              if (seen.has(s.id)) return false;
              seen.add(s.id);
              return true;
            })
            .map((s: any) => {
              const { leaveEntitlement, ...rest } = s;
              return rest;
            });
        }

        const {
          staffList,
          leaveRecords,
          dailyOvertime,
          weeklyOvertime,
          dailyAttendance,
          dailyExternalAudit,
          dailyCPA,
          dailyGSI,
          guestComplaints,
          affiliateHistory,
          manpowerData,
          customSuppliers,
          monthlyData: _ignoredMonthly,
          _updatedAtMs: _ignoredTsMs,
          _lastUpdated: _ignoredLastUpd,
          ...rest
        } = mergedData;
        
        const hydratedGlobal: any = {
          staffList: staffList || INITIAL_STATE.staffList,
          leaveRecords: leaveRecords || INITIAL_STATE.leaveRecords,
          dailyOvertime: dailyOvertime || INITIAL_STATE.dailyOvertime,
          weeklyOvertime: weeklyOvertime || (INITIAL_STATE as any).weeklyOvertime || {},
          dailyAttendance: dailyAttendance || INITIAL_STATE.dailyAttendance,
          dailyExternalAudit: dailyExternalAudit || {},
          dailyCPA: dailyCPA || {},
          dailyGSI: dailyGSI || INITIAL_STATE.dailyGSI || {},
          guestComplaints: guestComplaints || [],
          affiliateHistory: affiliateHistory || [],
          manpowerData: manpowerData || {},
          customSuppliers: (sharedCfg as any)?.customSuppliers || customSuppliers || getStoredCustomSuppliers()
        };

        userEditedKeysRef.current.clear();
        pendingSubmitFeatureRef.current = null;
        lastSyncedGlobal.current = nextGlobalHashes;
        lastSyncedOutlet.current = nextOutletHashes;
        setGlobalDataState(hydratedGlobal);
        setOutletMonthlyData(rest || {});
        setAllOutletsData(prev => ({
          ...prev,
          [outletKey]: {
            ...(prev[outletKey] || {}),
            ...cleanCloudSnapshot,
            monthlyData: cleanCloudSnapshot.monthlyData || serverRest || {},
            isDeleted: false
          }
        }));
        setHasPendingSubmit(Boolean(hasPending || hasPendingDraftSync));
        setLastSyncInfo({
          at: sCloudLastUpdated || getSyncManifestSnapshot().lastSyncAt || new Date().toISOString(),
          by: (cleanCloudSnapshot as any).lastUpdatedBy || getSyncManifestSnapshot().lastUpdatedBy || cleanEmail,
          outlet: outletKey
        });
        isHydrated.current = true;
      }
    } catch (loginError) {
      console.warn('[handleLogin] Notice during login data hydration:', loginError);
    } finally {
      if (loginInFlightKeyRef.current === sessionKey) {
        loginInFlightKeyRef.current = null;
      }
      if (loginAborted || isLoggingOutRef.current) {
        setIsRefreshing(false);
        return;
      }
      isHydrated.current = true;
      activeSessionKeyRef.current = sessionKey;
      const loginTs = Date.now();
      lastActivityRef.current = loginTs;
      safeStorage.setItem('BARN_LAST_ACTIVITY_AT', String(loginTs));
      safeStorage.removeItem('BARN_INACTIVITY_LOGGED_OUT');

      setUser({ email: cleanEmail, isLoggedIn: true, selectedOutlet: outletKey });
      setIsPublicView(false);
      if (redirectToDashboard) {
        setActiveModule(ModuleType.DASHBOARD);
        safeStorage.setItem('BARN_ACTIVE_MODULE', ModuleType.DASHBOARD);
      }
      safeStorage.setItem('BARN_USER_SESSION', cleanEmail);
      safeStorage.setItem('MANUAL_USER_EMAIL', cleanEmail);
      safeStorage.setItem('BARN_SELECTED_OUTLET', outletKey);

      setSyncStatus('online');
      setIsRefreshing(false);
    }
  };

  const forceSync = useCallback(async (): Promise<boolean> => {
    if (!user.isLoggedIn || !user.selectedOutlet) return false;
    
    setSyncStatus('syncing');
    
    const globalToSync = {
      staffList: globalData.staffList,
      leaveRecords: globalData.leaveRecords,
      dailyOvertime: globalData.dailyOvertime,
      weeklyOvertime: globalData.weeklyOvertime,
      dailyAttendance: globalData.dailyAttendance,
      dailyExternalAudit: globalData.dailyExternalAudit,
      dailyCPA: globalData.dailyCPA,
      dailyGSI: (globalData as any).dailyGSI || {},
      guestComplaints: globalData.guestComplaints,
      affiliateHistory: globalData.affiliateHistory,
      manpowerData: globalData.manpowerData || {},
      customSuppliers: (globalData as any).customSuppliers || []
    };

    const oldGlobalData: any = {};
    const globalFields = ['staffList', 'leaveRecords', 'dailyOvertime', 'weeklyOvertime', 'dailyAttendance', 'dailyExternalAudit', 'dailyCPA', 'dailyGSI', 'guestComplaints', 'affiliateHistory', 'manpowerData'];
    globalFields.forEach(field => {
      if (lastSyncedGlobal.current[field]) {
        try {
          oldGlobalData[field] = JSON.parse(lastSyncedGlobal.current[field]);
        } catch (e) {
          oldGlobalData[field] = undefined;
        }
      }
    });

    const oldOutletData: Record<string, any> = {};
    Object.keys(lastSyncedOutlet.current).forEach(monthKey => {
      if (lastSyncedOutlet.current[monthKey]) {
        try {
          oldOutletData[monthKey] = JSON.parse(lastSyncedOutlet.current[monthKey]);
        } catch (e) {
          oldOutletData[monthKey] = undefined;
        }
      }
    });

    // Merge saved outlet draft and any unsubmitted per-date form patches so Submit / Submit Ulang always has complete data
    let effectiveGlobalData = globalData;
    let effectiveMonthlyData = outletMonthlyData;
    try {
      const savedDraftRaw = safeStorage.getItem(`BARN_OUTLET_DRAFT_${user.selectedOutlet}`);
      if (savedDraftRaw) {
        const parsedDraft = JSON.parse(savedDraftRaw);
        if (parsedDraft && typeof parsedDraft === 'object') {
          if (Object.keys(effectiveMonthlyData || {}).length === 0 && parsedDraft.outletMonthlyData) {
            effectiveMonthlyData = parsedDraft.outletMonthlyData;
          }
          if (parsedDraft.globalData && (!effectiveGlobalData?.staffList || effectiveGlobalData.staffList.length === 0)) {
            effectiveGlobalData = { ...parsedDraft.globalData, ...effectiveGlobalData };
          }
        }
      }
      const pendingDateDrafts = collectOutletFormDraftEntries(user.selectedOutlet, filtersStartDateRef.current, false);
      pendingDateDrafts.forEach(entry => {
        if (entry.globalPatch && isNonEmptyValue(entry.globalPatch)) {
          effectiveGlobalData = mergeDraftIntoCloud(effectiveGlobalData, entry.globalPatch, true);
        }
        if (entry.monthlyPatch && isNonEmptyValue(entry.monthlyPatch)) {
          effectiveMonthlyData = mergeDraftIntoCloud(effectiveMonthlyData, entry.monthlyPatch, true);
        }
      });
    } catch {}

    const curMonthData = effectiveMonthlyData[filters.month] || {};
    const oldCurMonthData = oldOutletData[filters.month] || {};
    const extraOutletGlobals: Record<string, any> = {};
    const editedKeys = Array.from<string>(userEditedKeysRef.current);
    const submitFeature = pendingSubmitFeatureRef.current;
    const featureKeys = [
      'staffList', 'leaveRecords', 'dailyOvertime', 'weeklyOvertime', 'dailyAttendance',
      'dailyExternalAudit', 'dailyCPA', 'dailyGSI', 'guestComplaints', 'affiliateHistory',
      'manpowerData', 'logisticItems', 'logisticBeginningStocks', 'dailyLogisticRecords',
      'peminjamanRecords', 'logisticPeriodPrices', 'monthlyCogsData', 'customSuppliers',
      'promoSettings', 'bankingPromos', 'dailyStrategy', 'dailyVoidBills',
      'dailyComplimentaryLedger', 'dailyCityLedger', 'dailyGasLedger',
      'dailyChemicalLedger', 'dailyCommodityLedger', 'dailyMainStoreLedger',
      'dailyMainKitchenLedger', 'dailyCashLedger', 'dailySukandaLedger',
      'dailyTgifLedger', 'dailySaungKubilLedger', 'dailyEverestLedger',
      'dailyIkigaiLedger', 'dailyPanfilaLedger', 'dailyKebunkuLedger',
      'dailyTargets', 'dailySales', 'dailyRecording', 'googleReview',
      'dailyGoogleReview', 'dailyQA', 'energyCost'
    ];
    featureKeys.forEach(k => {
      const val = curMonthData[k] !== undefined ? curMonthData[k] : (effectiveGlobalData as any)[k];
      if (val === undefined) return;
      const isGlobalDiff = globalFields.includes(k) && JSON.stringify((effectiveGlobalData as any)[k]) !== JSON.stringify(oldGlobalData[k]);
      const isMonthDiff = JSON.stringify(curMonthData[k]) !== JSON.stringify(oldCurMonthData[k]);
      const isUserEdited = userEditedKeysRef.current.has(k);
      if (isGlobalDiff || isMonthDiff || isUserEdited) {
        extraOutletGlobals[k] = val;
      }
    });

    // When user clicks Submit Ulang without new typing edits, include all populated featureKeys for re-sync
    const isResubmitAll = Object.keys(extraOutletGlobals).length === 0 && editedKeys.length === 0;
    if (isResubmitAll) {
      featureKeys.forEach(k => {
        const val = curMonthData[k] !== undefined ? curMonthData[k] : (effectiveGlobalData as any)[k];
        if (val === undefined || val === null) return;
        if (Array.isArray(val) && val.length === 0) return;
        if (typeof val === 'object' && !Array.isArray(val) && Object.keys(val).length === 0) return;
        extraOutletGlobals[k] = val;
      });
    }
    
    const triggerSubmitFailedModal = (featureLabel: string) => {
      const targetForm = activeFormNameRef.current;
      const targetDate = resolveActiveContainerDate(targetForm);
      saveUniversalFormDraftNow(undefined, undefined, targetDate, true, targetForm);
      const rawReason = getLastFirestoreWriteErrorReason();
      const quotaHit = isQuotaExceeded() || rawReason === 'quota';
      if (quotaHit) {
        setQuotaExceededState(true);
      }
      const resolvedReason: 'quota' | 'offline' | 'error' = quotaHit
        ? 'quota'
        : rawReason === 'offline' || (typeof navigator !== 'undefined' && navigator.onLine === false)
        ? 'offline'
        : 'error';
      setHasPendingSubmit(true);
      setSubmitFailedPopup({
        featureName: featureLabel,
        reason: resolvedReason,
        targetForm,
        targetDate
      });
    };

    const runForceSubmit = async (): Promise<boolean> => {
      if (submitInFlightPromiseRef.current) {
        return submitInFlightPromiseRef.current;
      }
      const p = (async () => {
        let oSuccess = false;
        try {
          oSuccess = await saveOutletData(
            user.email,
            user.selectedOutlet!,
            effectiveMonthlyData,
            oldOutletData,
            Object.keys(extraOutletGlobals).length > 0 ? extraOutletGlobals : undefined,
            true,
            {
              explicitNotifMessage: submitFeature ? `Menyimpan data ${submitFeature}` : undefined,
              changedFeatureKeys: editedKeys,
              skipNotification: !submitFeature && editedKeys.length === 0,
              forceResubmit: true
            }
          );
        } catch (err) {
          console.error('[SubmitSync] Sync error:', err);
        }

        if (oSuccess) {
          userEditedKeysRef.current.clear();
          pendingSubmitFeatureRef.current = null;
          resetQuotaExceeded();
          clearLastFirestoreWriteErrorReason();
          setQuotaExceededState(false);
          clearSubmittedFormDraft(user.selectedOutlet!, activeFormNameRef.current);
          try {
            const syncedEntries = collectOutletFormDraftEntries(user.selectedOutlet!, filtersStartDateRef.current, false);
            syncedEntries.forEach(entry => {
              if (entry.hasStatePatch || entry.submitFailed) {
                clearSubmittedFormDraft(user.selectedOutlet!, entry.namaForm, entry.date);
              }
            });
            writeFailedSubmitMarkers(user.selectedOutlet!, {});
          } catch {}
          globalFields.forEach(field => {
            lastSyncedGlobal.current[field] = JSON.stringify((effectiveGlobalData as any)[field]);
          });
          Object.keys(effectiveMonthlyData).forEach(monthKey => {
            lastSyncedOutlet.current[monthKey] = JSON.stringify(effectiveMonthlyData[monthKey]);
          });
          persistSyncedHashes();
          try {
            const emailKey = user.email!.toLowerCase();
            const outletKey = user.selectedOutlet!;
            const nowSavedMs = Date.now();
            // Keep submitted snapshot per outlet for offline reload, with isPendingSync: false (NOT a failed draft)
            safeStorage.setItem(`BARN_OUTLET_DRAFT_${outletKey}`, JSON.stringify({
              globalData: effectiveGlobalData,
              outletMonthlyData: effectiveMonthlyData,
              timestamp: nowSavedMs,
              submittedAt: nowSavedMs,
              isPendingSync: false
            }));
            safeStorage.removeItem(`PENDING_SYNC_GLOBAL_${emailKey}_${outletKey}`);
            safeStorage.removeItem(`PENDING_SYNC_OUTLET_${emailKey}_${outletKey}`);
            safeStorage.setItem(`HAS_PENDING_SYNC_${emailKey}_${outletKey}`, 'false');
            window.dispatchEvent(new CustomEvent('appOutletSaveSucceeded', { detail: { outlet: outletKey } }));
          } catch {}

          const nowIso = new Date().toISOString();
          const outletKeyForReport = user.selectedOutlet!;
          setAllOutletsData(prev => {
            const existingOutlet = prev[outletKeyForReport] || {};
            return {
              ...prev,
              [outletKeyForReport]: {
                ...existingOutlet,
                ...effectiveMonthlyData,
                ...effectiveGlobalData,
                monthlyData: {
                  ...(existingOutlet.monthlyData || {}),
                  ...effectiveMonthlyData
                },
                lastUpdatedBy: user.email,
                _lastUpdated: nowIso,
                _updatedAtMs: Date.now(),
                isDeleted: false
              }
            };
          });
          setHasPendingSubmit(false);
          setSyncStatus('online');
          setLastSyncInfo({
            at: nowIso,
            by: user.email,
            outlet: outletKeyForReport
          });
          return true;
        } else {
          setSyncStatus('error');
          return false;
        }
      })().finally(() => {
        submitInFlightPromiseRef.current = null;
      });
      submitInFlightPromiseRef.current = p;
      return p;
    };

    const ok = await runForceSubmit();
    if (ok) {
      setSubmitFailedPopup(null);
      clearSubmittedFormDraft(user.selectedOutlet!, activeFormNameRef.current);
      setHasPendingSubmit(false);
      showToast("Data berhasil disubmit & langsung update ke seluruh laporan!", "success");
    } else {
      triggerSubmitFailedModal(submitFeature || FORM_DISPLAY_NAMES[activeFormNameRef.current || ''] || 'Data Outlet');
    }
    return ok;
  }, [globalData, outletMonthlyData, filters.month, user.email, user.isLoggedIn, user.selectedOutlet, showToast, persistSyncedHashes, clearSubmittedFormDraft, saveUniversalFormDraftNow, resolveActiveContainerDate]);

  // Manual Submit & onSnapshot Sync trigger from any outlet feature (ONLY writes 1x on Submit)
  useEffect(() => {
    const handleSubmitSyncFeature = async (e: any) => {
      const featureName = e?.detail?.featureName || 'Fitur';
      const targetForm = e?.detail?.targetForm || activeFormNameRef.current;
      const targetDate = e?.detail?.targetDate || resolveActiveContainerDate(targetForm);
      const clearAllStateDrafts = Boolean(e?.detail?.clearAllStateDrafts);
      pendingSubmitFeatureRef.current = featureName;
      if (draftCaptureTimeoutRef.current) {
        clearTimeout(draftCaptureTimeoutRef.current);
        draftCaptureTimeoutRef.current = null;
      }
      // Allow explicit manual Submit to attempt live Firestore write & detect whether quota is exceeded
      resetQuotaExceeded();
      clearLastFirestoreWriteErrorReason();
      setQuotaExceededState(false);

      saveUniversalFormDraftNow(undefined, undefined, targetDate || undefined, false, targetForm);
      // Allow pending React setState updates from child onUpdate(...) to flush into flushPendingSyncRef
      await new Promise(resolve => setTimeout(resolve, 60));

      let ok = false;
      if (submitInFlightPromiseRef.current) {
        ok = await submitInFlightPromiseRef.current;
      } else if (!clearAllStateDrafts && flushPendingSyncRef.current) {
        ok = await flushPendingSyncRef.current();
      } else {
        ok = await forceSync();
      }

      if (ok) {
        setSubmitFailedPopup(null);
        resetQuotaExceeded();
        clearLastFirestoreWriteErrorReason();
        setQuotaExceededState(false);
        if (selectedOutletRef.current) {
          const allEntries = collectOutletFormDraftEntries(selectedOutletRef.current, filtersStartDateRef.current, false);
          allEntries.forEach(entry => {
            if (clearAllStateDrafts || entry.hasStatePatch || entry.submitFailed || (targetForm && entry.namaForm === targetForm)) {
              clearSubmittedFormDraft(selectedOutletRef.current, entry.namaForm, entry.date);
            }
          });
          if (targetForm) {
            clearSubmittedFormDraft(selectedOutletRef.current, targetForm, targetDate);
          }
          writeFailedSubmitMarkers(selectedOutletRef.current, {});
        }
        setHasPendingSubmit(false);
        setDraftRevision(v => v + 1);
        showToast(`Data ${featureName} berhasil disubmit & langsung update ke seluruh laporan!`, 'success');
      } else {
        setHasPendingSubmit(true);
        saveUniversalFormDraftNow(undefined, undefined, targetDate || undefined, true, targetForm);
        const rawReason = getLastFirestoreWriteErrorReason();
        const quotaHit = isQuotaExceeded() || rawReason === 'quota';
        if (quotaHit) {
          setQuotaExceededState(true);
        }
        const resolvedReason: 'quota' | 'offline' | 'error' = quotaHit
          ? 'quota'
          : rawReason === 'offline' || (typeof navigator !== 'undefined' && navigator.onLine === false)
          ? 'offline'
          : 'error';
        setSubmitFailedPopup({
          featureName,
          reason: resolvedReason,
          targetForm,
          targetDate
        });
        showToast(`Gagal Submit (${featureName}). Draft Tersimpan di perangkat.`, 'error');
      }
    };
    window.addEventListener('appSubmitSyncFeature', handleSubmitSyncFeature);
    return () => window.removeEventListener('appSubmitSyncFeature', handleSubmitSyncFeature);
  }, [forceSync, showToast, clearSubmittedFormDraft, saveUniversalFormDraftNow, resolveActiveContainerDate]);

  // Local draft cache & explicit Submit-only Firestore synchronization
  useEffect(() => {
    if (!user.isLoggedIn || !user.selectedOutlet) return;
    
    // Strict guard against overwriting cloud data with initial empty state during hydration
    if (!isHydrated.current) {
      return;
    }
    
    // 1. Identify which global fields changed
    const globalFields = ['staffList', 'leaveRecords', 'dailyOvertime', 'weeklyOvertime', 'dailyAttendance', 'dailyExternalAudit', 'dailyCPA', 'dailyGSI', 'guestComplaints', 'affiliateHistory', 'manpowerData'];
    const changedGlobalFields: Partial<any> = {};
    const newGlobalHashes: Record<string, string> = { ...lastSyncedGlobal.current };

    globalFields.forEach(field => {
      const currentVal = (globalData as any)[field];
      const currentHash = JSON.stringify(currentVal);
      if (currentHash !== lastSyncedGlobal.current[field]) {
        changedGlobalFields[field] = currentVal;
        newGlobalHashes[field] = currentHash;
      }
    });

    // 2. Identify which months changed
    const changedMonths: Record<string, any> = {};
    const newOutletHashes: Record<string, string> = { ...lastSyncedOutlet.current };

    Object.keys(outletMonthlyData).forEach(monthKey => {
      const mNum = parseInt(monthKey, 10);
      if (isNaN(mNum) || mNum < 0 || mNum > 11) return;
      const currentVal = outletMonthlyData[monthKey];
      const currentHash = JSON.stringify(currentVal);
      if (currentHash !== lastSyncedOutlet.current[monthKey]) {
        if (!currentVal || Object.keys(currentVal).length === 0) {
          if (lastSyncedOutlet.current[monthKey] && lastSyncedOutlet.current[monthKey] !== '{}') {
            console.warn(`[Sync Protection] Blocked accidental wiping of month ${monthKey}`);
            return;
          }
        }
        changedMonths[monthKey] = currentVal;
        newOutletHashes[monthKey] = currentHash;
      }
    });

    const globalChanged = Object.keys(changedGlobalFields).length > 0;
    const outletChanged = Object.keys(changedMonths).length > 0;

    if (!globalChanged && !outletChanged) {
      flushPendingSyncRef.current = null;
      setHasPendingSubmit(false);
      return;
    }

    // ALWAYS save draft to localStorage cache per outletId, but NEVER push to Firestore/reports until Submit!
    try {
      const emailKey = user.email!.toLowerCase();
      const outletKey = user.selectedOutlet!;
      safeStorage.setItem(`BARN_OUTLET_DRAFT_${outletKey}`, JSON.stringify({
        globalData,
        outletMonthlyData,
        timestamp: Date.now(),
        isPendingSync: true
      }));
      safeStorage.setItem(`PENDING_SYNC_GLOBAL_${emailKey}_${outletKey}`, JSON.stringify(globalData));
      safeStorage.setItem(`PENDING_SYNC_OUTLET_${emailKey}_${outletKey}`, JSON.stringify(outletMonthlyData));
      safeStorage.setItem(`HAS_PENDING_SYNC_${emailKey}_${outletKey}`, 'true');
    } catch (e) {
      console.error('[Offline Backup] Local save error:', e);
    }

    if (quotaExceededState) {
      setSyncStatus('error');
    }

    if (syncTimeout.current) clearTimeout(syncTimeout.current);
    
    const targetOutletId = user.selectedOutlet!;
    const performSync = async (forcePriority: boolean = false): Promise<boolean> => {
      if (submitInFlightPromiseRef.current) {
        return submitInFlightPromiseRef.current;
      }
      const p = (async () => {
        setSyncStatus('syncing');
        const oldOutletData: Record<string, any> = {};
        Object.keys(changedMonths).forEach(monthKey => {
          if (lastSyncedOutlet.current[monthKey]) {
            try {
              oldOutletData[monthKey] = JSON.parse(lastSyncedOutlet.current[monthKey]);
            } catch (e) {
              oldOutletData[monthKey] = undefined;
            }
          }
        });

        const extraPayloadToSync: Record<string, any> = globalChanged ? { ...changedGlobalFields } : {};
        const rootFeatureKeys = [
          'logisticItems', 'logisticBeginningStocks', 'dailyLogisticRecords',
          'peminjamanRecords', 'logisticPeriodPrices', 'monthlyCogsData', 'customSuppliers',
          'promoSettings', 'bankingPromos', 'dailyStrategy', 'dailyVoidBills',
          'dailyComplimentaryLedger', 'dailyCityLedger', 'dailyGasLedger',
          'dailyChemicalLedger', 'dailyCommodityLedger', 'dailyMainStoreLedger',
          'dailyMainKitchenLedger', 'dailyCashLedger', 'dailySukandaLedger',
          'dailyTgifLedger', 'dailySaungKubilLedger', 'dailyEverestLedger',
          'dailyIkigaiLedger', 'dailyPanfilaLedger', 'dailyKebunkuLedger',
          'dailyThirdPartyLedger', 'dailyBreakTime', 'dailyGuestSuppliesLedger',
          'dailyTargets', 'dailySales', 'dailyRecording', 'sales',
          'googleReview', 'dailyGoogleReview', 'dailyQA', 'energyCost'
        ];
        Object.entries(changedMonths).forEach(([mKey, mVal]) => {
          if (!mVal || typeof mVal !== 'object') return;
          const oldMVal = oldOutletData[mKey];
          rootFeatureKeys.forEach(rk => {
            if (mVal[rk] !== undefined && JSON.stringify(mVal[rk]) !== JSON.stringify(oldMVal?.[rk])) {
              extraPayloadToSync[rk] = mVal[rk];
            }
          });
        });

        const isPriority = Boolean(forcePriority || isPrioritySync.current);
        isPrioritySync.current = false;
        const editedKeys = Array.from<string>(userEditedKeysRef.current);
        const submitFeature = pendingSubmitFeatureRef.current;

        let oSuccess = false;
        try {
          oSuccess = await saveOutletData(
            user.email,
            targetOutletId,
            changedMonths,
            oldOutletData,
            Object.keys(extraPayloadToSync).length > 0 ? extraPayloadToSync : undefined,
            isPriority,
            {
              explicitNotifMessage: submitFeature ? `Menyimpan data ${submitFeature}` : undefined,
              changedFeatureKeys: editedKeys,
              skipNotification: !submitFeature && editedKeys.length === 0
            }
          );
        } catch (syncErr) {
          console.error(`[SubmitSync] Save failed for ${targetOutletId}:`, syncErr);
          oSuccess = false;
        }

        if (oSuccess) {
          editedKeys.forEach(k => userEditedKeysRef.current.delete(k));
          if (submitFeature && pendingSubmitFeatureRef.current === submitFeature) {
            pendingSubmitFeatureRef.current = null;
          }
          resetQuotaExceeded();
          clearLastFirestoreWriteErrorReason();
          setQuotaExceededState(false);
          clearSubmittedFormDraft(targetOutletId, activeFormNameRef.current);
          try {
            const syncedEntries = collectOutletFormDraftEntries(targetOutletId, filtersStartDateRef.current, false);
            syncedEntries.forEach(entry => {
              if (entry.hasStatePatch || entry.submitFailed) {
                clearSubmittedFormDraft(targetOutletId, entry.namaForm, entry.date);
              }
            });
            writeFailedSubmitMarkers(targetOutletId, {});
          } catch {}
          if (globalChanged) {
            Object.keys(changedGlobalFields).forEach(field => {
              lastSyncedGlobal.current[field] = JSON.stringify(changedGlobalFields[field]);
            });
          }
          if (outletChanged) {
            Object.keys(changedMonths).forEach(monthKey => {
              lastSyncedOutlet.current[monthKey] = JSON.stringify(changedMonths[monthKey]);
            });
          }
          if (flushPendingSyncRef.current === flushRunner) {
            flushPendingSyncRef.current = null;
          }
          const nowIso = new Date().toISOString();
          setAllOutletsData(prev => {
            const existingOutlet = prev[targetOutletId] || {};
            return {
              ...prev,
              [targetOutletId]: {
                ...existingOutlet,
                ...outletMonthlyData,
                ...(globalChanged ? changedGlobalFields : {}),
                monthlyData: {
                  ...(existingOutlet.monthlyData || {}),
                  ...outletMonthlyData
                },
                lastUpdatedBy: user.email,
                _lastUpdated: nowIso,
                _updatedAtMs: Date.now(),
                isDeleted: false
              }
            };
          });
          setHasPendingSubmit(false);
          setSyncStatus('online');
          setLastSyncInfo({
            at: nowIso,
            by: user.email,
            outlet: targetOutletId
          });
          persistSyncedHashes();
          
          // Mark draft as submitted and keep it persisted per outlet even after logout for instant Submit Ulang
          try {
            const emailKey = user.email!.toLowerCase();
            const nowSavedMs = Date.now();
            safeStorage.setItem(`BARN_OUTLET_DRAFT_${targetOutletId}`, JSON.stringify({
              globalData,
              outletMonthlyData,
              timestamp: nowSavedMs,
              submittedAt: nowSavedMs,
              isPendingSync: false
            }));
            safeStorage.removeItem(`PENDING_SYNC_GLOBAL_${emailKey}_${targetOutletId}`);
            safeStorage.removeItem(`PENDING_SYNC_OUTLET_${emailKey}_${targetOutletId}`);
            safeStorage.setItem(`HAS_PENDING_SYNC_${emailKey}_${targetOutletId}`, 'false');
            window.dispatchEvent(new CustomEvent('appOutletSaveSucceeded', { detail: { outlet: targetOutletId } }));
          } catch (e) {
            // Ignore
          }
          return true;
        } else {
          setSyncStatus('error');
          return false;
        }
      })().finally(() => {
        submitInFlightPromiseRef.current = null;
      });
      submitInFlightPromiseRef.current = p;
      return p;
    };

    const flushRunner = async (): Promise<boolean> => {
      if (syncTimeout.current) {
        clearTimeout(syncTimeout.current);
        syncTimeout.current = null;
      }
      return await performSync(true);
    };

    flushPendingSyncRef.current = flushRunner;

    // Strict Manual Submit Rule: ZERO auto-sync to Firestore here.
    // Sync runs ONLY 1x when user explicitly clicks Submit (handled via handleSubmitSyncFeature / forceSync).
    isPrioritySync.current = false;

    return () => {
      if (syncTimeout.current) clearTimeout(syncTimeout.current);
    };
  }, [globalData, outletMonthlyData, user.email, user.isLoggedIn, user.selectedOutlet, persistSyncedHashes, quotaExceededState]);

  // Immediately release outlet/email locks when closing the app or tab (do NOT auto-submit unsubmitted drafts)
  useEffect(() => {
    const triggerUnloadRelease = () => {
      if (!user.isLoggedIn) return;
      const now = Date.now();
      if (now - unloadReleasedAtRef.current < 1500) return;
      unloadReleasedAtRef.current = now;
      releaseLocksOnUnload(user.selectedOutlet, user.email);
    };

    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      triggerUnloadRelease();
      if (syncStatus === 'syncing') {
        e.preventDefault();
        e.returnValue = '';
      }
    };

    const handlePageHide = () => {
      triggerUnloadRelease();
    };

    const handlePageShow = (e: PageTransitionEvent) => {
      unloadReleasedAtRef.current = 0;
      if (e.persisted && user.isLoggedIn && user.selectedOutlet && user.email) {
        claimOutletLock(user.selectedOutlet, user.email).catch(() => {});
        claimEmailSessionLock(user.email, user.selectedOutlet).catch(() => {});
      }
    };

    const w = safeWindow.obj();
    if (w) {
      w.addEventListener('beforeunload', handleBeforeUnload);
      w.addEventListener('pagehide', handlePageHide);
      w.addEventListener('pageshow', handlePageShow);
      return () => {
        w.removeEventListener('beforeunload', handleBeforeUnload);
        w.removeEventListener('pagehide', handlePageHide);
        w.removeEventListener('pageshow', handlePageShow);
      };
    }
  }, [syncStatus, user.isLoggedIn, user.selectedOutlet, user.email]);

  // Lightweight connection & quota check (zero redundant Firestore reads to save quota)
  useEffect(() => {
    if (!user.isLoggedIn) return;
    
    const handleOnline = () => {
      setSyncStatus('online');
      setQuotaExceededState(isQuotaExceeded());
    };
    const handleOffline = () => {
      setSyncStatus('offline');
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    // Light ping only when local/server backend exists (0 wasted HTML fallback calls on Netlify/Vercel)
    const checkServerHealth = async () => {
      if (typeof window !== 'undefined' && !window.navigator.onLine) {
        setSyncStatus('offline');
        return;
      }
      if (!isBackendSyncAvailable()) {
        setSyncStatus('online');
        return;
      }
      const res = await fetchServerJson<{ status?: string }>('/api/health');
      if (res) {
        setSyncStatus('online');
      }
    };

    const interval = setInterval(checkServerHealth, 60000);
    checkServerHealth();
    
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      clearInterval(interval);
    };
  }, [user.isLoggedIn]);

  useEffect(() => {
    let monthIdx = parseInt(filters.month);
    let yearIdx = parseInt(filters.year);

    if (isNaN(monthIdx)) monthIdx = new Date().getMonth();
    if (isNaN(yearIdx)) yearIdx = new Date().getFullYear();

    const firstDay = new Date(yearIdx, monthIdx, 1);
    const lastDay = new Date(yearIdx, monthIdx + 1, 0);

    if (isNaN(firstDay.getTime()) || isNaN(lastDay.getTime())) return;
    
    const firstDayStr = toLocalDateStr(firstDay);
    const lastDayStr = toLocalDateStr(lastDay);
    const expectedMonthPrefix = `${yearIdx}-${String(monthIdx + 1).padStart(2, '0')}`;

    // Only update if dates are empty or outside the selected month/year to prevent jumping loop
    if (
      !filters.startDate || 
      !filters.endDate || 
      !filters.startDate.startsWith(expectedMonthPrefix)
    ) {
      setFilters(prev => ({
        ...prev,
        startDate: firstDayStr,
        endDate: lastDayStr
      }));
    }
  }, [filters.month, filters.year]);

  useEffect(() => {
    const handleFsChange = () => {
      setIsFullScreen(safeWindow.isFullscreen());
    };
    document.addEventListener('fullscreenchange', handleFsChange);
    document.addEventListener('webkitfullscreenchange', handleFsChange);
    document.addEventListener('mozfullscreenchange', handleFsChange);
    document.addEventListener('MSFullscreenChange', handleFsChange);
    return () => {
      document.removeEventListener('fullscreenchange', handleFsChange);
      document.removeEventListener('webkitfullscreenchange', handleFsChange);
      document.removeEventListener('mozfullscreenchange', handleFsChange);
      document.removeEventListener('MSFullscreenChange', handleFsChange);
    };
  }, []);

  const toggleFullScreen = () => {
    if (!safeWindow.isFullscreen()) {
      const res = safeWindow.requestFullscreen();
      if (res instanceof Promise) {
        res.then(() => setIsFullScreen(true)).catch((e) => console.error('[Full Screen] Request failed:', e));
      } else {
        setIsFullScreen(true);
      }
    } else {
      const res = safeWindow.exitFullscreen();
      if (res instanceof Promise) {
        res.then(() => setIsFullScreen(false)).catch((e) => console.error('[Full Screen] Exit failed:', e));
      } else {
        setIsFullScreen(false);
      }
    }
  };

  const restoreFullState = useCallback((fullData: any) => {
    const { staffList, leaveRecords, dailyOvertime, dailyAttendance, dailyExternalAudit, dailyCPA, guestComplaints, affiliateHistory, ...monthlyData } = fullData;
    setGlobalData({ 
      staffList: staffList || INITIAL_STATE.staffList, 
      leaveRecords: leaveRecords || INITIAL_STATE.leaveRecords,
      dailyOvertime: dailyOvertime || INITIAL_STATE.dailyOvertime,
      dailyAttendance: dailyAttendance || INITIAL_STATE.dailyAttendance,
      dailyExternalAudit: dailyExternalAudit || {},
      dailyCPA: dailyCPA || {},
      guestComplaints: guestComplaints || INITIAL_STATE.guestComplaints || [],
      affiliateHistory: affiliateHistory || []
    });
    setOutletMonthlyData(monthlyData);
    showToast("Data berhasil dipulihkan! Database telah diperbarui dengan versi cadangan.", "success");
  }, [showToast]);

  const updateCurrentData = useCallback((path: keyof AppState | Partial<AppState>, newValue?: any, priority: boolean = false, silent: boolean = false) => {
    const updates: Record<string, any> = typeof path === 'string' ? { [path]: newValue } : path;

    if (!silent) {
      Object.keys(updates).forEach(k => {
        if (updates[k] !== undefined) {
          userEditedKeysRef.current.add(k);
        }
      });
    }
    
    const globalPaths = ['staffList', 'leaveRecords', 'dailyOvertime', 'weeklyOvertime', 'manpowerData', 'dailyAttendance', 'dailyExternalAudit', 'dailyCPA', 'guestComplaints', 'affiliateHistory', 'dailyGSI'];
    const globalUpdates: any = {};
    const monthlyUpdates: any = {};

    Object.entries(updates).forEach(([p, v]) => {
      if (globalPaths.includes(p)) {
        if (p === 'staffList' && Array.isArray(v)) {
          globalUpdates[p] = [...v].sort(sortStaffList);
        } else {
          globalUpdates[p] = v;
        }
        monthlyUpdates[p] = globalUpdates[p];
      } else {
        monthlyUpdates[p] = v;
      }
    });

    if (Object.keys(globalUpdates).length > 0) {
      setGlobalData(prev => ({ ...prev, ...globalUpdates }));
    }

    if (Object.keys(monthlyUpdates).length > 0) {
      setOutletMonthlyData(prev => {
        const monthKey = filters.month;
        const currentMonthBase = prev[monthKey] || INITIAL_STATE;

        // Synchronize dailyRecording and sales.dailyRecording
        if (monthlyUpdates.sales) {
          const sDaily = monthlyUpdates.sales.dailyRecording || (monthlyUpdates.sales as any).sales?.dailyRecording;
          if (sDaily) {
            monthlyUpdates.dailyRecording = {
              ...(currentMonthBase.dailyRecording || {}),
              ...sDaily
            };
            monthlyUpdates.sales = {
              ...monthlyUpdates.sales,
              dailyRecording: monthlyUpdates.dailyRecording
            };
          }
        } else if (monthlyUpdates.dailyRecording) {
          monthlyUpdates.sales = {
            ...(currentMonthBase.sales || {}),
            dailyRecording: {
              ...((currentMonthBase.sales && currentMonthBase.sales.dailyRecording) || {}),
              ...monthlyUpdates.dailyRecording
            }
          };
        }

        // Also ensure that if dates belong to specific month indices, those months in prev are also updated
        const targetMonthsToUpdate: Record<string, Record<string, any>> = {};
        if (monthlyUpdates.dailyRecording) {
          Object.entries(monthlyUpdates.dailyRecording).forEach(([dStr, rec]) => {
            const parts = dStr.split('-');
            if (parts.length >= 2) {
              const mIdx = parseInt(parts[1], 10) - 1;
              if (!isNaN(mIdx) && mIdx >= 0 && mIdx < 12) {
                const mKey = mIdx.toString();
                if (!targetMonthsToUpdate[mKey]) targetMonthsToUpdate[mKey] = {};
                targetMonthsToUpdate[mKey][dStr] = rec;
              }
            }
          });
        }

        const nextMonths: Record<string, any> = {
          ...prev,
          [monthKey]: { ...currentMonthBase, ...monthlyUpdates }
        };

        Object.entries(targetMonthsToUpdate).forEach(([tMKey, entries]) => {
          if (tMKey !== monthKey) {
            const tBase = nextMonths[tMKey] || INITIAL_STATE;
            const updatedTDailyRec = {
              ...(tBase.dailyRecording || {}),
              ...entries
            };
            nextMonths[tMKey] = {
              ...tBase,
              dailyRecording: updatedTDailyRec,
              sales: {
                ...(tBase.sales || {}),
                dailyRecording: updatedTDailyRec
              }
            };
          }
        });

        return nextMonths;
      });
    }

    if (!silent && (Object.keys(globalUpdates).length > 0 || Object.keys(monthlyUpdates).length > 0)) {
      saveUniversalFormDraftNow(
        Object.keys(globalUpdates).length > 0 ? globalUpdates : undefined,
        Object.keys(monthlyUpdates).length > 0 ? { [filters.month]: monthlyUpdates } : undefined
      );
    }
  }, [filters.month, saveUniversalFormDraftNow]);

  const updateFullState = useCallback((updater: any, arg2?: any, arg3?: boolean) => {
    const priority = arg2 === true || arg3 === true;
    const currentState = dataRef.current;
    const newState = typeof updater === 'function' 
      ? updater(currentState) 
      : (typeof updater === 'string' ? { ...currentState, [updater]: arg2 } : { ...currentState, ...updater });

    Object.keys(newState || {}).forEach(k => {
      if (newState[k] !== (currentState as any)?.[k] && newState[k] !== undefined) {
        userEditedKeysRef.current.add(k);
      }
    });

    const { staffList, leaveRecords, dailyOvertime, weeklyOvertime, manpowerData, dailyAttendance, dailyExternalAudit, dailyCPA, dailyGSI, guestComplaints, affiliateHistory, ...rest } = newState;
    
    const globalUpdates: any = {};
    if (staffList !== undefined) globalUpdates.staffList = Array.isArray(staffList) ? [...staffList].sort(sortStaffList) : [];
    if (leaveRecords !== undefined) globalUpdates.leaveRecords = leaveRecords;
    if (dailyOvertime !== undefined) globalUpdates.dailyOvertime = dailyOvertime;
    if (weeklyOvertime !== undefined) globalUpdates.weeklyOvertime = weeklyOvertime;
    if (manpowerData !== undefined) globalUpdates.manpowerData = manpowerData;
    if (dailyAttendance !== undefined) globalUpdates.dailyAttendance = dailyAttendance;
    if (dailyExternalAudit !== undefined) globalUpdates.dailyExternalAudit = dailyExternalAudit;
    if (dailyCPA !== undefined) globalUpdates.dailyCPA = dailyCPA;
    if (dailyGSI !== undefined) globalUpdates.dailyGSI = dailyGSI;
    if (guestComplaints !== undefined) globalUpdates.guestComplaints = guestComplaints;
    if (affiliateHistory !== undefined) globalUpdates.affiliateHistory = affiliateHistory;

    if (Object.keys(globalUpdates).length > 0) {
      setGlobalData(prev => ({ ...prev, ...globalUpdates }));
    }
    
    setOutletMonthlyData(prev => {
      const monthKey = filters.month;
      const currentMonthBase = prev[monthKey] || {};
      const nextMonthData = {
        ...INITIAL_STATE,
        ...currentMonthBase,
        ...rest
      };

      const next: Record<string, any> = {
        ...prev,
        [monthKey]: nextMonthData
      };

      // If expenses or daily ledgers are updated for dates in other months, sync to those target months as well
      const expenseKeys = [
        'expenses',
        'dailyNonCommodityLedger',
        'dailyCommodityLedger',
        'dailyMaintenanceLedger',
        'dailyAssetLedger',
        'dailyCasualLedger',
        'dailyAtkLedger',
        'dailyCashLedger',
        'dailyThirdPartyLedger',
        'dailyGasLedger'
      ];
      expenseKeys.forEach(ek => {
        if (rest[ek] && typeof rest[ek] === 'object') {
          const map = rest[ek];
          Object.keys(map).forEach(dateStr => {
            if (dateStr && dateStr.includes('-')) {
              const parts = dateStr.split('-');
              if (parts.length >= 2) {
                const targetM = (parseInt(parts[1], 10) - 1).toString();
                if (targetM !== monthKey && !isNaN(parseInt(targetM, 10)) && parseInt(targetM, 10) >= 0 && parseInt(targetM, 10) <= 11) {
                  const targetBase = next[targetM] || INITIAL_STATE;
                  const currentSubMap = targetBase[ek] || {};
                  next[targetM] = {
                    ...targetBase,
                    [ek]: {
                      ...currentSubMap,
                      [dateStr]: map[dateStr]
                    }
                  };
                }
              }
            }
          });
        }
      });

      return next;
    });

    const changedGlobalPatch: Record<string, any> = {};
    Object.keys(globalUpdates).forEach(k => {
      if (globalUpdates[k] !== (currentState as any)?.[k]) {
        changedGlobalPatch[k] = globalUpdates[k];
      }
    });
    const changedRestPatch: Record<string, any> = {};
    Object.keys(rest).forEach(k => {
      if (rest[k] !== (currentState as any)?.[k] && rest[k] !== undefined) {
        changedRestPatch[k] = rest[k];
      }
    });
    if (Object.keys(changedGlobalPatch).length > 0 || Object.keys(changedRestPatch).length > 0) {
      saveUniversalFormDraftNow(
        Object.keys(changedGlobalPatch).length > 0 ? changedGlobalPatch : undefined,
        Object.keys(changedRestPatch).length > 0 ? { [filters.month]: changedRestPatch } : undefined
      );
    }
  }, [filters.month, saveUniversalFormDraftNow]);

  const toggleAdminMode = () => {
    setIsAdmin(!isAdmin);
    if (!isAdmin) {
       setActiveModule(ModuleType.ADMIN);
    } else {
       setActiveModule(ModuleType.DASHBOARD);
    }
  };

  const handleLogout = useCallback(async (reason: 'manual' | 'inactivity' = 'manual') => {
    if (isLoggingOutRef.current) return;
    isLoggingOutRef.current = true;
    try {
      const emailToRelease =
        user.email ||
        safeStorage.getItem('BARN_USER_SESSION') ||
        safeStorage.getItem('MANUAL_USER_EMAIL') ||
        '';
      const outletToRelease =
        user.selectedOutlet ||
        safeStorage.getItem('BARN_SELECTED_OUTLET') ||
        '';

      if (submitInFlightPromiseRef.current) {
        await Promise.race([
          submitInFlightPromiseRef.current.catch(() => {}),
          new Promise(resolve => setTimeout(resolve, 1500))
        ]);
      }

      await Promise.race([
        Promise.all([
          outletToRelease ? releaseOutletLock(outletToRelease).catch(() => {}) : Promise.resolve(),
          emailToRelease ? releaseEmailSessionLock(emailToRelease).catch(() => {}) : Promise.resolve()
        ]),
        new Promise(resolve => setTimeout(resolve, 900))
      ]);

      // 1. Complete Firebase sign-out first (with short timeout) so LoginModule does not see stale auth.currentUser
      await Promise.race([
        signOut(auth).catch(() => {}),
        new Promise(resolve => setTimeout(resolve, 600))
      ]);

      // 2. Wipe all user session tokens & chosen outlet from storage
      safeStorage.removeItem('BARN_USER_SESSION');
      safeStorage.removeItem('MANUAL_USER_EMAIL');
      safeStorage.removeItem('BARN_SELECTED_OUTLET');
      safeStorage.removeItem('BARN_LAST_ACTIVITY_AT');
      safeStorage.removeItem('BARN_ACTIVE_MODULE');
      if (reason === 'inactivity') {
        safeStorage.setItem('BARN_INACTIVITY_LOGGED_OUT', 'true');
      } else {
        safeStorage.removeItem('BARN_INACTIVITY_LOGGED_OUT');
      }

      // 3. Reset state so LoginModule renders cleanly
      activeSessionKeyRef.current = null;
      loginInFlightKeyRef.current = null;
      userEditedKeysRef.current.clear();
      pendingSubmitFeatureRef.current = null;
      setHasPendingSubmit(false);
      setIsPublicView(false);
      setUser({ email: '', isLoggedIn: false, selectedOutlet: undefined });
      setIsAdmin(false);
      setActiveModule(ModuleType.DASHBOARD);

      if (reason === 'inactivity') {
        showToast('Sesi berakhir otomatis karena tidak ada aktivitas selama 10 menit. Silakan login kembali dengan email.', 'info');
      }
    } catch (error) {
      console.error("Logout failed:", error);
    } finally {
      // Keep guard active briefly to ignore any trailing auth state events
      setTimeout(() => {
        isLoggingOutRef.current = false;
      }, 800);
    }
  }, [user.email, user.selectedOutlet, showToast]);

  // Auto-logout if there is no user activity for 10 minutes + refresh session lock only on real activity
  useEffect(() => {
    if (!user.isLoggedIn) return;

    const initialNow = Date.now();
    lastActivityRef.current = initialNow;
    safeStorage.setItem('BARN_LAST_ACTIVITY_AT', String(initialNow));
    let lastStoragePersist = initialNow;
    let lastLockHeartbeat = initialNow;

    const checkInactivity = (): boolean => {
      if (isLoggingOutRef.current) return true;
      const storedTs = safeStorage.getItem('BARN_LAST_ACTIVITY_AT');
      const parsedStored = storedTs ? parseInt(storedTs, 10) : 0;
      const effectiveLast = parsedStored > 0
        ? Math.max(lastActivityRef.current, parsedStored)
        : lastActivityRef.current;

      if (Date.now() - effectiveLast >= INACTIVITY_TIMEOUT_MS) {
        handleLogout('inactivity');
        return true;
      }
      return false;
    };

    const recordActivity = () => {
      if (checkInactivity()) return;
      const now = Date.now();
      lastActivityRef.current = now;
      if (now - lastStoragePersist >= 5000) {
        lastStoragePersist = now;
        safeStorage.setItem('BARN_LAST_ACTIVITY_AT', String(now));
      }
      if (user.email && now - lastLockHeartbeat >= 120000) {
        lastLockHeartbeat = now;
        refreshEmailSessionLock(user.email, user.selectedOutlet || 'OUTLET', now).catch(() => {});
        if (user.selectedOutlet) {
          refreshOutletLock(user.selectedOutlet, user.email, now).catch(() => {});
        }
      }
    };

    const handleVisibilityOrFocus = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      checkInactivity();
    };

    const events: (keyof WindowEventMap)[] = [
      'mousemove',
      'mousedown',
      'keydown',
      'touchstart',
      'touchmove',
      'scroll',
      'click',
      'wheel',
      'input'
    ];

    events.forEach(evt => {
      window.addEventListener(evt, recordActivity, { passive: true, capture: true });
    });
    window.addEventListener('focus', handleVisibilityOrFocus);
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);

    const intervalId = setInterval(() => {
      checkInactivity();
    }, 5000);

    return () => {
      events.forEach(evt => {
        window.removeEventListener(evt, recordActivity, true);
      });
      window.removeEventListener('focus', handleVisibilityOrFocus);
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      clearInterval(intervalId);
    };
  }, [user.isLoggedIn, user.email, user.selectedOutlet, handleLogout]);

  const handleShare = () => {
    const currentOrigin = safeWindow.obj()?.location?.origin;
    const sharedUrl = (currentOrigin && currentOrigin.startsWith('http'))
      ? currentOrigin
      : "https://ais-pre-hw575cvbfiwclx63dkmzec-57088962471.asia-east1.run.app";
    safeClipboard.writeText(sharedUrl).then(success => {
      if (success) {
        showToast("URL Aplikasi telah disalin! Semua link (Netlify, Vercel, Cloud) terhubung ke Firebase yang sama.", "success");
      } else {
        showToast("Gagal menyalin URL. Silakan salin manual dari address bar.", "error");
      }
    });
  };

  const loadPublicData = async () => {
    setIsRefreshing(true);
    let cloudData = await fetchUserData('public@dashboard.com', 'SH THE BARN');

    if (cloudData) {
      const { staffList, ...rest } = cloudData;
      if (staffList) setGlobalDataState(prev => ({ ...prev, staffList }));
      setOutletMonthlyData(rest);
    }
    setIsRefreshing(false);
  };

  useEffect(() => {
    if (isPublicView && !user.isLoggedIn) {
      loadPublicData();
    }
  }, [isPublicView]);

  useEffect(() => {
    if (!isAuthReady) return;
    // Direct onSnapshot on dashboards collection handles Regional/REKAPAN/Public/ALL report modes without extra getDocs reads
    const needsAllOutlets = isPublicView || (user.isLoggedIn && (!user.selectedOutlet || user.selectedOutlet === 'ALL'));
    if (!needsAllOutlets) {
      setIsAllOutletsLoading(false);
    }
  }, [isAuthReady, user.isLoggedIn, user.selectedOutlet, isPublicView]);

  const handleRefreshRegional = useCallback(async () => {
    setIsAllOutletsLoading(true);
    try {
      const fresh = await fetchAllOutletsData();
      if (fresh && Object.keys(fresh).length > 0) {
        setAllOutletsData(prev => ({ ...prev, ...fresh }));
        setLastSyncInfo(prev => ({ ...prev, at: new Date().toISOString() }));
        showToast("Data seluruh outlet berhasil disinkronkan dari server!", "success");
      }
    } catch (err) {
      console.error("Refresh regional error:", err);
      showToast("Gagal menyegarkan data seluruh outlet.", "error");
    } finally {
      setIsAllOutletsLoading(false);
    }
  }, [showToast]);

  const salesFilters = useMemo(() => ({ ...filters, outlet: user.selectedOutlet }), [filters, user.selectedOutlet]);

  const handleSalesUpdate = useCallback((v: any, p?: boolean, silent?: boolean) => {
    const dailyRec = v.dailyRecording || (v.sales && v.sales.dailyRecording);
    updateCurrentData({
      sales: v,
      dailyRecording: dailyRec
    }, undefined, p !== undefined ? p : false, Boolean(silent));
    try {
      window.dispatchEvent(new CustomEvent('dailyRevenueUpdated', { detail: { sales: v } }));
      window.dispatchEvent(new CustomEvent('appSalesUpdated', { detail: { sales: v } }));
    } catch (e) {}
  }, [updateCurrentData]);

  if (!isAuthReady) {
    return (
      <div className="min-h-screen bg-slate-900 flex items-center justify-center">
        <div className="w-16 h-16 border-4 border-purple-500/20 border-t-purple-500 rounded-full animate-spin"></div>
      </div>
    );
  }

  if (!user.isLoggedIn && !isPublicView) {
    return (
      <LoginModule 
        onLogin={(email, outlet) => handleLogin(email, outlet, true)} 
        onPublicView={(type) => {
          setIsPublicView(true);
          const targetModule = type || ModuleType.REGIONAL_REPORT;
          setActiveModule(targetModule);
          setActiveRMTab('OVERVIEW');
        }}
        isFullScreen={isFullScreen} 
        onToggleFS={toggleFullScreen} 
        showToast={showToast} 
      />
    );
  }

  const safeStaffList = Array.isArray(currentData.staffList) ? currentData.staffList : [];
  void safeStaffList;

  const handleModuleSelect = (module: ModuleType, tab?: any) => {

    if (tab === 'REKAPAN_PATTY_CASH') {
      setActiveModule(ModuleType.REGIONAL_REPORT);
      setActiveRMTab('PATTY_CASH_EXPENSE');
      return;
    }
    if (tab === 'REKAPAN_OVERTIME') {
      setActiveModule(ModuleType.REGIONAL_REPORT);
      setActiveRMTab('REKAPAN_OVERTIME');
      return;
    }
    if (tab === 'REKAPAN_LOGISTIK') {
      setActiveModule(ModuleType.REGIONAL_REPORT);
      setActiveRMTab('REKAPAN_LOGISTIK');
      return;
    }
    if (tab === 'THIRD_PARTY_GAS' || tab === 'REKAPAN_DISCOUNT') {
      setActiveModule(ModuleType.REGIONAL_REPORT);
      setActiveRMTab('THIRD_PARTY_GAS');
      return;
    }

    setActiveModule(module);
    if (module === ModuleType.REGIONAL_REPORT) {
      if (tab) {
        setActiveRMTab(tab);
      } else {
        setActiveRMTab('OVERVIEW');
      }
    }
    if (module === ModuleType.DASHBOARD && !user.isLoggedIn) {
      setIsPublicView(false);
    }
  };

  const renderModule = () => {
    const moduleContent = (() => {
      switch (activeModule) {
        case ModuleType.DASHBOARD:
          return (
            <Dashboard 
              onSelect={handleModuleSelect} 
              isAdmin={isAdmin} 
              onToggleFS={toggleFullScreen} 
              onOpenLogisticsInput={() => setShowLogisticsInputModal(true)}
              selectedOutlet={user.selectedOutlet}
            />
          );
        case ModuleType.SALES:
          return <SalesModule 
            data={currentData.sales} 
            dailyTargets={currentData.dailyTargets} 
            filters={salesFilters}
            onUpdate={handleSalesUpdate} 
            showToast={showToast} 
            dailyCustomerSat={currentData.dailyCustomerSat || EMPTY_CUSTOMER_SAT_MAP}
          />;
        case ModuleType.WEEKLY_OVERTIME:
          return <WeeklyOvertimeInputModule
            data={currentData}
            allMonthlyData={outletMonthlyData}
            onUpdate={updateCurrentData}
            selectedOutlet={user.selectedOutlet}
            isRegionalView={user.role === 'REGIONAL_MANAGER'}
            filters={filters}
            showToast={showToast}
            onNavigateToDailyOvertime={() => setActiveModule(ModuleType.OVERTIME)}
          />;
        case ModuleType.COGS:
          return <CogsModule 
            data={currentData} 
            selectedDate={filters.startDate}
            selectedOutlet={user.selectedOutlet!}
            onUpdate={updateFullState}
            showToast={showToast}
            allMonthlyData={outletMonthlyData}
            filterMonth={filters.month?.toString()}
            filterYear={filters.year?.toString()}
          />;
        case ModuleType.PATTY_CASH_EXPENSE:
          return <PattyCashExpenseModule
            data={currentData}
            allMonthlyData={outletMonthlyData}
            selectedOutlet={user.selectedOutlet!}
            filters={filters}
            showToast={showToast}
            isRegionalView={false}
            onUpdate={updateFullState}
          />;
        case ModuleType.ENERGY_COST:
          return <EnergyCostModule
            data={currentData}
            allMonthlyData={outletMonthlyData}
            selectedOutlet={user.selectedOutlet!}
            filters={filters}
            showToast={showToast}
            isRegionalView={false}
            onUpdate={updateFullState}
          />;
        case ModuleType.CHEMICAL:
          return <ChemicalExpenseModule
            data={currentData}
            allMonthlyData={outletMonthlyData}
            selectedOutlet={user.selectedOutlet!}
            filters={filters}
            showToast={showToast}
            isRegionalView={false}
            onUpdate={updateFullState}
          />;
        case ModuleType.MAIN_STORE_KITCHEN:
          return <MainStoreKitchenModule
            data={currentData}
            allMonthlyData={outletMonthlyData}
            selectedOutlet={user.selectedOutlet!}
            filters={filters}
            showToast={showToast}
            isRegionalView={false}
            onUpdate={updateFullState}
          />;
        case ModuleType.SUPPLIER_EXPENSE:
          return <SupplierExpenseModule
            data={currentData}
            allMonthlyData={outletMonthlyData}
            selectedOutlet={user.selectedOutlet!}
            filters={filters}
            showToast={showToast}
            isRegionalView={false}
            onUpdate={updateFullState}
            onNavigateToCogs={() => {
              setActiveModule(ModuleType.COGS);
            }}
          />;
        case ModuleType.CITY_LEDGER:
          return <CityLedgerModule
            data={currentData}
            allMonthlyData={outletMonthlyData}
            selectedOutlet={user.selectedOutlet!}
            filters={filters}
            showToast={showToast}
            isRegionalView={false}
            onUpdate={updateFullState}
          />;
        case ModuleType.GUEST_SATISFACTION:
          return <GuestSatisfactionModule
            data={currentData}
            allMonthlyData={outletMonthlyData}
            selectedOutlet={user.selectedOutlet!}
            filters={filters}
            showToast={showToast}
            isRegionalView={false}
            onUpdate={updateFullState}
          />;
        case ModuleType.COMPLIMENTARY:
          return <ComplimentaryModule
            data={currentData}
            allMonthlyData={outletMonthlyData}
            selectedOutlet={user.selectedOutlet!}
            filters={filters}
            showToast={showToast}
            isRegionalView={false}
            onUpdate={updateFullState}
          />;
        case ModuleType.RECEIVING_SHEET:
          return <ReceivingSheetModule 
            data={currentData} 
            onUpdate={updateFullState} 
            showToast={showToast} 
            allMonthlyData={outletMonthlyData}
            filters={filters}
            selectedOutlet={user.selectedOutlet!}
          />;
        case ModuleType.REKAPAN:
          return <ReportingModule data={submittedCurrentData} filters={filters} selectedOutlet={user.selectedOutlet!} allMonthlyData={submittedMonthlyData} />;
        case ModuleType.OVERTIME:
          return <OvertimeModule 
            data={currentData} 
            onUpdate={updateFullState} 
            selectedDate={filters.startDate}
            selectedOutlet={user.selectedOutlet}
            filterMonth={filters.month}
            filterYear={filters.year}
          />;
        case ModuleType.LOGISTICS:
          return <LogisticsModule 
            data={currentData} 
            onUpdate={updateFullState} 
            selectedDate={filters.startDate}
            selectedOutlet={user.selectedOutlet}
            showToast={showToast}
            filterMonth={filters.month}
            filterYear={filters.year}
          />;
        case ModuleType.EXTERNAL_AUDIT:
          return <ThirdPartyGasModule 
            data={currentData}
            allMonthlyData={outletMonthlyData}
            filters={filters}
            selectedOutlet={user.selectedOutlet!}
            isRegionalView={false}
            onUpdate={updateCurrentData}
            showToast={showToast}
          />;
        case ModuleType.STRATEGI:
          return <StrategiMenuModule 
            data={currentData}
            staffList={currentData.staffList || []}
            selectedOutlet={user.selectedOutlet || ''}
            filters={filters}
            onUpdate={updateCurrentData}
            showToast={showToast}
            allMonthlyData={outletMonthlyData}
          />;
        case ModuleType.VOID_BILL:
          return <VoidBillModule
            data={currentData}
            staffList={globalData.staffList || currentData.staffList || []}
            selectedOutlet={user.selectedOutlet || ''}
            filters={filters}
            onUpdate={updateFullState}
            showToast={showToast}
          />;
        case ModuleType.REGIONAL_REPORT: {
          const isOutletLocked = Boolean(user.isLoggedIn && user.selectedOutlet && user.selectedOutlet !== 'ALL');
          return <RegionalManagerModule 
            data={submittedCurrentData} 
            allOutletsData={isOutletLocked ? outletRegionalData : mergedAllOutletsData}
            isLoading={isOutletLocked ? false : isAllOutletsLoading}
            selectedMonth={filters.month !== undefined && !isNaN(parseInt(filters.month)) ? parseInt(filters.month) : new Date().getMonth()}
            selectedYear={filters.year !== undefined && !isNaN(parseInt(filters.year)) ? parseInt(filters.year) : new Date().getFullYear()}
            onPeriodChange={(m, y) => {
              const validMonth = (!isNaN(Number(m)) && Number(m) >= 0 && Number(m) <= 11) ? Number(m) : new Date().getMonth();
              const validYear = (!isNaN(Number(y)) && Number(y) >= 2020) ? Number(y) : new Date().getFullYear();
              setFilters(prev => ({ ...prev, month: validMonth.toString(), year: validYear.toString() }));
            }}
            initialTab={activeRMTab}
            onRefresh={handleRefreshRegional}
            showToast={showToast}
            onUpdate={updateCurrentData}
            selectedOutlet={isOutletLocked ? user.selectedOutlet : ''}
            lockedOutlet={isOutletLocked ? user.selectedOutlet : undefined}
          />;
        }
        case ModuleType.TUTORIAL:
          return <TutorialModule 
            onSelectModule={handleModuleSelect}
            showToast={showToast}
          />;
        case ModuleType.ADMIN:
          return <AdminModule 
            data={currentData} 
            onUpdate={updateCurrentData} 
            onRestore={restoreFullState}
            filters={filters} 
            onFilterChange={setFilters}
            selectedOutlet={user.selectedOutlet}
            user={user}
            showToast={showToast}
            allMonthlyData={outletMonthlyData}
            onNavigateToRegionalSummaryReport={() => {
              setActiveModule(ModuleType.REGIONAL_REPORT);
              setActiveRMTab('SUMMARY_REPORT');
            }}
          />;
        default:
          return <Dashboard onSelect={handleModuleSelect} isAdmin={isAdmin} selectedOutlet={user.selectedOutlet} />;
      }
    })();

    return (
      <div className="relative min-h-[60vh]">
        {isRefreshing && (
          <div className="absolute inset-0 z-50 bg-slate-950/20 backdrop-blur-[2px] flex items-center justify-center rounded-3xl overflow-hidden">
            <div className="bg-slate-900/90 p-6 rounded-3xl border border-white/10 flex flex-col items-center gap-4 shadow-2xl animate-in fade-in zoom-in duration-300">
              <div className="w-12 h-12 border-4 border-indigo-500/20 border-t-indigo-500 rounded-full animate-spin"></div>
              <div className="text-center">
                <p className="text-[10px] font-black uppercase tracking-[0.3em] text-indigo-400">Syncing Cloud</p>
                <p className="text-[8px] font-bold text-slate-500 uppercase mt-1 tracking-widest">Please wait...</p>
              </div>
            </div>
          </div>
        )}
        {moduleContent}
      </div>
    );
  };

  return (
    <div className="min-h-screen bg-slate-900 flex flex-col">
      <main className="flex-1 overflow-y-auto overflow-x-auto p-4 md:p-8 custom-scrollbar scroll-smooth relative">
        <div className="sticky top-0 z-50 -mx-4 md:-mx-8 px-4 md:px-8 mb-6 bg-slate-900/80 backdrop-blur-md pb-4 border-b border-white/5">
          <Header 
            filters={filters}
            onFilterChange={setFilters}
            onHome={() => handleModuleSelect(ModuleType.DASHBOARD)}
            onRefresh={() => {}}
            onForceSync={() => {}}
            onAdminToggle={toggleAdminMode}
            onLogout={() => handleLogout('manual')}
            onShare={handleShare}
            onModuleSelect={handleModuleSelect}
            activeModule={activeModule}
            isAdmin={isAdmin}
            user={user}
            syncStatus={syncStatus}
            lastSyncAt={lastSyncInfo.at}
            lastUpdatedBy={lastSyncInfo.by}
            isRefreshing={isRefreshing}
            hasPendingSubmit={hasPendingSubmit}
            notifications={[...birthdayNotifications, ...notifications]}
            toast={toast}
          />
        </div>
        {(quotaExceededState || isQuotaExceeded()) && (
          <div className="max-w-7xl mx-auto mb-6">
            <div className="bg-red-500/10 border border-red-500/20 rounded-xl p-4 flex items-center justify-between gap-4 text-red-400">
              <div className="flex items-center gap-4">
                <i className="fas fa-exclamation-triangle text-xl"></i>
                <div>
                  <p className="font-black text-xs uppercase tracking-widest">Token / Quota Firebase Exceeded</p>
                  <p className="text-[10px] font-bold opacity-80 uppercase">Batas penulisan harian Firebase tercapai. Data yang sudah disubmit tersimpan sebagai Draft lokal. Klik Coba Submit Ulang saat kuota tersedia.</p>
                </div>
              </div>
              <button 
                type="button"
                onClick={() => {
                  resetQuotaExceeded();
                  clearLastFirestoreWriteErrorReason();
                  setQuotaExceededState(false);
                  void forceSync();
                }}
                className="px-4 py-2 bg-red-500/20 hover:bg-red-500/30 text-red-400 rounded-lg text-[9px] font-black uppercase tracking-widest transition-all border border-red-500/20 cursor-pointer shrink-0"
              >
                Coba Submit Ulang
              </button>
            </div>
          </div>
        )}
        <div className="max-w-7xl mx-auto pb-10">
          {/* Persistent Per-Date Draft Bar — visible even when switched to an empty date without inputs */}
          {user.isLoggedIn && !isPublicView && outletDraftEntries.length > 0 && activeModule !== ModuleType.REKAPAN && activeModule !== ModuleType.REGIONAL_REPORT && (
            <div className="mb-5 bg-amber-500/10 border border-amber-500/30 rounded-2xl p-4 shadow-lg backdrop-blur-sm">
              <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
                <div className="flex items-center gap-2.5">
                  <div className="w-8 h-8 rounded-xl bg-amber-500/20 border border-amber-500/30 flex items-center justify-center text-amber-400">
                    <i className="fas fa-clock-rotate-left text-xs"></i>
                  </div>
                  <div>
                    <p className="text-xs font-black text-amber-300 uppercase tracking-wider">
                      Draft Belum Tersimpan ke Firebase ({outletDraftEntries.length} Tanggal)
                    </p>
                    <p className="text-[10px] font-bold text-slate-300">
                      Draft tetap tersimpan per tanggal walaupun tanggal diganti ke tanggal kosong. Pilih tanggal untuk lanjutkan atau submit langsung.
                    </p>
                  </div>
                </div>
                {outletDraftEntries.some(e => e.hasStatePatch) && (
                  <button
                    type="button"
                    onClick={() => {
                      window.dispatchEvent(
                        new CustomEvent('appSubmitSyncFeature', {
                          detail: {
                            featureName: 'Semua Draft Outlet',
                            clearAllStateDrafts: true,
                            timestamp: Date.now()
                          }
                        })
                      );
                    }}
                    className="px-3.5 py-2 bg-emerald-600 hover:bg-emerald-500 text-white rounded-xl text-[10px] font-black uppercase tracking-wider transition-all shadow cursor-pointer"
                  >
                    <i className="fas fa-cloud-arrow-up mr-1.5"></i>
                    Submit Semua Draft
                  </button>
                )}
              </div>
              <div className="flex flex-wrap gap-2">
                {outletDraftEntries.map(entry => {
                  const isCurrentContext =
                    entry.namaForm === (activeFormName || activeModule) &&
                    entry.date === (activeDomDateRef.current || filters.startDate);
                  return (
                    <div
                      key={`${entry.namaForm}::${entry.date}`}
                      className={`flex flex-wrap items-center gap-2 px-3 py-2 rounded-xl border text-xs ${
                        isCurrentContext
                          ? 'bg-amber-500/20 border-amber-400/50 text-white'
                          : 'bg-slate-900/80 border-white/10 text-slate-200'
                      }`}
                    >
                      <span className="inline-flex items-center gap-1.5 font-black text-amber-300">
                        <i className="fas fa-calendar-day text-[10px]"></i>
                        {formatIndoShortDate(entry.date)}
                      </span>
                      <span className="text-[10px] font-bold text-slate-300 uppercase">
                        • {entry.formLabel}
                      </span>
                      <div className="flex items-center gap-1.5 ml-1">
                        <button
                          type="button"
                          onClick={() => handleResumeDraftEntry(entry)}
                          className="px-2.5 py-1 bg-slate-800 hover:bg-amber-600 text-amber-300 hover:text-white rounded-lg text-[10px] font-black uppercase tracking-wider border border-amber-500/30 transition-all cursor-pointer"
                        >
                          Buka
                        </button>
                        <button
                          type="button"
                          onClick={() => handleSubmitDraftEntry(entry)}
                          className="px-2.5 py-1 bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg text-[10px] font-black uppercase tracking-wider transition-all cursor-pointer"
                        >
                          Submit
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDiscardDraftEntry(entry)}
                          title="Buang draft tanggal ini"
                          className="px-2 py-1 bg-slate-800 hover:bg-red-600 text-slate-400 hover:text-white rounded-lg text-[10px] font-black transition-all cursor-pointer"
                        >
                          <i className="fas fa-trash-can"></i>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          <div
            ref={formContainerRef}
            onInputCapture={handleFormInputCapture}
            onChangeCapture={handleFormInputCapture}
            className="animate-fade-in"
          >
            {renderModule()}
          </div>
        </div>
      </main>

      {/* Logistics Quick Input Modal */}
      {showLogisticsInputModal && (
        <div
          ref={logisticsModalContainerRef}
          onInputCapture={handleFormInputCapture}
          onChangeCapture={handleFormInputCapture}
        >
          <LogisticsInputModal
            data={currentData}
            onUpdate={updateFullState}
            selectedDate={filters.startDate}
            onClose={() => setShowLogisticsInputModal(false)}
            showToast={showToast}
          />
        </div>
      )}

      {/* Submit Failed (Token / Quota / Offline) — Pop-up Draft ONLY appears after Submit fails to save to server */}
      <AnimatePresence>
        {submitFailedPopup && (
          <div className="fixed inset-0 z-[120] flex items-center justify-center p-4 bg-slate-950/90 backdrop-blur-md">
            <motion.div
              initial={{ scale: 0.92, opacity: 0, y: 16 }}
              animate={{ scale: 1, opacity: 1, y: 0 }}
              exit={{ scale: 0.92, opacity: 0, y: 16 }}
              className="bg-slate-900 border border-red-500/40 p-7 rounded-3xl shadow-2xl max-w-lg w-full text-center space-y-5 relative overflow-hidden"
            >
              <div className="absolute top-0 left-0 w-full h-1 bg-gradient-to-r from-red-500 via-amber-500 to-red-500"></div>
              <div className="w-16 h-16 bg-red-500/15 rounded-2xl flex items-center justify-center mx-auto border border-red-500/30">
                <i className="fas fa-shield-halved text-2xl text-red-400"></i>
              </div>
              <div className="space-y-2">
                <h3 className="text-xl font-black text-white uppercase tracking-tight">
                  Draft Tersimpan
                </h3>
                <p className="text-slate-300 text-xs font-bold leading-relaxed">
                  {submitFailedPopup.reason === 'quota'
                    ? `Data (${submitFailedPopup.featureName}) gagal tersimpan di server karena batas Token / Quota Firebase harian tercapai.`
                    : submitFailedPopup.reason === 'offline'
                    ? `Data (${submitFailedPopup.featureName}) gagal tersimpan di server karena koneksi internet / server terputus.`
                    : `Data (${submitFailedPopup.featureName}) gagal tersimpan ke server Firebase.`}
                  {' '}Draft disimpan di perangkat agar data tidak hilang, atau hapus draft untuk langsung mengulang pengisian.
                </p>
              </div>

              {outletDraftEntries.length > 0 && (
                <div className="max-h-36 overflow-y-auto space-y-1.5 text-left pr-1 custom-scrollbar">
                  {outletDraftEntries.map(entry => (
                    <div
                      key={`popup-${entry.namaForm}::${entry.date}`}
                      className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-slate-800/80 border border-white/10 text-xs"
                    >
                      <span className="font-black text-amber-300">
                        <i className="fas fa-calendar-day mr-1.5"></i>
                        {formatIndoShortDate(entry.date)} • <span className="text-slate-300">{entry.formLabel}</span>
                      </span>
                      <button
                        type="button"
                        onClick={() => handleDiscardDraftEntry(entry)}
                        className="px-2.5 py-1 bg-red-500/20 hover:bg-red-600 text-red-300 hover:text-white rounded-lg text-[10px] font-black uppercase tracking-wider transition-all cursor-pointer"
                      >
                        Hapus
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <div className="grid grid-cols-3 gap-2.5">
                <button
                  type="button"
                  onClick={handleDeleteFailedSubmitDraft}
                  className="py-3.5 bg-red-600/20 hover:bg-red-600 text-red-300 hover:text-white rounded-xl font-black text-[11px] uppercase tracking-wider transition-all border border-red-500/30 cursor-pointer"
                >
                  Hapus Draft
                </button>
                <button
                  type="button"
                  onClick={() => setSubmitFailedPopup(null)}
                  className="py-3.5 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-xl font-black text-[11px] uppercase tracking-wider transition-all border border-white/10 cursor-pointer"
                >
                  Tutup
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const featureTarget = submitFailedPopup.featureName;
                    const tDate = submitFailedPopup.targetDate;
                    const tForm = submitFailedPopup.targetForm;
                    resetQuotaExceeded();
                    clearLastFirestoreWriteErrorReason();
                    setQuotaExceededState(false);
                    setSubmitFailedPopup(null);
                    window.dispatchEvent(
                      new CustomEvent('appSubmitSyncFeature', {
                        detail: {
                          featureName: featureTarget,
                          targetDate: tDate,
                          targetForm: tForm,
                          timestamp: Date.now()
                        }
                      })
                    );
                  }}
                  className="py-3.5 bg-emerald-600 hover:bg-emerald-500 text-white rounded-xl font-black text-[11px] uppercase tracking-wider transition-all shadow-lg shadow-emerald-900/40 cursor-pointer"
                >
                  Coba Lagi
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Universal Form Draft Resume / Discard Modal */}
      <AnimatePresence>
        {pendingFormDraftPrompt && (
          <div className="fixed inset-0 z-[115] flex items-center justify-center p-4 bg-slate-950/90 backdrop-blur-md">
            <motion.div
              initial={{ scale: 0.92, opacity: 0, y: 16 }}
              animate={{ scale: 1, opacity: 1, y: 0 }}
              exit={{ scale: 0.92, opacity: 0, y: 16 }}
              className="bg-slate-900 border border-amber-500/30 p-7 rounded-3xl shadow-2xl max-w-lg w-full text-center space-y-5 relative overflow-hidden"
            >
              <div className="absolute top-0 left-0 w-full h-1 bg-gradient-to-r from-amber-500 via-emerald-500 to-amber-500"></div>
              <div className="w-16 h-16 bg-amber-500/15 rounded-2xl flex items-center justify-center mx-auto border border-amber-500/30">
                <i className="fas fa-file-pen text-2xl text-amber-400"></i>
              </div>
              <div className="space-y-2">
                <h3 className="text-xl font-black text-white uppercase tracking-tight">
                  Draft Tersimpan Ditemukan
                </h3>
                <p className="text-slate-300 text-xs font-bold leading-relaxed">
                  Terdapat <span className="text-amber-400">{pendingFormDraftPrompt.entries.length} tanggal draft</span> belum tersubmit untuk form{' '}
                  <span className="text-amber-400">{pendingFormDraftPrompt.formLabel}</span>{' '}
                  di outlet <span className="text-emerald-400">{pendingFormDraftPrompt.outletId}</span>.
                </p>
              </div>

              {/* Daftar Tanggal Setiap Draft */}
              <div className="max-h-52 overflow-y-auto space-y-2 text-left pr-1 custom-scrollbar">
                {pendingFormDraftPrompt.entries.map(entry => (
                  <div
                    key={`${entry.namaForm}::${entry.date}`}
                    className="flex items-center justify-between gap-2 p-3 rounded-2xl bg-slate-800/80 border border-white/10"
                  >
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-black text-amber-300">
                          <i className="fas fa-calendar-day mr-1.5"></i>
                          {formatIndoShortDate(entry.date)}
                        </span>
                        {entry.date === pendingFormDraftPrompt.activeDate && (
                          <span className="text-[9px] font-black uppercase px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">
                            Tanggal Aktif
                          </span>
                        )}
                      </div>
                      <p className="text-[10px] font-bold text-slate-400 mt-0.5">
                        Disimpan: {new Date(entry.updatedAt).toLocaleString('id-ID')}
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => handleResumeFormDraft(entry)}
                        className="px-3 py-1.5 bg-amber-600 hover:bg-amber-500 text-white rounded-lg font-black text-[10px] uppercase tracking-wider transition-all cursor-pointer"
                      >
                        Lanjutkan
                      </button>
                      <button
                        type="button"
                        onClick={() => handleSubmitDraftEntry(entry)}
                        className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg font-black text-[10px] uppercase tracking-wider transition-all cursor-pointer"
                      >
                        Submit
                      </button>
                    </div>
                  </div>
                ))}
              </div>

              <div className="grid grid-cols-3 gap-2.5 pt-1">
                <button
                  type="button"
                  onClick={handleDiscardFormDraft}
                  className="py-3 bg-slate-800 hover:bg-red-600/90 text-slate-200 hover:text-white rounded-xl font-black text-[11px] uppercase tracking-wider transition-all border border-white/10 cursor-pointer"
                >
                  Buang Semua
                </button>
                <button
                  type="button"
                  onClick={() => setPendingFormDraftPrompt(null)}
                  className="py-3 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-xl font-black text-[11px] uppercase tracking-wider transition-all border border-white/10 cursor-pointer"
                >
                  Tutup
                </button>
                <button
                  type="button"
                  onClick={() => handleResumeFormDraft()}
                  className="py-3 bg-emerald-600 hover:bg-emerald-500 text-white rounded-xl font-black text-[11px] uppercase tracking-wider transition-all shadow-lg shadow-emerald-900/40 cursor-pointer"
                >
                  Lanjutkan
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Confirmation Modal */}
      <AnimatePresence>
        {showConfirm && (
          <div className="fixed inset-0 z-[110] flex items-center justify-center p-4 bg-slate-950/90 backdrop-blur-md">
            <motion.div 
              initial={{ scale: 0.9, opacity: 0, y: 20 }}
              animate={{ scale: 1, opacity: 1, y: 0 }}
              exit={{ scale: 0.9, opacity: 0, y: 20 }}
              className="bg-slate-900 border border-white/10 p-8 rounded-[2.5rem] shadow-2xl max-w-md w-full text-center space-y-8 relative overflow-hidden"
            >
              <div className="absolute top-0 left-0 w-full h-1 bg-gradient-to-r from-red-500 via-orange-500 to-red-500"></div>
              
              <div className="w-24 h-24 bg-red-500/10 rounded-3xl flex items-center justify-center mx-auto border border-red-500/20 rotate-12 group-hover:rotate-0 transition-transform duration-500">
                <i className="fas fa-exclamation-triangle text-4xl text-red-500"></i>
              </div>
              
              <div className="space-y-3">
                <h3 className="text-2xl font-black text-white uppercase tracking-tighter">{showConfirm.title}</h3>
                <p className="text-slate-400 text-sm font-bold uppercase tracking-widest leading-relaxed">{showConfirm.message}</p>
              </div>
              
              <div className="grid grid-cols-2 gap-4">
                <button 
                  onClick={() => setShowConfirm(null)}
                  className="py-4 bg-slate-800 hover:bg-slate-700 text-white rounded-2xl font-black text-[10px] uppercase tracking-[0.2em] transition-all border border-white/5"
                >
                  BATALKAN
                </button>
                <button 
                  onClick={showConfirm.onConfirm}
                  className="py-4 bg-red-600 hover:bg-red-500 text-white rounded-2xl font-black text-[10px] uppercase tracking-[0.2em] transition-all shadow-lg shadow-red-900/40"
                >
                  YA, HAPUS
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
      <RealtimeFeatures user={user} isAdmin={isAdmin} globalData={globalData} outletMonthlyData={outletMonthlyData} filters={filters} />
      <DailyReminderPopup user={user} isOnDashboard={activeModule === ModuleType.DASHBOARD} />
      <OutletControlModal
        isOpen={isOutletControlOpen}
        onClose={() => setIsOutletControlOpen(false)}
        initialTab={outletControlTab}
        showToast={showToast}
        onOutletsChange={() => {
          setOutletConfigVersion(v => v + 1);
        }}
        onSuppliersChange={(sups) => {
          setGlobalData(prev => ({
            ...prev,
            customSuppliers: sups
          }));
        }}
      />
    </div>
  );
};

const WrappedApp: React.FC = () => (
  <AppErrorBoundary>
    <App />
  </AppErrorBoundary>
);

export default WrappedApp;