/**
 * Pure Bid Operations helpers. No `@/` imports, so node:test can load this file.
 */
import { DESIGNATIONS, matchDesignation } from './designations.js';
import { tenderClosesAt } from './suggestion-policy.js';

export const QUOTATION_REVIEW = 'QUOTATION_REVIEW';
export const GM_QUOTE_APPROVAL = 'GM_QUOTE_APPROVAL';
export const CLIENT_QUOTE_APPROVAL = 'CLIENT_QUOTE_APPROVAL';

export const QUERY_TYPES = ['MISSING_DOC', 'CLARIFICATION', 'OTHER'];
export const QUERY_STATUS = { OPEN: 'OPEN', RESOLVED: 'RESOLVED' };
export const GEM_STATUSES = ['SUBMITTED', 'TECHNICAL_EVALUATION', 'FINANCIAL_EVALUATION', 'RESULT'];
export const BO_RESULTS = ['WON', 'LOST', 'CANCELLED'];
const RESULT_FILE_EXT = new Set(['png', 'jpg', 'jpeg', 'webp', 'pdf']);
export const QUERY_ESCALATE_HOURS = 48;
export const CLIENT_QUOTE_BLOCK_MESSAGE = 'Staff impersonation cannot approve a renovated quotation. The client must log in directly.';

const QUOTE_PIPELINE = new Set([QUOTATION_REVIEW, GM_QUOTE_APPROVAL, CLIENT_QUOTE_APPROVAL]);

function idKey(value) {
  return String(value || '').trim().toLowerCase();
}

