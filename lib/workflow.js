import { ObjectId } from 'mongodb';
import { getDb } from '@/lib/db';
import { DESIGNATIONS } from '@/lib/designations';
import { QUOTATION_REVIEW, GM_QUOTE_APPROVAL, CLIENT_QUOTE_APPROVAL, extractBidTimelineDates } from '@/lib/bo-team';
import { deleteR2Key } from '@/lib/cloudflare-r2';
import { TRACKING_LABELS, TRACKING_STAGES, normalizeTrackingStatus, parseTrackingStatus } from '@/lib/tracking-status';

export { TRACKING_STAGES, normalizeTrackingStatus, parseTrackingStatus };

export const JOB_STATUS = {
  AWAITING_PUBLISH: 'AWAITING_PUBLISH',
  LIVE: 'LIVE',
  AWAITING_CLIENT: 'AWAITING_CLIENT',
  QUOTATION_REVIEW,
  GM_QUOTE_APPROVAL,
  CLIENT_QUOTE_APPROVAL,
  MD_CHECKLIST: 'MD_CHECKLIST',
  TL_ASSIGN: 'TL_ASSIGN',
  MAKER_PREP: 'MAKER_PREP',
  TL_QC: 'TL_QC',
  GM_QC: 'GM_QC',
  MD_SUBMIT: 'MD_SUBMIT',
  AWAITING_RECEIPT: 'AWAITING_RECEIPT',
  SUBMITTED: 'SUBMITTED',
  WON: 'WON',
};

export const DISPLAY_STATUS = {
  PENDING_APPROVAL: 'Pending Approval',
  IN_PROGRESS: 'In Progress',
  SUBMITTED: 'Submitted',
  TECHNICAL_EVALUATION: TRACKING_LABELS.TECHNICAL_EVALUATION,
  FINANCIAL_EVALUATION: TRACKING_LABELS.FINANCIAL_EVALUATION,
  BID_AWARDED: TRACKING_LABELS.BID_AWARDED,
  WON: TRACKING_LABELS.WON,
};

export const INTERNAL_BOARD_STATUSES = [
  JOB_STATUS.MD_CHECKLIST,
  JOB_STATUS.TL_ASSIGN,
  JOB_STATUS.MAKER_PREP,
  JOB_STATUS.TL_QC,
  JOB_STATUS.GM_QC,
  JOB_STATUS.MD_SUBMIT,
  JOB_STATUS.AWAITING_RECEIPT,
];

export const SUBMITTED_BOARD_STATUSES = [JOB_STATUS.SUBMITTED];

export const QUOTATION_BOARD_STATUSES = [
  JOB_STATUS.QUOTATION_REVIEW,
  JOB_STATUS.GM_QUOTE_APPROVAL,
  JOB_STATUS.CLIENT_QUOTE_APPROVAL,
];

export const BO_VISIBLE_STATUSES = [
  JOB_STATUS.LIVE,
  JOB_STATUS.AWAITING_CLIENT,
  JOB_STATUS.QUOTATION_REVIEW,
  JOB_STATUS.GM_QUOTE_APPROVAL,
  JOB_STATUS.CLIENT_QUOTE_APPROVAL,
  JOB_STATUS.MD_CHECKLIST,
  JOB_STATUS.TL_ASSIGN,
  JOB_STATUS.MAKER_PREP,
  JOB_STATUS.TL_QC,
  JOB_STATUS.GM_QC,
  JOB_STATUS.MD_SUBMIT,
  JOB_STATUS.AWAITING_RECEIPT,
  JOB_STATUS.SUBMITTED,
  JOB_STATUS.WON,
];

export const GM_VISIBLE_STATUSES = [
  JOB_STATUS.LIVE,
  JOB_STATUS.AWAITING_CLIENT,
  JOB_STATUS.QUOTATION_REVIEW,
  JOB_STATUS.GM_QUOTE_APPROVAL,
  JOB_STATUS.CLIENT_QUOTE_APPROVAL,
  JOB_STATUS.MD_CHECKLIST,
  JOB_STATUS.TL_ASSIGN,
  JOB_STATUS.MAKER_PREP,
  JOB_STATUS.TL_QC,
  JOB_STATUS.GM_QC,
  JOB_STATUS.MD_SUBMIT,
  JOB_STATUS.AWAITING_RECEIPT,
  JOB_STATUS.SUBMITTED,
  JOB_STATUS.WON,
];

