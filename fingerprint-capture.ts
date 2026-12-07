/**
 * Measure a launched browser's fingerprint, once, quietly.
 *
 * Two rules govern this file:
 *
 *  1. It uses a temporary loopback page, never an account tab. Actual request
 *     headers are collected by its local receiver; no external site is used.
 *  2. Production privacy checks fail closed; optional identity bookkeeping
 *     remains best-effort for callers that do not request privacy enforcement.
 */

import { runPlaywrightWorker, type PlaywrightWorkerOptions } from "./playwright-runtime.ts";
import { chromiumFingerprint } from "./cdp.ts";
import { fingerprintProbe, type FingerprintSample } from "./diagnose.ts";
import { compareAttestation, observedFromSample, VERDICT_FIELDS } from "./fingerprint-attestation.ts";
import type { FingerprintVerdict, ObservedFingerprint, Profile } from "./types.ts";
import { assertPrivateSample, assertBrowserPrivacySample, PrivacyPolicyError } from "./privacy-policy.mjs";

const DEFAULT_CAPTURE_TIMEOUT_MS = 15_000;

/** Read the live fingerprint over CDP from an isolated secure page. */
export async function captureFingerprint(
  ws: string,
  opts: PlaywrightWorkerOptions & { privateProbe?: boolean } = {},
): Promise<FingerprintSample | null> {
  const { privateProbe = false, ...workerOptions } = opts;
  const timeoutMs = workerOptions.timeoutMs ?? DEFAULT_CAPTURE_TIMEOUT_MS;
  // Chromium answers raw CDP from this process; a Node worker would add its start-up to every open.
  if (!privateProbe && !ws.startsWith("firefox://")) return chromiumFingerprint<FingerprintSample>(ws, `(${fingerprintProbe.toString()})()`, timeoutMs);
  return runPlaywrightWorker<FingerprintSample>("page", {
    endpoint: ws,
    kind: "fingerprint",
    privateProbe,
    temporary: true,
    fingerprintScript: `(${fingerprintProbe.toString()})()`,
    connectTimeoutMs: timeoutMs,
  }, { ...workerOptions, timeoutMs: timeoutMs + 10_000 });
}

export interface RecordCaptureArgs {
  requireBrowserPrivacy?: boolean;
  requirePrivacy?: boolean;
  profile: Profile;
  capture: () => Promise<FingerprintSample | null>;
  save: (profileId: string, observed: ObservedFingerprint, verdict: FingerprintVerdict | null) => void;
  log: (msg: string) => void;
  /** WebRTC policy in force for this launch; recorded, never compared. */
  webrtc?: string;
}

/**
 * Run a capture and persist it, plus a verdict when the profile carries an
 * expectation to check against. Required privacy checks propagate failures.
 *
 * Returns true when a row was actually written. The launcher needs to know:
 * it guards the rest of the launch with a JSON snapshot of the profile, and
 * this write makes that snapshot stale.
 */
export async function recordCapture(args: RecordCaptureArgs): Promise<boolean> {
  const { profile, capture, save, log, webrtc } = args;
  let sample: FingerprintSample | null;
  try {
    sample = await capture();
  } catch (err) {
    if (args.requirePrivacy || args.requireBrowserPrivacy) throw new PrivacyPolicyError("浏览器隐私检查失败，已阻止打开账号页面。");
    log(`fingerprint capture failed for ${profile.id} (continuing): ${err instanceof Error ? err.message : err}`);
    return false;
  }
  if (args.requirePrivacy) assertPrivateSample(profile, sample);
  if (args.requireBrowserPrivacy) assertBrowserPrivacySample(profile, sample);
  if (!sample) return false;
  const observed = observedFromSample(sample, { webrtc, capturedAt: new Date().toISOString() });
  const expected = args.requirePrivacy
    ? { ...profile.fpExpected, timezone: profile.timezone, language: "en-US", languages: sample.languages?.join(",") }
    : profile.fpExpected;
  const comparable = expected && VERDICT_FIELDS.some((field) => expected[field] !== undefined && expected[field] !== "");
  const verdict = comparable ? compareAttestation(expected, observed) : null;
  if (observed.errors) log(`${profile.id}: fingerprint fields unavailable (${Object.keys(sample.errors!).join(", ")})`);
  try {
    save(profile.id, observed, verdict);
  } catch (err) {
    log(
      `fingerprint capture could not be stored for ${profile.id} (continuing): ${err instanceof Error ? err.message : err}`,
    );
    return false;
  }
  if (verdict?.verdict === "mismatch") {
    const fields = verdict.differences.map((d) => d.field).join(", ");
    log(`${profile.id}: FINGERPRINT MISMATCH against the imported attestation (${fields})`);
  }
  return true;
}