function designationOf(actor) {
  return String(actor?.designation || actor?.role || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
}

export function canDelete(actor) {
  const role = String(actor?.role || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
  return role === 'MD' || role === 'ADMIN';
}

export function buildDeleteAudit(actor, reason, now = new Date()) {
  const trimmed = String(reason || '').trim();
  const at = now instanceof Date ? now : new Date(now);
  return {
    deleted_by: actor?.email || actor?.empId || actor?.name || 'MD',
    deleted_at: Number.isNaN(at.getTime()) ? new Date().toISOString() : at.toISOString(),
    delete_reason: trimmed || null,
  };
}

/**
 * BO write rights. MD never acts on moved workflow steps.
 * kind: park | unpark | assign_sow | sow | quote | checklist | submit | assign_submitter
 */
export function canActOnBoJob(actor, job, kind) {
  if (!actor || !job) return false;
  if (canDelete(actor) && String(actor.role || '').toUpperCase() === 'MD') return false;
  const role = String(actor.role || '').toUpperCase().replace(/[\s-]+/g, '_');
  if (role === 'MD' || role === 'ADMIN') return false;
  const designation = designationOf(actor);
  const isTl = designation === 'BO_TL';
  const isMember = designation === 'BO_MEMBER';
  if (!isTl && !isMember) return false;
  const me = idKey(actor.empId);
  if (!me) return false;
  const team = idKey(job.bo_team_id);
  if (isTl && team && team !== me) return false;
  if (isMember && (!team || idKey(actor.teamId) !== team)) return false;

  if (kind === 'park' || kind === 'unpark' || kind === 'assign_sow' || kind === 'assign_submitter') {
    return isTl;
  }
  if (kind === 'sow') {
    if (isTl) return true;
    return idKey(job.bo_sow_assignee?.emp_id) === me;
  }
  if (kind === 'quote' || kind === 'checklist') return true;
  if (kind === 'submit') {
    if (isTl) return true;
    return idKey(job.bo_submitter?.emp_id) === me;
  }
  return false;
}

export function nextStatusFor(action, job = {}) {
  switch (action) {
    case 'client_approve':
      return job.quotation_required ? QUOTATION_REVIEW : 'MD_CHECKLIST';
    case 'bo_quote_ok':
    case 'bo_quote_renovate':
      return GM_QUOTE_APPROVAL;
    case 'gm_quote_approve':
      return job.quotation_branch === 'RENOVATED' ? CLIENT_QUOTE_APPROVAL : 'MD_CHECKLIST';
    case 'gm_quote_reject':
      return QUOTATION_REVIEW;
    case 'client_quote_approve':
      return 'MD_CHECKLIST';
    case 'checklist':
      return 'TL_ASSIGN';
    case 'self_assign':
    case 'assign_maker':
      return 'MAKER_PREP';
    case 'send_tl':
      return 'TL_QC';
    case 'bounce':
      return 'MAKER_PREP';
    case 'gm_bounce':
      return 'TL_QC';
    case 'docs_complete':
    case 'send_md':
      return 'MD_SUBMIT';
    case 'submit_tender':
      return 'AWAITING_RECEIPT';
    case 'confirm_receipt':
      return 'SUBMITTED';
    default:
      return null;
  }
}

export function actionStatusOk(action, job = {}) {
  const status = job.status;
  switch (action) {
    case 'bo_quote_ok':
    case 'bo_quote_renovate':
      return status === QUOTATION_REVIEW;
    case 'gm_quote_approve':
    case 'gm_quote_reject':
      return status === GM_QUOTE_APPROVAL;
    case 'client_quote_approve':
      return status === CLIENT_QUOTE_APPROVAL;
    case 'assign_sow':
      return status === 'LIVE' && Boolean(job.parked_client_email);
    case 'checklist':
      return status === 'MD_CHECKLIST';
    case 'self_assign':
      return status === 'TL_ASSIGN';
    case 'docs_complete':
      if (status === 'TL_QC') return true;
      return status === 'MAKER_PREP' && job.self_assigned === true;
    case 'assign_bo_submitter':
      return status === 'MD_SUBMIT' || status === 'AWAITING_RECEIPT';
    case 'submit_tender':
      return status === 'MD_SUBMIT';
    case 'confirm_receipt':
      return status === 'AWAITING_RECEIPT';
    case 'send_md':
    case 'gm_bounce':
      return status === 'GM_QC';
    default:
      return false;
  }
}

/** Approve-only. Impersonation is rejected before any other check. */
export function clientQuoteDecisionGuard({ session, job, decision = 'approve' } = {}) {
  if (session?.isImpersonated) {
    return { ok: false, status: 403, error: CLIENT_QUOTE_BLOCK_MESSAGE };
  }
  const email = String(session?.email || '').trim().toLowerCase();
  if (!email) return { ok: false, status: 401, error: 'Client identity required.' };
  if (!job) return { ok: false, status: 404, error: 'Job not found.' };
  if (String(job.client_email || '').toLowerCase() !== email) {
    return { ok: false, status: 403, error: 'You can only approve a quotation for your own tender.' };
  }
  if (job.status !== CLIENT_QUOTE_APPROVAL) {
    return { ok: false, status: 400, error: 'This quotation is not waiting for your approval.' };
  }
  const choice = String(decision || 'approve').trim().toLowerCase();
  if (choice !== 'approve') {
    return { ok: false, status: 400, error: 'Renovated quotations can only be approved.' };
  }
  return { ok: true, status: 200, nextStatus: 'MD_CHECKLIST' };
}

export const MIN_PREP_FILES = 2;

/** Null when the Doc TL may mark documentation complete; otherwise the reason. */
export function docsCompleteError(job, actorEmpId) {
  if (!job) return 'Job not found.';
  const selfPath = job.status === 'MAKER_PREP'
    && job.self_assigned === true
    && Boolean(idKey(actorEmpId))
    && idKey(job.assigned_emp_id) === idKey(actorEmpId);
  if (job.status !== 'TL_QC' && !selfPath) {
    return 'Documentation can be completed from TL QC, or by the lead who is doing the work.';
  }
  const files = Array.isArray(job.prep_files) ? job.prep_files.length : 0;
  if (files < MIN_PREP_FILES) {
    return `Upload bid documents before marking documentation complete (at least ${MIN_PREP_FILES} PDFs).`;
  }
  if ((job.bounced_slots || []).some(Boolean)) {
    return 'Replace the bounced files before marking documentation complete.';
  }
  return null;
}

export function submitTenderError(job) {
  if (!job || job.status !== 'MD_SUBMIT') return 'Submit Tender is only after documentation is complete.';
  if (!idKey(job.bo_submitter?.emp_id)) return 'Choose Do it myself or assign a BO member before submitting.';
  return null;
}

/** Claims a BO task for the actor. Never carries a status, so the job does not advance. */
export function selfClaimPatch(actor, field, now = new Date()) {
  const empId = String(actor?.empId || '').trim();
  return {
    [field]: {
      emp_id: empId,
      name: actor?.name || empId,
      assigned_at: now,
      assigned_by: empId,
      self: true,
    },
  };
}

export function isQuotationStatus(status) {
  return QUOTE_PIPELINE.has(status);
}

export function newId() {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

export function buildQuotationLogEntry({ action, actor, cycle, note }) {
  return {
    id: newId(),
    action,
    cycle: Number(cycle) || 1,
    by: {
      emp_id: actor?.empId || null,
      name: actor?.name || actor?.email || null,
      email: actor?.email || null,
    },
    note: note ? String(note) : null,
    at: new Date(),
  };
}

export function buildQuery({ type, title, description, raisedBy, resolver }) {
  const kind = QUERY_TYPES.includes(type) ? type : 'OTHER';
  const now = new Date();
  return {
    id: newId(),
    type: kind,
    title: String(title || '').trim(),
    description: String(description || '').trim(),
    evidence: [],
    raised_by: {
      emp_id: raisedBy?.empId || raisedBy?.emp_id || null,
      name: raisedBy?.name || null,
      email: raisedBy?.email || null,
    },
    resolver: resolver?.emp_id ? {
      emp_id: resolver.emp_id,
      name: resolver.name || null,
      email: resolver.email || null,
    } : null,
    status: QUERY_STATUS.OPEN,
    resolution_remarks: null,
    resolved_by: null,
    resolved_at: null,
    escalated: false,
    escalated_at: null,
    escalated_by: null,
    created_at: now,
    updated_at: now,
  };
}

export function isQueryOverdue(query, now = Date.now(), hours = QUERY_ESCALATE_HOURS) {
  if (!query || query.status !== QUERY_STATUS.OPEN) return false;
  const created = new Date(query.created_at).getTime();
  if (Number.isNaN(created)) return false;
  return now - created >= hours * 60 * 60 * 1000;
}

export function withQueryFlags(query, now = Date.now()) {
  return { ...query, overdue: isQueryOverdue(query, now) };
}

const TRACKING_FORWARD = ['Submitted', 'Technical evaluation', 'Financial evaluation', 'Bid Awarded'];

export function mirrorTrackingStage(current, gemStatus) {
  const map = {
    TECHNICAL_EVALUATION: 'Technical evaluation',
    FINANCIAL_EVALUATION: 'Financial evaluation',
  };
  const next = map[gemStatus];
  if (!next) return null;
  const from = TRACKING_FORWARD.indexOf(current || 'Submitted');
  const to = TRACKING_FORWARD.indexOf(next);
  if (from === -1 || to === -1 || to <= from) return null;
  return next;
}

export const BO_SUBMITTED_BUCKETS = ['submitted', 'technical', 'financial'];

function stageKey(value) {
  return String(value || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
}

/** Latest GeM status wins; otherwise the mirrored tracking stage. RESULT counts as financial. */
export function boSubmittedBucket(job) {
  const log = Array.isArray(job?.bo_tracking_log) ? job.bo_tracking_log : [];
  let stage = '';
  for (let i = log.length - 1; i >= 0; i -= 1) {
    if (log[i]?.gem_status) {
      stage = stageKey(log[i].gem_status);
      break;
    }
  }
  if (!stage) stage = stageKey(job?.tracking_status || job?.display_status);
  if (stage === 'TECHNICAL_EVALUATION') return 'technical';
  if (stage === 'FINANCIAL_EVALUATION' || stage === 'RESULT') return 'financial';
  return 'submitted';
}

export function groupBoSubmitted(jobs = []) {
  const groups = { submitted: [], technical: [], financial: [] };
  for (const job of jobs || []) groups[boSubmittedBucket(job)].push(job);
  return groups;
}

export function validateCompetitors(rows) {
  if (!Array.isArray(rows)) return { ok: false, error: 'Competitors must be a list.' };
  const allowed = new Set(['L1', 'L2', 'L3']);
  const competitors = [];
  for (const row of rows) {
    const rank = String(row?.rank || '').trim().toUpperCase();
    if (!allowed.has(rank)) return { ok: false, error: 'Competitor rank must be L1, L2, or L3.' };
    const price = Number(String(row?.price ?? '').replace(/,/g, '').trim());
    competitors.push({
      rank,
      name: String(row?.name || '').trim(),
      price: Number.isFinite(price) && price > 0 ? price : null,
    });
  }
  return { ok: true, competitors };
}

export function buildBoTrackingEntry({ actor, gemStatus, competitors, ourRank, remarks }) {
  const status = String(gemStatus || '').trim().toUpperCase();
  if (!GEM_STATUSES.includes(status)) return { ok: false, error: 'Invalid GeM status.' };
  let stored = [];
  if (Array.isArray(competitors) && competitors.length) {
    const parsed = validateCompetitors(competitors);
    if (!parsed.ok) return parsed;
    stored = parsed.competitors;
  } else if (competitors != null && !Array.isArray(competitors)) {
    return { ok: false, error: 'Competitors must be a list.' };
  }
  return {
    ok: true,
    entry: {
      id: newId(),
      at: new Date(),
      actor: {
        emp_id: actor?.empId || null,
        name: actor?.name || null,
        email: actor?.email || null,
      },
      gem_status: status,
      competitors: stored,
      our_rank: ourRank ? String(ourRank).trim().toUpperCase() : null,
      remarks: remarks ? String(remarks).trim() : null,
    },
  };
}

/** Active BO leads, BO members, and GMs, plus the MD alerts inbox. */
export function queryAlertRecipients(employees = []) {
  const ids = [];
  for (const emp of employees || []) {
    if (!emp || emp.deleted === true || emp.active === false) continue;
    const key = matchDesignation(emp.designation) || matchDesignation(emp.role);
    const notify = key === DESIGNATIONS.BO_TL || key === DESIGNATIONS.BO_MEMBER || key === DESIGNATIONS.GM;
    if (notify && emp.emp_id) ids.push(String(emp.emp_id));
  }
  return [...new Set(ids), 'MD'];
}

export function canListDocTls(actor) {
  if (!actor) return false;
  const role = String(actor.role || '').trim().toUpperCase();
  if (role === 'MD' || role === 'ADMIN') return true;
  const key = matchDesignation(actor.designation) || matchDesignation(actor.role);
  return key === DESIGNATIONS.GM || key === DESIGNATIONS.BO_TL || key === DESIGNATIONS.BO_MEMBER;
}

/** Client suggestion history and the BO pipeline: MD, GM, and the BO team. */
export function canViewClientSuggestions(actor) {
  return canListDocTls(actor);
}

export function canViewBoPipeline(actor) {
  return canViewClientSuggestions(actor);
}

function clientIdentity(job) {
  const email = String(job?.client_email || job?.parked_client_email || '').trim().toLowerCase();
  const name = String(job?.client_name || job?.company_name || job?.parked_client_name || '').trim();
  return { key: email || name.toLowerCase() || 'unknown', name: name || email || 'Unknown client' };
}

function updatedMs(job) {
  const at = new Date(job?.updated_at || job?.created_at || 0);
  return Number.isNaN(at.getTime()) ? 0 : at.getTime();
}

function closingMs(job) {
  const at = tenderClosesAt(job?.last_date || job?.tender_date);
  return at ? at.getTime() : null;
}

/** Soonest IST close first. Missing or unreadable dates sort last. */
export function sortJobsByNearestClosingDate(jobs = []) {
  return [...(jobs || [])].filter(Boolean).sort((a, b) => {
    const left = closingMs(a);
    const right = closingMs(b);
    if (left == null && right == null) return updatedMs(b) - updatedMs(a);
    if (left == null) return 1;
    if (right == null) return -1;
    return left - right || updatedMs(b) - updatedMs(a);
  });
}

function parseMoney(value) {
  if (value == null || String(value).trim() === '') return null;
  const amount = Number(String(value).replace(/,/g, '').trim());
  return Number.isFinite(amount) ? amount : NaN;
}

/** Empty search matches every job. Otherwise bid number, title, client name, or email. */
export function jobMatchesBoardSearch(job, query) {
  const needle = String(query || '').trim().toLowerCase();
  if (!needle) return true;
  if (!job) return false;
  const fields = [
    job.bid_no,
    job.bid_number,
    job.gem_bid_no,
    job.title,
    job.client_name,
    job.company_name,
    job.parked_client_name,
    job.client_email,
    job.parked_client_email,
  ];
  return fields.some((value) => String(value || '').toLowerCase().includes(needle));
}

function optionalPrice(value, label) {
  if (value == null || String(value).trim() === '') return { ok: true, amount: null };
  const amount = parseMoney(value);
  if (!(amount > 0)) return { ok: false, error: `${label} must be a price.` };
  return { ok: true, amount };
}

function requiredPrice(value, label) {
  const amount = parseMoney(value);
  if (!(amount > 0)) return { ok: false, error: `${label} is required.` };
  return { ok: true, amount };
}

/** WON is always L1. LOST needs L2, L3, or a rank outside L1–L3. */
export function validateFinalResult({
  result, l1, l2, l3, fileName, positionType, positionText, ourPrice, remark,
} = {}) {
  const outcome = String(result || '').trim().toUpperCase();
  if (outcome !== 'WON' && outcome !== 'LOST') {
    return { ok: false, error: 'Result must be Won or Lost.' };
  }
  const l1Check = requiredPrice(l1, 'L1 quotation');
  if (!l1Check.ok) return l1Check;
  const name = String(fileName || '').trim();
  if (!name) return { ok: false, error: 'Result screenshot is required.' };
  const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
  if (!RESULT_FILE_EXT.has(ext)) {
    return { ok: false, error: 'Result screenshot must be a PNG, JPG, WEBP, or PDF.' };
  }
  const note = String(remark || '').trim();
  let our_position_type = 'L1';
  let our_position = 'L1';
  let l2_quotation = null;
  let l3_quotation = null;
  let our_price = l1Check.amount;
  if (outcome === 'LOST') {
    our_position_type = String(positionType || '').trim().toUpperCase();
    if (!['L2', 'L3', 'OTHER'].includes(our_position_type)) {
      return { ok: false, error: 'Choose our position.' };
    }
    if (our_position_type === 'L2') {
      const l2Check = requiredPrice(l2, 'L2 quotation');
      if (!l2Check.ok) return l2Check;
      const l3Check = optionalPrice(l3, 'L3 quotation');
      if (!l3Check.ok) return l3Check;
      l2_quotation = l2Check.amount;
      l3_quotation = l3Check.amount;
      our_position = 'L2';
      our_price = l2Check.amount;
    } else if (our_position_type === 'L3') {
      const l2Check = optionalPrice(l2, 'L2 quotation');
      if (!l2Check.ok) return l2Check;
      const l3Check = requiredPrice(l3, 'L3 quotation');
      if (!l3Check.ok) return l3Check;
      l2_quotation = l2Check.amount;
      l3_quotation = l3Check.amount;
      our_position = 'L3';
      our_price = l3Check.amount;
    } else {
      our_position = String(positionText || '').trim();
      if (!our_position) return { ok: false, error: 'Our position or rank is required.' };
      if (!note) return { ok: false, error: 'A result remark is required when the rank is outside L1–L3.' };
      const l2Check = optionalPrice(l2, 'L2 quotation');
      if (!l2Check.ok) return l2Check;
      const l3Check = optionalPrice(l3, 'L3 quotation');
      if (!l3Check.ok) return l3Check;
      const ours = optionalPrice(ourPrice, 'Our quoted price');
      if (!ours.ok) return ours;
      l2_quotation = l2Check.amount;
      l3_quotation = l3Check.amount;
      our_price = ours.amount;
    }
  } else {
    const l2Check = optionalPrice(l2, 'L2 quotation');
    if (!l2Check.ok) return l2Check;
    const l3Check = optionalPrice(l3, 'L3 quotation');
    if (!l3Check.ok) return l3Check;
    l2_quotation = l2Check.amount;
    l3_quotation = l3Check.amount;
  }
  return {
    ok: true,
    result: outcome,
    l1_quotation: l1Check.amount,
    l2_quotation,
    l3_quotation,
    our_position,
    our_position_type,
    our_price,
    result_remark: note || null,
  };
}

function isoDate(value) {
  if (!value) return null;
  const at = value instanceof Date ? value : new Date(value);
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
}

function latestStamp(rows, match) {
  const list = Array.isArray(rows) ? rows : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (match(list[i]) && list[i]?.at) return list[i].at;
  }
  return null;
}

/** Four milestone dates. Saved fields win; logs and history fill older lost bids. */
export function extractBidTimelineDates(job) {
  const history = Array.isArray(job?.history) ? job.history : [];
  const log = Array.isArray(job?.bo_tracking_log) ? job.bo_tracking_log : [];
  const submitted = latestStamp(history, (row) => {
    const action = String(row?.action || '').toLowerCase();
    const to = String(row?.to || '');
    return action === 'confirm_receipt' || action === 'submit_tender' || to === 'SUBMITTED';
  });
  const technical = latestStamp(log, (row) => String(row?.gem_status || '').toUpperCase() === 'TECHNICAL_EVALUATION')
    || latestStamp(history, (row) => /technical/i.test(`${row?.note || ''} ${row?.action || ''}`));
  const financial = latestStamp(log, (row) => String(row?.gem_status || '').toUpperCase() === 'FINANCIAL_EVALUATION')
    || latestStamp(history, (row) => /financial/i.test(`${row?.note || ''} ${row?.action || ''}`));
  const result = latestStamp(history, (row) => {
    const action = String(row?.action || '').toLowerCase();
    return action === 'won' || action === 'lost' || String(row?.to || '') === 'WON';
  });
  return {
    bid_submitted_at: isoDate(job?.bid_submitted_at || job?.submitted_at || job?.receipt?.uploaded_at || job?.receipt?.at || submitted),
    technical_eval_at: isoDate(job?.technical_eval_at || technical),
    financial_eval_at: isoDate(job?.financial_eval_at || financial),
    result_at: isoDate(job?.result_at || job?.bo_result?.at || result || job?.archived_at),
  };
}

/** One section per client. Groups are A–Z; bids inside are newest, then nearest close. */
export function groupJobsByClient(jobs = []) {
  const map = new Map();
  for (const job of jobs || []) {
    if (!job) continue;
    const identity = clientIdentity(job);
    if (!map.has(identity.key)) map.set(identity.key, { key: identity.key, name: identity.name, jobs: [] });
    const group = map.get(identity.key);
    if (group.name === 'Unknown client' && identity.name !== 'Unknown client') group.name = identity.name;
    group.jobs.push(job);
  }
  return [...map.values()]
    .map((group) => ({
      ...group,
      jobs: [...group.jobs].sort((a, b) => updatedMs(b) - updatedMs(a) || (closingMs(a) ?? Infinity) - (closingMs(b) ?? Infinity)),
    }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
}

function pipelineRow(job) {
  return {
    id: String(job?._id || ''),
    bid_no: job?.bid_no || '',
    title: job?.title || '',
    client_name: job?.client_name || job?.company_name || job?.parked_client_name || job?.client_email || job?.parked_client_email || '',
    client_email: String(job?.client_email || job?.parked_client_email || '').trim().toLowerCase(),
    status: job?.status || '',
    closing_date: job?.last_date || job?.tender_date || null,
    owner: job?.bo_submitter?.name || job?.bo_sow_assignee?.name || job?.assigned_emp_name || job?.routed_tl_emp_id || null,
    updated_at: job?.updated_at || null,
  };
}

function pipelinePack(list) {
  const rows = sortJobsByNearestClosingDate(list);
  return { count: rows.length, items: rows.map(pipelineRow) };
}

function pipelineActive(job) {
  return Boolean(job) && job.deleted !== true && !job.archived_at && !job.archive_reason;
}

/** Live counts and nearest-close rows for the BO pipeline overview. */
export function summarizeBoPipeline(jobs = []) {
  const buckets = {
    suggestion: [], awaitingClient: [], review: [], gm: [], revised: [],
    checklist: [], ready: [], receipt: [], tlAssign: [], maker: [], qc: [], won: [],
  };
  const submitted = [];
  for (const job of jobs || []) {
    if (!pipelineActive(job)) continue;
    const status = job.status;
    const parked = Boolean(String(job.parked_client_email || '').trim());
    if (status === 'LIVE' && parked) buckets.suggestion.push(job);
    else if (status === 'AWAITING_CLIENT') buckets.awaitingClient.push(job);
    else if (status === QUOTATION_REVIEW) buckets.review.push(job);
    else if (status === GM_QUOTE_APPROVAL) buckets.gm.push(job);
    else if (status === CLIENT_QUOTE_APPROVAL) buckets.revised.push(job);
    else if (status === 'MD_CHECKLIST') buckets.checklist.push(job);
    else if (status === 'MD_SUBMIT') buckets.ready.push(job);
    else if (status === 'AWAITING_RECEIPT') buckets.receipt.push(job);
    else if (status === 'TL_ASSIGN') buckets.tlAssign.push(job);
    else if (status === 'MAKER_PREP') buckets.maker.push(job);
    else if (status === 'TL_QC' || status === 'GM_QC') buckets.qc.push(job);
    else if (status === 'SUBMITTED') submitted.push(job);
    else if (status === 'WON') buckets.won.push(job);
  }
  const track = groupBoSubmitted(submitted);
  const boInternal = {
    checklist: pipelinePack(buckets.checklist),
    ready: pipelinePack(buckets.ready),
    receipt: pipelinePack(buckets.receipt),
  };
  boInternal.total = boInternal.checklist.count + boInternal.ready.count + boInternal.receipt.count;
  const documentation = {
    tlAssign: pipelinePack(buckets.tlAssign),
    maker: pipelinePack(buckets.maker),
    qc: pipelinePack(buckets.qc),
  };
  documentation.total = documentation.tlAssign.count + documentation.maker.count + documentation.qc.count;
  return {
    suggestion: pipelinePack(buckets.suggestion),
    awaitingClient: pipelinePack(buckets.awaitingClient),
    review: pipelinePack(buckets.review),
    gm: pipelinePack(buckets.gm),
    revised: pipelinePack(buckets.revised),
    boInternal,
    documentation,
    track: {
      submitted: pipelinePack(track.submitted),
      technical: pipelinePack(track.technical),
      financial: pipelinePack(track.financial),
      total: submitted.length,
      won: buckets.won.length,
    },
  };
}

export function groupBoQuotations(jobs = []) {
  const groups = { review: [], awaitingClient: [], revisedQuote: [], gm: [] };
  for (const job of jobs || []) {
    if (job?.status === QUOTATION_REVIEW) groups.review.push(job);
    else if (job?.status === 'AWAITING_CLIENT') groups.awaitingClient.push(job);
    else if (job?.status === CLIENT_QUOTE_APPROVAL) groups.revisedQuote.push(job);
    else if (job?.status === GM_QUOTE_APPROVAL) groups.gm.push(job);
  }
  return groups;
}

export function canResolveBoQuery(actor) {
  const key = matchDesignation(actor?.designation) || matchDesignation(actor?.role);
  return key === DESIGNATIONS.BO_TL || key === DESIGNATIONS.BO_MEMBER;
}