export const CLIENT_VISIBLE_STATUSES = [
  JOB_STATUS.AWAITING_CLIENT,
  JOB_STATUS.QUOTATION_REVIEW,
  JOB_STATUS.GM_QUOTE_APPROVAL,
  JOB_STATUS.CLIENT_QUOTE_APPROVAL,
  JOB_STATUS.MD_CHECKLIST,
  JOB_STATUS.TL_ASSIGN,
  JOB_STATUS.MAKER_PREP,
  JOB_STATUS.TL_QC,
  JOB_STATUS.GM_QC,
  JOB_STATUS.MD_SUBMIT,
  JOB_STATUS.AWAITING_RECEIPT,
  JOB_STATUS.SUBMITTED,
  JOB_STATUS.WON,
];

const COLLECTION = 'workflow_jobs';
const ARCHIVE = 'workflow_archive';
const ALERTS = 'ops_alerts';

export async function ensureWorkflowIndexes(db) {
  const { ensureAppIndexes } = await import('@/lib/ensure-indexes');
  await ensureAppIndexes(db);
}

export function jobsCol(db) {
  return db.collection(COLLECTION);
}

export function asObjectId(id) {
  if (!id) return null;
  if (id instanceof ObjectId) return id;
  const s = String(id);
  return ObjectId.isValid(s) ? new ObjectId(s) : null;
}

export function actorLabel(actor) {
  if (!actor) return 'system';
  if (actor.role === 'MD') return actor.name || actor.email || 'MD';
  return actor.name || actor.empId || actor.email || 'staff';
}

export function pushHistory(job, { actor, action, from, to, note }) {
  const entry = {
    at: new Date(),
    by: actorLabel(actor),
    emp_id: actor?.empId || null,
    action,
    from: from || job.status,
    to: to || job.status,
    note: note || null,
  };
  return [...(job.history || []), entry];
}

function staffIdKey(value) {
  return String(value || '').trim().toLowerCase();
}

/** Employees who may move a submitted bid: the assignee plus anyone in its history. */
export function trackingEditorIds(job) {
  const ids = new Set();
  if (job?.assigned_emp_id) ids.add(String(job.assigned_emp_id));
  for (const entry of job?.history || []) if (entry?.emp_id) ids.add(String(entry.emp_id));
  return [...ids];
}

/** Team keys for a submitted bid: the job's TL plus the assignee's team. */
export function trackingTeamIds(job, assigneeTeamId = '') {
  const ids = new Set();
  for (const value of [job?.team_id, job?.routed_tl_emp_id, assigneeTeamId]) {
    const key = staffIdKey(value);
    if (key) ids.add(key);
  }
  return [...ids];
}

/** True when this actor may move a submitted bid: editor, same-team member, or that team's TL. */
export function canEditTracking(actor, job, teamIds = []) {
  if (!actor) return false;
  const role = String(actor.role || '').toUpperCase().replace(/[\s-]+/g, '_');
  const designation = String(actor.designation || '').toUpperCase().replace(/[\s-]+/g, '_');
  if (role === 'MD' || role === 'ADMIN') return false;
  if (designation === DESIGNATIONS.GM || role === 'GM' || role === 'GENERAL_MANAGER') return false;
  const me = staffIdKey(actor.empId);
  if (!me) return false;
  if (trackingEditorIds(job).map(staffIdKey).includes(me)) return true;
  const teams = (teamIds || []).map(staffIdKey).filter(Boolean);
  if (designation === DESIGNATIONS.DOC_TEAM_TL || designation === 'TL' || role === 'TL') {
    return teams.includes(me);
  }
  return teams.includes(staffIdKey(actor.teamId));
}

export async function createOpsAlert(db, { recipient_emp_id, type, message, job_id }) {
  if (!recipient_emp_id) return;
  await db.collection(ALERTS).insertOne({
    recipient_emp_id,
    type,
    message,
    job_id: job_id ? String(job_id) : null,
    status: 'OPEN',
    created_at: new Date(),
  });
}

function sameStaffId(a, b) {
  const left = String(a || '').trim();
  const right = String(b || '').trim();
  return Boolean(left) && left === right;
}

