import { createHash, randomInt, timingSafeEqual } from 'crypto';

export const OTP_TTL_MS = 10 * 60 * 1000;
export const OTP_COOLDOWN_MS = 60 * 1000;
export const OTP_MAX_ATTEMPTS = 5;
export const IMPERSONATION_BLOCK_MESSAGE = 'Staff impersonation cannot request or verify client OTP. The client must log in directly.';

export function generateOtp() {
  return String(randomInt(100000, 1000000));
}

export function hashOtp(otp) {
  return createHash('sha256').update(String(otp), 'utf8').digest('hex');
}

export function otpMatches(plain, hashHex) {
  if (plain == null || hashHex == null) return false;
  const left = createHash('sha256').update(String(plain), 'utf8').digest();
  const right = Buffer.from(String(hashHex), 'hex');
  if (right.length !== left.length) return false;
  return timingSafeEqual(left, right);
}

export function cooldownRemainingMs(lastSentAt, now = Date.now()) {
  if (!lastSentAt) return 0;
  const sent = new Date(lastSentAt).getTime();
  if (Number.isNaN(sent)) return 0;
  const left = OTP_COOLDOWN_MS - (now - sent);
  return left > 0 ? left : 0;
}

export function isExpired(expiresAt, now = Date.now()) {
  if (!expiresAt) return true;
  const ms = new Date(expiresAt).getTime();
  if (Number.isNaN(ms)) return true;
  return now >= ms;
}

export function isLocked(attempts) {
  return Number(attempts) >= OTP_MAX_ATTEMPTS;
}

/**
 * Previous failed attempts are `attempts`. A correct code on the 5th try
 * (attempts === 4) still verifies. Lock only after 5 failures.
 */
export function evaluateOtpAttempt({ plain, hash, attempts = 0, expiresAt, now = Date.now() } = {}) {
  const used = Number(attempts) || 0;
  if (isLocked(used)) return { ok: false, attempts: used, locked: true, reason: 'locked' };
  if (isExpired(expiresAt, now)) return { ok: false, attempts: used, locked: false, reason: 'expired' };
  if (otpMatches(plain, hash)) return { ok: true, attempts: used, locked: false, reason: 'verified' };
  const next = used + 1;
  return { ok: false, attempts: next, locked: isLocked(next), reason: 'mismatch' };
}

export function maskEmail(email) {
  const value = String(email || '').trim();
  const at = value.lastIndexOf('@');
  if (at <= 0 || at === value.length - 1) return '***';
  return `${value.slice(0, 1)}***@${value.slice(at + 1)}`;
}

function isoAt(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function historyRows(job, action) {
  return (job?.history || []).filter((row) => row?.action === action && row?.at);
}

export function lifecycleSnapshot(job) {
  const uploads = historyRows(job, 'upload_quotation');
  const suggested = historyRows(job, 'suggest_sow');
  const docs = [...historyRows(job, 'send_md'), ...historyRows(job, 'docs_complete')]
    .sort((a, b) => new Date(a.at) - new Date(b.at));
  const submitted = historyRows(job, 'confirm_receipt');
  return {
    suggested: isoAt(suggested[0]?.at),
    quotation_uploaded: isoAt(uploads[0]?.at),
    quotation_renovated: uploads.length > 1 ? isoAt(uploads[uploads.length - 1]?.at) : null,
    docs_completed: isoAt(docs[docs.length - 1]?.at),
    submitted: isoAt(submitted[submitted.length - 1]?.at),
  };
}

export function assertClientNotImpersonated(session) {
  if (session?.isImpersonated) {
    const error = new Error(IMPERSONATION_BLOCK_MESSAGE);
    error.status = 403;
    throw error;
  }
}
