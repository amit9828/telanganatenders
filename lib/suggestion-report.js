/**
 * Client suggestion history. Pure, so node:test can load this file.
 * Sources: client_suggestion_logs (permanent), legacy dispatches, and workflow job history.
 */

export const SUGGESTION_DECISIONS = ['PENDING', 'ACCEPTED', 'REJECTED'];
const DEDUPE_WINDOW_MS = 5 * 60 * 1000;
const HOUR_MS = 3600000;

function lower(value) {
  return String(value || '').trim().toLowerCase();
}

function toDate(value) {
  if (!value) return null;
  const at = value instanceof Date ? value : new Date(value);
  return Number.isNaN(at.getTime()) ? null : at;
}

function idOf(value) {
  return String(value?.$oid || value || '').trim();
}

function decisionOf(value) {
  const text = String(value || '').trim().toUpperCase();
  return SUGGESTION_DECISIONS.includes(text) ? text : 'PENDING';
}

export function lagLabel(ms) {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '—';
  const minutes = Math.floor(ms / 60000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

function fromLog(log) {
  return {
    source: 'log',
    client_email: lower(log.client_email),
    client_id: log.client_id || null,
    client_name: log.client_name || null,
    job_id: idOf(log.job_id),
    bid_number: log.bid_number || '',
    title: log.title || '',
    closing_date: log.closing_date || null,
    suggested_at: toDate(log.suggested_at),
    suggested_by: log.suggested_by || null,
    decision: decisionOf(log.decision),
    decided_at: toDate(log.decided_at),
    rejection_reason: log.rejection_reason ?? null,
  };
}

function parseDispatchMessage(message) {
  const text = String(message || '');
  const bid = text.match(/\[BID:\s*([^\]]*)\]/);
  const job = text.match(/\[JOB:\s*([^\]]*)\]/);
  const title = text.replace(/\[[^\]]*\]/g, '').trim();
  return {
    job_id: job ? job[1].trim() : '',
    bid_number: bid && bid[1].trim() !== 'N/A' ? bid[1].trim() : '',
    title,
  };
}

function fromDispatch(row) {
  const parsed = parseDispatchMessage(row.message);
  const reply = lower(row.client_reply || row.reply);
  let decision = 'PENDING';
  if (reply.includes('accept')) decision = 'ACCEPTED';
  else if (reply.includes('reject')) decision = 'REJECTED';
  const reason = String(row.client_reply || '').match(/Reason:\s*(.+)$/i);
  return {
    source: 'dispatch',
    client_email: lower(row.target_id),
    client_id: null,
    client_name: null,
    job_id: idOf(row.workflow_job_id) || parsed.job_id,
    bid_number: parsed.bid_number,
    title: parsed.title,
    closing_date: null,
    suggested_at: toDate(row.created_at),
    suggested_by: row.employee_name || row.employee_email
      ? { emp_id: row.employee_id || null, name: row.employee_name || null, email: row.employee_email || null }
      : null,
    decision,
    decided_at: toDate(row.replied_at || row.decided_at),
    rejection_reason: decision === 'REJECTED' && reason ? reason[1].trim() : null,
  };
}

function fromJobHistory(job, email) {
  const rows = [];
  const history = Array.isArray(job?.history) ? job.history : [];
  for (let i = 0; i < history.length; i += 1) {
    const entry = history[i];
    if (entry?.action !== 'suggest_sow' || lower(entry.note) !== email) continue;
    let decision = 'PENDING';
    let decidedAt = null;
    let reason = null;
    for (let j = i + 1; j < history.length; j += 1) {
      const next = history[j];
      if (next?.action === 'suggest_sow') break;
      if (next?.action === 'client_approve') {
        decision = 'ACCEPTED';
        decidedAt = toDate(next.at);
        break;
      }
      if (next?.action === 'client_reject') {
        decision = 'REJECTED';
        decidedAt = toDate(next.at);
        reason = next.note ? String(next.note) : null;
        break;
      }
    }
    rows.push({
      source: 'history',
      client_email: email,
      client_id: null,
      client_name: null,
      job_id: idOf(job._id),
      bid_number: job.bid_no || '',
      title: job.title || '',
      closing_date: job.last_date || null,
      suggested_at: toDate(entry.at),
      suggested_by: entry.by || entry.emp_id ? { emp_id: entry.emp_id || null, name: entry.by || null, email: null } : null,
      decision,
      decided_at: decidedAt,
      rejection_reason: reason,
    });
  }
  return rows;
}