export function queueFilterForActor(actor) {
  if (!actor || (!actor.role && !actor.empId)) return { _id: { $exists: false } };
  if (actor.role === 'MD') return {};
  if (actor.designation === DESIGNATIONS.GM) {
    return { status: { $in: GM_VISIBLE_STATUSES } };
  }
  if (actor.designation === DESIGNATIONS.BO_TL || actor.designation === DESIGNATIONS.BO_MEMBER) {
    return { status: { $in: BO_VISIBLE_STATUSES } };
  }
  if (actor.designation === DESIGNATIONS.DOC_TEAM_TL) {
    return { $or: [{ team_id: actor.empId }, { routed_tl_emp_id: actor.empId }] };
  }
  if (actor.empId) {
    return { assigned_emp_id: actor.empId };
  }
  return { _id: { $exists: false } };
}

export function canSeeJob(actor, job) {
  if (!job) return false;
  if (actor?.role === 'MD') return true;
  if (job.status === JOB_STATUS.SUBMITTED && (actor?.role || actor?.empId)) return true;
  if (actor?.designation === DESIGNATIONS.GM) return GM_VISIBLE_STATUSES.includes(job.status);
  if (actor?.designation === DESIGNATIONS.BO_TL || actor?.designation === DESIGNATIONS.BO_MEMBER) {
    return BO_VISIBLE_STATUSES.includes(job.status);
  }
  if (actor?.designation === DESIGNATIONS.DOC_TEAM_TL) {
    return sameStaffId(job.team_id, actor.empId) || sameStaffId(job.routed_tl_emp_id, actor.empId);
  }
  if (actor?.empId) return sameStaffId(job.assigned_emp_id, actor.empId);
  return false;
}

export function sanitizeJobForAudience(job, audience = 'staff') {
  if (!job) return null;
  const base = {
    ...job,
    _id: String(job._id),
  };
  delete base.receipt_otp_hash;
  delete base.receipt_otp_expires_at;
  delete base.receipt_otp_attempts;
  delete base.receipt_otp_message_id;
  if (audience === 'client') {
    const publicDisplay = job.status === JOB_STATUS.CLIENT_QUOTE_APPROVAL
      ? 'Approve revised quotation'
      : [JOB_STATUS.AWAITING_CLIENT, JOB_STATUS.SUBMITTED, JOB_STATUS.WON].includes(job.status)
        ? job.display_status
        : DISPLAY_STATUS.IN_PROGRESS;
    const hasTender = Boolean(job.tender_id || job.tender_pdf);
    return {
      _id: base._id,
      bid_no: job.bid_no,
      title: job.title,
      tender_id: job.tender_id || job.tender_pdf?.tender_id || null,
      tender_date: job.tender_date || job.last_date || null,
      last_date: job.last_date || null,
      status: job.status === JOB_STATUS.AWAITING_CLIENT ? JOB_STATUS.AWAITING_CLIENT : job.status,
      display_status: publicDisplay,
      sow: job.sow ? { name: job.sow.name || 'SOW' } : null,
      quotation_required: job.quotation_required === true,
      quotation: (job.quotation?.r2_key || job.quotation?.pdf_base64 || job.quotation?.name)
        ? { name: job.quotation.name || 'Quotation' }
        : null,
      quotation_renovated: (job.quotation_renovated?.r2_key || job.quotation_renovated?.pdf_base64 || job.quotation_renovated?.name)
        ? { name: job.quotation_renovated.name || 'Revised quotation' }
        : null,
      client_quote_decision: job.client_quote_decision?.decision
        ? { decision: job.client_quote_decision.decision }
        : null,
      tender_pdf: hasTender
        ? { name: job.tender_pdf?.pdf_filename || job.tender_pdf?.name || `${job.bid_no || 'tender'}.pdf` }
        : null,
      receipt: job.receipt ? { name: job.receipt.name || 'Receipt' } : null,
      tracking_status: job.tracking_status || null,
      updated_at: job.updated_at || null,
      receipt_otp_required: job.receipt_otp_required === true,
      receipt_verification_status: job.receipt_verification_status || null,
      receipt_verified_at: job.receipt_verified_at || null,
      receipt_otp_last_sent_at: job.receipt_otp_last_sent_at || null,
    };
  }
  if (audience === 'md_public') {
    return {
      ...base,
      display_status: INTERNAL_BOARD_STATUSES.includes(job.status)
        ? DISPLAY_STATUS.IN_PROGRESS
        : job.display_status,
    };
  }
  const stripBlob = (slot) => {
    if (!slot || typeof slot !== 'object') return slot;
    const { pdf_base64, base64, ...meta } = slot;
    return meta;
  };
  if (base.quotation) base.quotation = stripBlob(base.quotation);
  if (base.quotation_renovated) base.quotation_renovated = stripBlob(base.quotation_renovated);
  if (base.quotation_reference) base.quotation_reference = stripBlob(base.quotation_reference);
  if (base.sow) base.sow = stripBlob(base.sow);
  if (base.checklist_file) base.checklist_file = stripBlob(base.checklist_file);
  if (base.receipt) base.receipt = stripBlob(base.receipt);
  if (base.tender_pdf) base.tender_pdf = stripBlob(base.tender_pdf);
  if (base.result_screenshot) base.result_screenshot = stripBlob(base.result_screenshot);
  if (Array.isArray(base.prep_files)) base.prep_files = base.prep_files.map(stripBlob);
  return base;
}

