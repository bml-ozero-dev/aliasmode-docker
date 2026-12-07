import type { CookieRecord } from "./types.ts";
import { normalizeBundle, type SessionRestoreOperation } from "./session.ts";

export type CaptureFailureReason = "not-running" | "busy" | "restore-pending" | "generation-changed" | "identity-unverified" | "capture-failed";
export type RestoreFailureReason = SessionRestoreOperation | "restore-failed";
export interface SessionMetadata {
  savedAt?: number;
  capturedAt?: number | null;
  source?: "capture" | "import" | "saved";
  lastCapture?: { status: "saved"; at: number } | { status: "failed"; reason: CaptureFailureReason; at: number };
  lastRestore?: { status: "restored" | "restored-navigation-failed"; at: number } | { status: "failed"; reason: RestoreFailureReason; at: number };
}

/** Counts describe available storage, never whether a website will accept it as a login. */
export interface SessionSnapshotStatus {
  status: "missing" | "empty" | "all-cookies-expired" | "saved" | "invalid";
  cookieCount: number;
  currentCookieCount: number;
  storageOriginCount: number;
  savedAt: number | null;
  capturedAt: number | null;
  source: SessionMetadata["source"] | "legacy-cookies" | "unknown";
  restorePending: boolean;
  lastCapture?: SessionMetadata["lastCapture"];
  lastRestore?: SessionMetadata["lastRestore"];
}

export function sessionSnapshotStatus(bundle: string | null, fallbackCookies: CookieRecord[], metadata: SessionMetadata, restorePending: boolean, now = Date.now()): SessionSnapshotStatus {
  const base = {
    cookieCount: 0, currentCookieCount: 0, storageOriginCount: 0,
    savedAt: metadata.savedAt ?? null, capturedAt: metadata.capturedAt ?? null,
    source: metadata.source ?? (bundle ? "unknown" : fallbackCookies.length ? "legacy-cookies" : "unknown"),
    restorePending,
    ...(metadata.lastCapture ? { lastCapture: metadata.lastCapture } : {}),
    ...(metadata.lastRestore ? { lastRestore: metadata.lastRestore } : {}),
  } satisfies Omit<SessionSnapshotStatus, "status">;
  if (!bundle && !fallbackCookies.length) return { ...base, status: "missing" };
  let raw: any;
  try { raw = bundle ? JSON.parse(bundle) : { cookies: fallbackCookies }; }
  catch { return { ...base, status: "invalid" }; }
  if (!raw || !Array.isArray(raw.cookies)) return { ...base, status: "invalid" };
  if (raw.cookies.some((cookie: any) => !cookie || typeof cookie !== "object"
    || typeof cookie.name !== "string" || typeof cookie.value !== "string"
    || (cookie.expires !== undefined && (typeof cookie.expires !== "number" || !Number.isFinite(cookie.expires))))) {
    return { ...base, status: "invalid" };
  }
  const normalized = normalizeBundle(raw);
  const cookieCount = normalized.cookies.length;
  const currentCookieCount = normalized.cookies.filter(cookie => !cookie.expires || cookie.expires <= 0 || cookie.expires > now / 1000).length;
  const storageOriginCount = normalized.origins.filter(origin => origin.localStorage.length > 0
    || origin.indexedDB?.some((db: any) => db.stores?.some((store: any) => store.records?.length > 0))).length;
  const status = currentCookieCount || storageOriginCount ? "saved" : cookieCount ? "all-cookies-expired" : "empty";
  return { ...base, status, cookieCount, currentCookieCount, storageOriginCount };
}

export const SNAPSHOT_CAPTURE_WARNING = "浏览器已关闭，但本次会话未保存；迁移将使用之前的快照，若无快照则不包含站点登录态。";