function sameEvent(a, b) {
  if (!a.job_id || a.job_id !== b.job_id) return false;
  if (!a.suggested_at || !b.suggested_at) return false;
  return Math.abs(a.suggested_at.getTime() - b.suggested_at.getTime()) <= DEDUPE_WINDOW_MS;
}

function fillGaps(kept, extra) {
  for (const key of ['bid_number', 'title', 'closing_date', 'client_name', 'client_id', 'suggested_by']) {
    if (!kept[key] && extra[key]) kept[key] = extra[key];
  }
  if (kept.decision === 'PENDING' && extra.decision !== 'PENDING') {
    kept.decision = extra.decision;
    kept.decided_at = extra.decided_at;
    kept.rejection_reason = extra.rejection_reason;
  } else if (kept.decision === extra.decision) {
    if (!kept.decided_at && extra.decided_at) kept.decided_at = extra.decided_at;
    if (kept.rejection_reason == null && extra.rejection_reason != null) kept.rejection_reason = extra.rejection_reason;
  }
}

/** One row per suggestion event. Log rows win over history, history over dispatches. */
export function mergeSuggestionSources({ logs = [], dispatches = [], jobs = [] } = {}, clientEmail = '') {
  const email = lower(clientEmail);
  const matches = (row) => !email || row.client_email === email;
  const ordered = [
    ...(logs || []).map(fromLog),
    ...(jobs || []).flatMap((job) => fromJobHistory(job, email)),
    ...(dispatches || []).map(fromDispatch),
  ].filter((row) => row.suggested_at && matches(row));
  const kept = [];
  for (const row of ordered) {
    const twin = kept.find((existing) => sameEvent(existing, row));
    if (twin) fillGaps(twin, row);
    else kept.push({ ...row });
  }
  return kept;
}

/** Summary counts and newest-first rows with response lag. */
export function buildSuggestionReport(rows = [], now = new Date()) {
  const at = now instanceof Date ? now : new Date(now);
  const summary = { total_suggested: 0, accepted: 0, rejected: 0, pending: 0, avg_response_lag_hours: null };
  let decidedLag = 0;
  let decidedCount = 0;
  const out = (rows || []).map((row) => {
    const suggestedAt = toDate(row.suggested_at);
    const decidedAt = toDate(row.decided_at);
    const decision = decisionOf(row.decision);
    const end = decision === 'PENDING' ? at : decidedAt;
    const lagMs = suggestedAt && end ? Math.max(0, end.getTime() - suggestedAt.getTime()) : null;
    summary.total_suggested += 1;
    if (decision === 'ACCEPTED') summary.accepted += 1;
    else if (decision === 'REJECTED') summary.rejected += 1;
    else summary.pending += 1;
    if (decision !== 'PENDING' && lagMs != null) {
      decidedLag += lagMs;
      decidedCount += 1;
    }
    return {
      ...row,
      decision,
      suggested_at: suggestedAt ? suggestedAt.toISOString() : null,
      decided_at: decidedAt ? decidedAt.toISOString() : null,
      lag_ms: lagMs,
      lag_label: lagLabel(lagMs),
      rejection_reason: row.rejection_reason ?? null,
    };
  });
  if (decidedCount) summary.avg_response_lag_hours = Math.round((decidedLag / decidedCount / HOUR_MS) * 10) / 10;
  out.sort((a, b) => String(b.suggested_at || '').localeCompare(String(a.suggested_at || '')));
  return { summary, rows: out };
}