export async function loadJob(db, id) {
  const oid = asObjectId(id);
  if (!oid) return null;
  return jobsCol(db).findOne({ _id: oid });
}

export async function saveJob(db, id, patch) {
  const oid = asObjectId(id);
  await jobsCol(db).updateOne({ _id: oid }, { $set: { ...patch, updated_at: new Date() } });
  return loadJob(db, id);
}

export function displayAfterSubmit(tracking) {
  const stage = parseTrackingStatus(tracking);
  if (stage === DISPLAY_STATUS.WON) return DISPLAY_STATUS.WON;
  if (TRACKING_STAGES.includes(stage)) return stage;
  return DISPLAY_STATUS.SUBMITTED;
}

const ARCHIVED_FILE_FIELDS = [
  'sow', 'quotation', 'quotation_renovated', 'quotation_reference',
  'checklist', 'checklist_file', 'prep_files', 'prep_docs', 'prepared_docs', 'maker_docs',
  'receipt', 'tender_pdf',
];

function collectSlotKeys(value, keys) {
  if (!value) return;
  if (Array.isArray(value)) {
    value.forEach((item) => collectSlotKeys(item, keys));
    return;
  }
  if (typeof value === 'object') {
    if (value.r2_key) keys.add(String(value.r2_key));
    if (value.file_r2_key) keys.add(String(value.file_r2_key));
    if (value.pdf_r2_key) keys.add(String(value.pdf_r2_key));
  }
}

async function releaseArchivedFiles(db, job, oid) {
  const keys = new Set();
  for (const field of ARCHIVED_FILE_FIELDS) collectSlotKeys(job?.[field], keys);
  for (const key of keys) {
    if (!key.startsWith('workflow/')) continue;
    const or = ARCHIVED_FILE_FIELDS.flatMap((field) => [
      { [`${field}.r2_key`]: key },
      { [`${field}.file_r2_key`]: key },
      { [`${field}.pdf_r2_key`]: key },
    ]);
    const stillUsed = await db.collection(COLLECTION).findOne(
      { _id: { $ne: oid }, $or: or },
      { projection: { _id: 1 } },
    );
    if (!stillUsed) {
      try { await deleteR2Key(key); } catch { /* the archived row is still cleared */ }
    }
  }
}

export async function archiveLostJob(db, job, actor, options = {}) {
  const oid = asObjectId(job._id) || job._id;
  const archivedAt = new Date();
  const reason = String(options.reason || 'Lost').trim() || 'Lost';
  const dates = extractBidTimelineDates({ ...job, archived_at: archivedAt });
  const archived = {
    ...job,
    ...dates,
    _id: oid,
    updated_at: archivedAt,
    archived_at: archivedAt,
    archived_by: actorLabel(actor),
    archive_reason: reason,
  };
  for (const field of ARCHIVED_FILE_FIELDS) archived[field] = null;
  await releaseArchivedFiles(db, job, oid);
  await db.collection(ARCHIVE).replaceOne({ _id: oid }, archived, { upsert: true });
  const deleted = await jobsCol(db).deleteOne({ _id: oid });
  if (!deleted.deletedCount) {
    throw new Error('Archived copy saved but the live job could not be deleted from workflow_jobs.');
  }
  return archived;
}

export async function loadArchivedJob(db, id) {
  const oid = asObjectId(id);
  if (!oid) return null;
  return db.collection(ARCHIVE).findOne({ _id: oid });
}

export async function listArchivedJobs(db, limit = 200) {
  return db.collection(ARCHIVE).find({}).sort({ archived_at: -1 }).limit(limit).toArray();
}

export async function getDbReady() {
  const db = await getDb();
  await ensureWorkflowIndexes(db);
  return db;
}
