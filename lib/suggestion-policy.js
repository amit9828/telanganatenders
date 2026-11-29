/**
 * Re-suggestion rules. Pure, so node:test can load this file.
 * A tender is blocked for a client only while it is on their Recommended list,
 * in their active tracking pipeline, or past its closing time (IST).
 */

export const RECOMMENDED_STATUSES = ['AWAITING_CLIENT'];
export const TRACKING_STATUSES = [
  'QUOTATION_REVIEW',
  'GM_QUOTE_APPROVAL',
  'CLIENT_QUOTE_APPROVAL',
  'MD_CHECKLIST',
  'TL_ASSIGN',
  'MAKER_PREP',
  'TL_QC',
  'GM_QC',
  'MD_SUBMIT',
  'AWAITING_RECEIPT',
  'SUBMITTED',
  'WON',
];
export const ACTIVE_SUGGESTION_STATUSES = [...RECOMMENDED_STATUSES, ...TRACKING_STATUSES];

export const SUGGESTION_BLOCK_MESSAGES = {
  RECOMMENDED: "This tender is already in the client's Recommended list.",
  TRACKING: "This tender is already in the client's tracking pipeline.",
  OUTDATED: 'This tender is outdated (closing date has passed) and cannot be suggested.',
};

const IST_OFFSET_MS = 330 * 60 * 1000;

function endOfIstDay(year, month, day) {
  const y = String(year).padStart(4, '0');
  const m = String(month).padStart(2, '0');
  const d = String(day).padStart(2, '0');
  const at = new Date(`${y}-${m}-${d}T23:59:59.999+05:30`);
  return Number.isNaN(at.getTime()) ? null : at;
}

function validDay(year, month, day) {
  return month >= 1 && month <= 12 && day >= 1 && day <= 31 && year >= 1900;
}

/** The moment a tender closes. Date-only values stay open through 23:59:59 IST of that date. */
export function tenderClosesAt(value) {
  if (value == null || value === '') return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    const utcMidnight = value.getUTCHours() === 0 && value.getUTCMinutes() === 0
      && value.getUTCSeconds() === 0 && value.getUTCMilliseconds() === 0;
    if (utcMidnight) return endOfIstDay(value.getUTCFullYear(), value.getUTCMonth() + 1, value.getUTCDate());
    const ist = new Date(value.getTime() + IST_OFFSET_MS);
    const istMidnight = ist.getUTCHours() === 0 && ist.getUTCMinutes() === 0
      && ist.getUTCSeconds() === 0 && ist.getUTCMilliseconds() === 0;
    if (istMidnight) return endOfIstDay(ist.getUTCFullYear(), ist.getUTCMonth() + 1, ist.getUTCDate());
    return value;
  }
  const text = String(value).trim();
  if (!text) return null;
  let match = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (match) {
    const [y, m, d] = match.slice(1).map(Number);
    return validDay(y, m, d) ? endOfIstDay(y, m, d) : null;
  }
  match = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (match) {
    const [m, d, y] = match.slice(1).map(Number);
    return validDay(y, m, d) ? endOfIstDay(y, m, d) : null;
  }
  match = text.match(/^(\d{1,2})-(\d{1,2})-(\d{4})$/);
  if (match) {
    const [d, m, y] = match.slice(1).map(Number);
    return validDay(y, m, d) ? endOfIstDay(y, m, d) : null;
  }
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) return null;
  return tenderClosesAt(parsed);
}

/** IST countdown for a closing date. Missing dates never throw. */
export function closingCountdown(value, now = new Date()) {
  const closes = tenderClosesAt(value);
  if (!closes) return { label: 'Closing date not set', urgent: false, closed: false };
  const at = now instanceof Date ? now : new Date(now);
  if (at.getTime() > closes.getTime()) return { label: 'Closed', urgent: false, closed: true };
  const istNow = new Date(at.getTime() + IST_OFFSET_MS);
  const istClose = new Date(closes.getTime() + IST_OFFSET_MS);
  const sameDay = istNow.getUTCFullYear() === istClose.getUTCFullYear()
    && istNow.getUTCMonth() === istClose.getUTCMonth()
    && istNow.getUTCDate() === istClose.getUTCDate();
  if (sameDay) return { label: 'Closes today', urgent: true, closed: false };
  const day = (date) => Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  const days = Math.round((day(istClose) - day(istNow)) / 86400000);
  return { label: days === 1 ? 'Ends in 1 day' : `Ends in ${days} days`, urgent: days <= 3, closed: false };
}

/** Missing or unreadable dates are never treated as outdated. */
export function isTenderOutdated(value, now = new Date()) {
  const closes = tenderClosesAt(value);
  if (!closes) return false;
  const at = now instanceof Date ? now : new Date(now);
  return at.getTime() > closes.getTime();
}

function jobKey(job) {
  return String(job?._id?.$oid || job?._id || job?.id || '');
}

function isLiveForBlocking(job) {
  if (!job) return false;
  if (job.deleted === true || job.archived_at || job.archive_reason) return false;
  return ACTIVE_SUGGESTION_STATUSES.includes(String(job.status || ''));
}

/** `{ code, error }` when the tender must not be suggested to this client, otherwise null. */
export function suggestionBlock({ jobs = [], lastDate = null, excludeJobId = '', now = new Date() } = {}) {
  const skip = String(excludeJobId || '');
  const active = (jobs || []).filter((job) => (!skip || jobKey(job) !== skip) && isLiveForBlocking(job));
  if (active.some((job) => RECOMMENDED_STATUSES.includes(job.status))) {
    return { code: 'RECOMMENDED', error: SUGGESTION_BLOCK_MESSAGES.RECOMMENDED };
  }
  if (active.some((job) => TRACKING_STATUSES.includes(job.status))) {
    return { code: 'TRACKING', error: SUGGESTION_BLOCK_MESSAGES.TRACKING };
  }
  if (isTenderOutdated(lastDate, now)) {
    return { code: 'OUTDATED', error: SUGGESTION_BLOCK_MESSAGES.OUTDATED };
  }
  return null;
}
