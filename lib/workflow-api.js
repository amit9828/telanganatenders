import { NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { findExistingClient, clientIdentFromRequest } from '@/lib/clients';
import { publishWorkflowEvent } from '@/lib/workflow-events';
import { recordStaffRevolt } from '@/lib/reports';
import { TRACKING_LABELS, TRACKING_ORDER, currentTrackingStage } from '@/lib/tracking-status';
import { DESIGNATIONS, matchDesignation, resolveStaffDesignation, resolveActorRole, resolveClientEmail, resolveClientSession, isGmActor } from '@/lib/staff-auth';
import { requestAuditMeta } from '@/lib/request-audit';
import { sendEmail, sendEmailSafe } from '@/lib/mailer';
import {
  appBaseUrl,
  quoteDecisionEmail,
  quotationAwaitingGmEmail,
  receiptAuditReportEmail,
  receiptOtpEmail,
  revisedQuotationClientEmail,
  submissionLifecycleEmail,
} from '@/lib/email-templates';
import {
  IMPERSONATION_BLOCK_MESSAGE,
  OTP_MAX_ATTEMPTS,
  OTP_TTL_MS,
  assertClientNotImpersonated,
  cooldownRemainingMs,
  generateOtp,
  hashOtp,
  isExpired,
  isLocked,
  lifecycleSnapshot,
  maskEmail,
  otpMatches,
} from '@/lib/receipt-otp';
import { uploadWorkflowDocument, deleteR2Key, fetchWorkflowDocumentBuffer, fetchTenderPDFBuffer } from '@/lib/cloudflare-r2';
import { canViewPrepFiles, prepLockLabel } from '@/lib/prep-access';
import { normalizeIsoDate } from '@/lib/doc-task-dates';
import { deactivateTasksForJob, deleteQuotationTaskForJob, ensureDocumentsTask, ensureQuotationTask, isDocTaskConflict, loadSuggestionMirror, retainJobsWithLiveClients, DOC_TASK_DUPLICATE } from '@/lib/doc-team-tasks';
import { suggestionBlock } from '@/lib/suggestion-policy';
import {
  JOB_STATUS,
  DISPLAY_STATUS,
  TRACKING_STAGES,
  parseTrackingStatus,
  INTERNAL_BOARD_STATUSES,
  SUBMITTED_BOARD_STATUSES,
  QUOTATION_BOARD_STATUSES,
  CLIENT_VISIBLE_STATUSES,
  queueFilterForActor,
  canSeeJob,
  sanitizeJobForAudience,
  pushHistory,
  trackingEditorIds,
  trackingTeamIds,
  canEditTracking,
  createOpsAlert,
  loadJob,
  saveJob,
  jobsCol,
  asObjectId,
  archiveLostJob,
  loadArchivedJob,
  listArchivedJobs,
  displayAfterSubmit,
  ensureWorkflowIndexes,
  actorLabel,
} from '@/lib/workflow';
import {
  actionStatusOk,
  buildBoTrackingEntry,
  buildQuery,
  buildQuotationLogEntry,
  canActOnBoJob,
  canResolveBoQuery,
  clientQuoteDecisionGuard,
  docsCompleteError,
  isQueryOverdue,
  selfClaimPatch,
  submitTenderError,
  mirrorTrackingStage,
  queryAlertRecipients,
  nextStatusFor,
  validateFinalResult,
  withQueryFlags,
  BO_RESULTS,
} from '@/lib/bo-team';

export const workflowRouteConfig = {
  runtime: 'nodejs',
  dynamic: 'force-dynamic',
  fetchCache: 'force-no-store',
};

// Vercel caps the whole serverless request at ~4.5MB. Stay under that so the
// handler can return a JSON error instead of an opaque platform 413.
export const WORKFLOW_MAX_UPLOAD_BYTES = 4 * 1024 * 1024;

function json(data, status = 200) {
  return NextResponse.json(data, {
    status,
    headers: {
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'Content-Type': 'application/json; charset=utf-8',
    },
  });
}

function deny(message, status = 403) {
  return json({ error: message }, status);
}

function isGm(actor) {
  return isGmActor(actor);
}
function isTl(actor) {
  return actor?.designation === DESIGNATIONS.DOC_TEAM_TL;
}
function isMember(actor) {
  return actor?.designation === DESIGNATIONS.DOC_TEAM_MEMBER && actor?.empId;
}
function isBoTlActor(actor) {
  return actor?.designation === DESIGNATIONS.BO_TL;
}
function isBo(actor) {
  return isBoTlActor(actor) || actor?.designation === DESIGNATIONS.BO_MEMBER;
}

async function requireStaffActor(request) {
  const actor = await resolveActorRole(request);
  if (!actor.role) return { actor: null, error: deny('Please sign in with a staff account.', 401) };
  return { actor, error: null };
}

function canPitch(actor) {
  return actor?.role === 'MD' || isBoTlActor(actor);
}

async function actorCanPitch(db, actor) {
  if (canPitch(actor)) return true;
  if (!actor?.empId && !actor?.email) return false;
  const emp = await db.collection('employees').findOne({
    $or: [
      ...(actor.empId ? [{ emp_id: actor.empId }] : []),
      ...(actor.email ? [{ email: String(actor.email).toLowerCase() }] : []),
    ],
    deleted: { $ne: true },
    active: { $ne: false },
  });
  return Boolean(emp && (matchDesignation(emp.designation) === DESIGNATIONS.BO_TL || matchDesignation(emp.role) === DESIGNATIONS.BO_TL));
}

function rawId(value) {
  if (value == null || value === '') return '';
  if (typeof value === 'object') {
    if (value.$oid) return String(value.$oid);
    if (value.oid) return String(value.oid);
    if (typeof value.toHexString === 'function') return value.toHexString();
  }
  return String(value).trim();
}

function parkedName(client, email) {
  return client?.company_name || client?.client_name || client?.name || email;
}

function isFreeLive(job) {
  if (!job || job.status !== JOB_STATUS.LIVE) return false;
  if (job.client_email) return false;
  if (job.parked_client_email) return false;
  if (job.sow) return false;
  return true;
}

async function findTenderDoc(db, body) {
  const tenderId = rawId(body.tender_id || body.id);
  const oid = asObjectId(tenderId);
  if (oid) {
    const byId = await db.collection('tenders').findOne({ _id: oid });
    if (byId) return byId;
  }
  if (tenderId) {
    const byStr = await db.collection('tenders').findOne({ _id: tenderId });
    if (byStr) return byStr;
  }
  if (body.bid_no) return db.collection('tenders').findOne({ bid_no: String(body.bid_no) });
  return null;
}

async function findClientDoc(db, body) {
  const email = String(body.client_email || '').trim();
  const clientId = String(body.client_id || '').trim();
  return (await findExistingClient(db, email)) || (await findExistingClient(db, clientId));
}

function safeDriveName(value, fallback = 'document.pdf') {
  const cleaned = String(value || '').replace(/[\\/:*?"<>|]/g, '-').trim();
  return cleaned || fallback;
}

async function bufferFromWorkflowSlot(slot, job = null) {
  if (!slot) return null;
  return fetchWorkflowDocumentBuffer(slot, { jobId: job?._id || job?.id || null });
}

function tenderPdfRef(tender) {
  if (!tender) return null;
  return {
    tender_id: String(tender._id),
    bid_no: tender.bid_no || null,
    pdf_url: tender.pdf_url || tender.file_url || null,
    pdf_r2_key: tender.pdf_r2_key || null,
    pdf_filename: tender.pdf_filename || `${tender.bid_no || 'tender'}.pdf`,
  };
}

function memberBelongsToTlTeam(member, job, actor) {
  if (!member) return false;
  const memberTeam = String(member.team_id || '').trim();
  if (!memberTeam) return false;
  const keys = [job?.team_id, job?.routed_tl_emp_id, actor?.empId]
    .map((value) => String(value || '').trim())
    .filter(Boolean);
  return keys.includes(memberTeam);
}

function decodePdfBase64(value) {
  if (!value) return null;
  const buf = Buffer.from(String(value).replace(/^data:[^;,]*(;base64)?,/, ''), 'base64');
  return buf.length ? buf : null;
}

export async function originalTenderPackFile(db, job) {
  const ref = job?.tender_pdf || {};
  if (ref.pdf_r2_key || ref.pdf_url || ref.r2_key || ref.url) {
    const fromJobRef = await fetchTenderPDFBuffer({
      pdf_url: ref.pdf_url || ref.url,
      pdf_filename: ref.pdf_filename || ref.name,
      pdf_r2_key: ref.pdf_r2_key || ref.r2_key,
    });
    if (fromJobRef?.length) {
      return { buffer: fromJobRef, name: ref.pdf_filename || ref.name || `${job.bid_no || 'tender'}.pdf` };
    }
  }
  const fromSlot = await fetchWorkflowDocumentBuffer({
    r2_key: ref.pdf_r2_key || ref.r2_key,
    file_r2_key: ref.pdf_r2_key || ref.r2_key,
    url: ref.pdf_url || ref.url,
    pdf_base64: ref.pdf_base64 || ref.base64,
    name: ref.pdf_filename || ref.name,
  }, { jobId: job?._id });
  if (fromSlot?.length) {
    return { buffer: fromSlot, name: ref.pdf_filename || ref.name || `${job.bid_no || 'tender'}.pdf` };
  }
  const fromInline = decodePdfBase64(ref.pdf_base64 || ref.base64);
  if (fromInline?.length) {
    return { buffer: fromInline, name: ref.pdf_filename || ref.name || `${job.bid_no || 'tender'}.pdf` };
  }
  if (String(job?.tender_id || '').startsWith('client-req:')) return null;
  const tender = await findTenderDoc(db, {
    tender_id: job.tender_id || ref.tender_id,
    bid_no: job.bid_no || ref.bid_no,
  });
  if (!tender) return null;
  const fromR2 = await fetchTenderPDFBuffer({
    pdf_url: tender.pdf_url,
    pdf_filename: tender.pdf_filename,
    pdf_r2_key: tender.pdf_r2_key,
  });
  if (fromR2?.length) {
    return { buffer: fromR2, name: tender.pdf_filename || `${job.bid_no || 'tender'}.pdf` };
  }
  if (tender.pdf_base64) {
    const buf = Buffer.from(String(tender.pdf_base64).replace(/^data:[^;,]*(;base64)?,/, ''), 'base64');
    if (buf.length) {
      return { buffer: buf, name: tender.pdf_filename || `${job.bid_no || 'tender'}.pdf` };
    }
  }
  return null;
}

function liveJobDoc(actor, tender, extra = {}) {
  return {
    status: JOB_STATUS.LIVE,
    display_status: null,
    team_id: null,
    routed_tl_emp_id: null,
    assigned_emp_id: null,
    assigned_emp_name: null,
    created_by_tl: actorLabel(actor),
    title: extra.title || tender.title || '',
    notes: extra.notes || '',
    tender_id: String(tender._id),
    bid_no: tender.bid_no || extra.bid_no || null,
    last_date: tender.last_date || null,
    department: tender.department || null,
    district: tender.district || null,
    tender_pdf: tenderPdfRef(tender),
    sow: null,
    checklist_file: null,
    prep_files: [],
    bounced_slots: [],
    receipt: null,
    client_email: null,
    client_name: null,
    parked_client_email: null,
    parked_client_name: null,
    parked_at: null,
    parked_by: null,
    suggested_by: null,
    history: [],
    created_at: new Date(),
    updated_at: new Date(),
  };
}

async function cloneLiveShell(db, actor, job) {
  const clone = {
    status: JOB_STATUS.LIVE,
    display_status: null,
    team_id: job.team_id || null,
    routed_tl_emp_id: job.routed_tl_emp_id || null,
    assigned_emp_id: job.assigned_emp_id || null,
    assigned_emp_name: job.assigned_emp_name || null,
    created_by_tl: job.created_by_tl,
    title: job.title,
    notes: job.notes || '',
    tender_id: job.tender_id,
    bid_no: job.bid_no,
    last_date: job.last_date,
    tender_date: job.tender_date,
    department: job.department,
    district: job.district,
    tender_pdf: job.tender_pdf || null,
    sow: null,
    checklist_file: null,
    prep_files: [],
    bounced_slots: [],
    receipt: null,
    client_email: null,
    client_name: null,
    parked_client_email: null,
    parked_client_name: null,
    parked_at: null,
    parked_by: null,
    suggested_by: null,
    cloned_from: String(job._id),
    history: [],
    created_at: new Date(),
    updated_at: new Date(),
  };
  clone.history = pushHistory(clone, { actor, action: 'clone', to: JOB_STATUS.LIVE, note: `from ${job._id}` });
  const result = await jobsCol(db).insertOne(clone);
  return { ...clone, _id: result.insertedId };
}

async function parkOnto(db, actor, job, client) {
  const email = String(client.email || '').trim().toLowerCase();
  let target = job;
  const occupied = target.status === JOB_STATUS.AWAITING_CLIENT
    || target.client_email
    || (target.parked_client_email && target.parked_client_email !== email);
  if (occupied) {
    target = await cloneLiveShell(db, actor, target);
  }
  if (target.parked_client_email === email && target.status === JOB_STATUS.LIVE && !target.sow) {
    return target;
  }
  return saveJob(db, target._id, {
    parked_client_email: email,
    parked_client_name: parkedName(client, email),
    parked_client_id: client.client_id || null,
    parked_at: new Date(),
    parked_by: actor.empId || actor.role || 'BO',
    ...(isBoTlActor(actor) && actor.empId ? { bo_team_id: actor.empId } : {}),
    history: pushHistory(target, { actor, action: 'park_client', note: email }),
  });
}

/** Every live workflow job for this client and tender (by tender id or bid number). */
async function findClientJobs(db, { tenderId, bidNo, email }) {
  const mail = String(email || '').trim().toLowerCase();
  if (!mail) return [];
  const refs = [];
  if (tenderId) refs.push({ tender_id: String(tenderId) });
  if (bidNo) refs.push({ bid_no: String(bidNo) });
  if (!refs.length) return [];
  return jobsCol(db).find({
    $and: [
      { $or: refs },
      { $or: [{ client_email: mail }, { parked_client_email: mail }] },
    ],
  }, { projection: { _id: 1, status: 1, archived_at: 1, archive_reason: 1, deleted: 1 } }).toArray();
}

const SUGGESTION_LOGS = 'client_suggestion_logs';

async function decideSuggestionLog(db, jobId, email, patch) {
  try {
    const latest = await db.collection(SUGGESTION_LOGS).find({
      job_id: String(jobId),
      client_email: String(email || '').toLowerCase(),
      decision: 'PENDING',
    }).sort({ suggested_at: -1 }).limit(1).toArray();
    if (latest[0]) await db.collection(SUGGESTION_LOGS).updateOne({ _id: latest[0]._id }, { $set: patch });
  } catch (err) {
    console.error('[suggestion-log] decision update failed:', err?.message || err);
  }
}

async function ensureAndPark(db, actor, tender, client, extra = {}) {
  const tenderId = String(tender._id);
  const email = String(client.email || '').trim().toLowerCase();
  const samePark = await jobsCol(db).findOne({
    tender_id: tenderId,
    status: JOB_STATUS.LIVE,
    parked_client_email: email,
  });
  if (samePark && !samePark.sow) return samePark;

  const freeLive = await jobsCol(db).findOne({
    tender_id: tenderId,
    status: JOB_STATUS.LIVE,
    $and: [
      { $or: [{ parked_client_email: { $exists: false } }, { parked_client_email: null }, { parked_client_email: '' }] },
      { $or: [{ client_email: { $exists: false } }, { client_email: null }, { client_email: '' }] },
    ],
  });
  if (freeLive && isFreeLive(freeLive)) {
    const parked = await parkOnto(db, actor, freeLive, client);
    if (extra.title && !String(parked.title || '').trim()) {
      return saveJob(db, parked._id, { title: extra.title });
    }
    return parked;
  }

  const any = await jobsCol(db).findOne({
    tender_id: tenderId,
    status: { $in: [JOB_STATUS.LIVE, JOB_STATUS.AWAITING_CLIENT] },
  });
  if (any) {
    const cloned = await cloneLiveShell(db, actor, any);
    return parkOnto(db, actor, cloned, client);
  }

  const job = liveJobDoc(actor, tender, { notes: 'Parked on Suggestion Bar', title: extra.title, bid_no: extra.bid_no });
  job.history = pushHistory(job, { actor, action: 'md_forward_gm', to: JOB_STATUS.LIVE });
  const result = await jobsCol(db).insertOne(job);
  return parkOnto(db, actor, { ...job, _id: result.insertedId }, client);
}

function clientRequestPdfRef(req, tenderId) {
  if (!req) return null;
  const hasFile = Boolean(req.file_r2_key || req.file_url || req.file_base64);
  if (!hasFile) return null;
  const name = req.file_name || `${req.link_or_id || 'attachment'}.pdf`;
  return {
    tender_id: tenderId,
    bid_no: req.link_or_id || null,
    pdf_url: req.file_url || null,
    pdf_r2_key: req.file_r2_key || null,
    pdf_filename: name,
    name,
    ...(req.file_base64 ? { pdf_base64: req.file_base64 } : {}),
  };
}

export async function parkClientBidSupport(db, actor, req) {
  const email = String(req?.client_email || '').trim().toLowerCase();
  const client = (await findExistingClient(db, email))
    || (await findExistingClient(db, req?.client_id));
  if (!client) return { error: 'Client not found.', status: 404 };

  await ensureWorkflowIndexes(db);
  const link = String(req.link_or_id || '').trim();
  const title = String(req.description || '').split('\n')[0].slice(0, 180) || link || 'Client bid request';

  const catalog = await findTenderDoc(db, { tender_id: link, bid_no: link });
  if (catalog) {
    const parked = await ensureAndPark(db, actor, catalog, client, {
      title: catalog.title || title,
      bid_no: catalog.bid_no || link,
    });
    return { job: parked, client };
  }

  const requestId = String(req._id);
  const tenderId = `client-req:${requestId}`;
  const parkedEmail = String(client.email || email).trim().toLowerCase();
  const samePark = await jobsCol(db).findOne({
    tender_id: tenderId,
    status: JOB_STATUS.LIVE,
    parked_client_email: parkedEmail,
  });
  if (samePark) return { job: samePark, client };

  const job = {
    status: JOB_STATUS.LIVE,
    display_status: null,
    team_id: null,
    routed_tl_emp_id: null,
    assigned_emp_id: null,
    assigned_emp_name: null,
    created_by_tl: actorLabel(actor),
    title,
    notes: [req.description, link && link !== title ? `Reference: ${link}` : '']
      .filter(Boolean)
      .join('\n\n'),
    tender_id: tenderId,
    bid_no: link || null,
    last_date: null,
    department: null,
    district: null,
    tender_pdf: clientRequestPdfRef(req, tenderId),
    sow: null,
    checklist_file: null,
    prep_files: [],
    bounced_slots: [],
    receipt: null,
    client_email: null,
    client_name: null,
    client_request_id: requestId,
    parked_client_email: parkedEmail,
    parked_client_name: parkedName(client, parkedEmail),
    parked_client_id: client.client_id || req.client_id || null,
    parked_at: new Date(),
    parked_by: actor.empId || actor.role || 'GM',
    suggested_by: { emp_id: actor.empId || null, name: actor.name || null, email: actor.email || null },
    history: [],
    created_at: new Date(),
    updated_at: new Date(),
  };
  job.history = pushHistory(job, { actor, action: 'park_client', to: JOB_STATUS.LIVE, note: parkedEmail });
  const result = await jobsCol(db).insertOne(job);
  return { job: { ...job, _id: result.insertedId }, client };
}

async function fileFromForm(form, field = 'file') {
  const file = form.get(field);
  if (!file || typeof file === 'string' || typeof file.arrayBuffer !== 'function') return null;
  const buf = Buffer.from(await file.arrayBuffer());
  if (!buf.length) return null;
  return { buffer: buf, name: file.name || 'document.pdf', type: file.type || 'application/pdf' };
}

function isPdfBuffer(buffer) {
  if (!buffer || !Buffer.isBuffer(buffer) || buffer.length < 5) return false;
  return buffer.subarray(0, 5).toString('latin1') === '%PDF-';
}

function requirePdfFile(file, label = 'PDF') {
  if (!file) return `${label} is required.`;
  if (file.buffer.length > WORKFLOW_MAX_UPLOAD_BYTES) {
    return `${label} must be under 4MB. Larger files are rejected by the host (413) before upload can finish.`;
  }
  if (!isPdfBuffer(file.buffer)) return `${label} must be a valid PDF file.`;
  return null;
}

async function uploadSlot(jobId, file, hint) {
  const uploaded = await uploadWorkflowDocument(file.buffer, file.name, {
    jobId,
    contentType: file.type,
  });
  if (uploaded?.key) {
    return { r2_key: uploaded.key, url: uploaded.url, name: file.name, kind: hint || 'other' };
  }
  // R2 is staging only. Keep bytes on the job so Confirm can still pack Drive.
  // Staff sanitize strips pdf_base64 from queue JSON.
  console.warn('[workflow] R2 upload failed; storing document on the job for Drive pack.');
  return {
    r2_key: null,
    url: null,
    name: file.name,
    kind: hint || 'other',
    pdf_base64: file.buffer.toString('base64'),
  };
}

function bidDriveFolderName(job) {
  const bid = String(job?.bid_no || '').trim();
  const title = String(job?.title || '').trim();
  if (bid && title) return safeDriveName(`${bid} - ${title}`, 'Tender');
  return safeDriveName(bid || title, 'Tender');
}

async function collectDrivePackFiles(db, job, receiptBuf, receiptName) {
  const packFiles = [];
  const tenderFile = await originalTenderPackFile(db, job);
  if (!tenderFile?.buffer?.length) {
    return { error: 'Original tender PDF is missing. Drive pack cannot complete.' };
  }
  packFiles.push({
    buffer: tenderFile.buffer,
    name: `Tender - ${safeDriveName(tenderFile.name, `${job.bid_no || 'tender'}.pdf`)}`,
    slot: 'tender',
  });

  const sowBuf = await bufferFromWorkflowSlot(job.sow, job);
  if (!sowBuf?.length) return { error: 'SOW PDF is missing. Drive pack cannot complete.' };
  packFiles.push({ buffer: sowBuf, name: `SOW - ${safeDriveName(job.sow?.name, 'sow.pdf')}`, slot: 'sow' });

  const checkBuf = await bufferFromWorkflowSlot(job.checklist_file, job);
  if (!checkBuf?.length) return { error: 'Checklist PDF is missing. Drive pack cannot complete.' };
  packFiles.push({
    buffer: checkBuf,
    name: `Checklist - ${safeDriveName(job.checklist_file?.name, 'checklist.pdf')}`,
    slot: 'checklist',
  });

  const prep = Array.isArray(job.prep_files) ? job.prep_files : [];
  if (!prep.length) return { error: 'Employee prep documents are missing. Drive pack cannot complete.' };
  for (let i = 0; i < prep.length; i += 1) {
    const slot = prep[i];
    const buf = await bufferFromWorkflowSlot(slot, job);
    if (!buf?.length) {
      return { error: `Could not read employee prep file ${slot.name || i + 1} for Drive push.` };
    }
    packFiles.push({ buffer: buf, name: `Prep ${i + 1} - ${safeDriveName(slot.name, `prep-${i + 1}.pdf`)}`, slot: 'prep' });
  }

  // An attached quotation is always packed, even when the tender did not require one.
  if (job.quotation_required || job.quotation) {
    const quoteBuf = job.quotation ? await bufferFromWorkflowSlot(job.quotation, job) : null;
    if (!quoteBuf?.length) return { error: 'Client quotation PDF is missing. Drive pack cannot complete.' };
    packFiles.push({
      buffer: quoteBuf,
      name: `Quotation - ${safeDriveName(job.quotation?.name, 'quotation.pdf')}`,
      slot: 'quotation',
    });
  }

  if (job.quotation_branch === 'RENOVATED' && job.client_quote_decision?.decision === 'APPROVED' && job.quotation_renovated) {
    const renovatedBuf = await bufferFromWorkflowSlot(job.quotation_renovated, job);
    if (renovatedBuf?.length) {
      packFiles.push({
        buffer: renovatedBuf,
        name: `Renovated Quotation - ${safeDriveName(job.quotation_renovated?.name, 'renovated-quotation.pdf')}`,
        slot: 'quotation_renovated',
      });
    }
  }

  if (!receiptBuf?.length) return { error: 'Upload the Submission Receipt PDF first.' };
  packFiles.push({
    buffer: receiptBuf,
    name: `Receipt - ${safeDriveName(receiptName || job.receipt?.name, 'receipt.pdf')}`,
    slot: 'receipt',
  });
  return { packFiles };
}

export async function handleQueueGet(request) {
  const { actor, error } = await requireStaffActor(request);
  if (error) return error;
  const db = await getDb();
  const board = request.nextUrl.searchParams.get('board') || 'all';
  if (board === 'suggestion-mirror') {
    if (actor.role !== 'MD' && !isGm(actor)) return deny('Only MD or GM can open Team Activity.', 403);
    const { jobs } = await loadSuggestionMirror(db);
    const safe = jobs.map((job) => sanitizeJobForAudience(job, 'staff'));
    return json({
      jobs: safe,
      page: 1,
      limit: safe.length || 1,
      total: safe.length,
      totalPages: 1,
      hasMore: false,
    });
  }
  let filter;
  if (board === 'suggestions') {
    filter = { status: JOB_STATUS.AWAITING_CLIENT };
  } else if (board === 'parked') {
    filter = {
      status: JOB_STATUS.LIVE,
      parked_client_email: { $exists: true, $nin: [null, ''] },
    };
  } else if (board === 'submitted') {
    filter = { status: { $in: SUBMITTED_BOARD_STATUSES } };
  } else if (board === 'quotation') {
    const statuses = isBo(actor)
      ? [...QUOTATION_BOARD_STATUSES, JOB_STATUS.AWAITING_CLIENT]
      : QUOTATION_BOARD_STATUSES;
    filter = { ...queueFilterForActor(actor), status: { $in: statuses } };
  } else if (board === 'bo_submitted') {
    filter = { ...queueFilterForActor(actor), status: { $in: SUBMITTED_BOARD_STATUSES } };
  } else if (board === 'bo_queries') {
    filter = {
      ...queueFilterForActor(actor),
      'queries.status': 'OPEN',
    };
  } else {
    filter = queueFilterForActor(actor);
    if (board === 'internal') filter.status = { $in: INTERNAL_BOARD_STATUSES };
    else if (board === 'winning') filter.status = JOB_STATUS.WON;
    else if (board === 'live') {
      filter.status = JOB_STATUS.LIVE;
      filter.$and = [
        ...(filter.$and || []),
        { $or: [{ parked_client_email: { $exists: false } }, { parked_client_email: null }, { parked_client_email: '' }] },
      ];
    } else if (board === 'awaiting_publish') filter.status = JOB_STATUS.AWAITING_PUBLISH;
  }
  const limit = Math.min(200, Math.max(1, Number(request.nextUrl.searchParams.get('limit')) || 100));
  const page = Math.max(1, Number(request.nextUrl.searchParams.get('page')) || 1);
  const skip = (page - 1) * limit;
  const projection = {
    'tender_pdf.pdf_base64': 0,
    'sow.pdf_base64': 0,
    'checklist_file.pdf_base64': 0,
    'quotation.pdf_base64': 0,
    'quotation_renovated.pdf_base64': 0,
    'quotation_reference.pdf_base64': 0,
    'receipt.pdf_base64': 0,
    'result_screenshot.pdf_base64': 0,
    'prep_files.pdf_base64': 0,
  };
  const submittedBoard = board === 'submitted';
  if (!submittedBoard) projection.history = 0;
  const col = jobsCol(db);
  const dateSort = board === 'parked' || board === 'suggestions' || request.nextUrl.searchParams.get('sort') === 'last_date';
  let total;
  let jobs;
  if (dateSort) {
    let matched = await col.find(filter, { projection }).toArray();
    if (board === 'parked' || board === 'suggestions') {
      matched = (await retainJobsWithLiveClients(db, matched)).jobs;
    }
    matched.sort((a, b) => {
      const aKey = normalizeIsoDate(a?.last_date) || '';
      const bKey = normalizeIsoDate(b?.last_date) || '';
      if (!aKey && !bKey) return 0;
      if (!aKey) return 1;
      if (!bKey) return -1;
      return aKey < bKey ? -1 : aKey > bKey ? 1 : 0;
    });
    total = matched.length;
    jobs = matched.slice(skip, skip + limit);
  } else {
    [total, jobs] = await Promise.all([
      col.countDocuments(filter),
      col.find(filter, { projection }).sort({ updated_at: -1, created_at: -1 }).skip(skip).limit(limit).toArray(),
    ]);
  }
  const totalPages = Math.max(1, Math.ceil(total / limit) || 1);
  if (submittedBoard) {
    const assigneeIds = [...new Set(jobs.map((j) => j.assigned_emp_id).filter(Boolean).map(String))];
    const assignees = assigneeIds.length
      ? await db.collection('employees').find(
        { emp_id: { $in: assigneeIds } },
        { projection: { emp_id: 1, team_id: 1 } },
      ).toArray()
      : [];
    const teamByEmp = new Map(assignees.map((emp) => [String(emp.emp_id), emp.team_id || '']));
    jobs = jobs.map(({ history, ...rest }) => ({
      ...rest,
      tracking_editors: trackingEditorIds({ ...rest, history }),
      tracking_team_ids: trackingTeamIds(rest, teamByEmp.get(String(rest.assigned_emp_id || '')) || ''),
    }));
  }
  if (board === 'bo_queries') {
    const rank = (row) => {
      const open = (row.queries || []).filter((query) => query.status === 'OPEN');
      if (open.some((query) => query.escalated)) return 0;
      if (open.some((query) => isQueryOverdue(query))) return 1;
      return 2;
    };
    jobs.sort((a, b) => rank(a) - rank(b));
    jobs = jobs.map((row) => ({
      ...row,
      queries: (row.queries || []).map((query) => withQueryFlags(query)),
    }));
  }
  return json({
    jobs: jobs.map((j) => sanitizeJobForAudience(j, 'staff')),
    page,
    limit,
    total,
    totalPages,
    hasMore: page < totalPages,
  });
}

export async function handleJobsGet(request) {
  return handleQueueGet(request);
}

export async function handleJobsPost(request) {
  const { actor, error } = await requireStaffActor(request);
  if (error) return error;
  const body = await request.json().catch(() => ({}));

  const clientEmail = String(body.client_email || '').trim().toLowerCase();
  const clientId = String(body.client_id || '').trim();
  const isClientPitch = Boolean(clientEmail || clientId);
  const tenderRef = rawId(body.tender_id || body.id) || String(body.bid_no || '').trim();

  // Park a client onto the Suggestion Bar. Never attach SOW here — GM sends SOW later.
  if (isClientPitch) {
    const db = await getDb();
    await ensureWorkflowIndexes(db);
    if (!isBoTlActor(actor)) {
      return deny('Only a BO Team Lead can park a tender on the Suggestion Bar.', 403);
    }
    const tender = await findTenderDoc(db, body);
    if (!tender) return deny('Tender not found.', 404);
    const client = await findClientDoc(db, body);
    if (!client) return deny('Client not found.', 404);
    const { canParticipate } = await import('@/lib/billing-access');
    if (!canParticipate(client)) {
      return deny('This client needs a participate plan or bid balance before a tender can be suggested.', 403);
    }
    const pitchEmail = String(client.email || '').trim().toLowerCase();
    const clientJobs = await findClientJobs(db, { tenderId: tender._id, bidNo: tender.bid_no, email: pitchEmail });
    const blocked = suggestionBlock({ jobs: clientJobs, lastDate: tender.last_date });
    if (blocked) return deny(blocked.error, blocked.code === 'OUTDATED' ? 400 : 409);
    const parked = await ensureAndPark(db, actor, tender, client, { title: body.title, bid_no: body.bid_no });
    try {
      await ensureQuotationTask(db, {
        ...parked,
        client_email: parked.client_email || parked.parked_client_email || client.email,
        bid_no: parked.bid_no || tender.bid_no,
        last_date: parked.last_date || tender.last_date,
      }, client);
    } catch (err) {
      if (!isDocTaskConflict(err)) {
        console.error('[doc-tasks] park bridge failed:', err?.message || err);
        return deny(err.message || 'Doc team sheet update failed.', 500);
      }
      console.error('[doc-tasks] parked bid already on the sheet:', parked.bid_no || tender.bid_no);
    }
    return json({ success: true, job: sanitizeJobForAudience(parked, 'staff') });
  }

  if (tenderRef) {
    const db = await getDb();
    await ensureWorkflowIndexes(db);
    if (!(await actorCanPitch(db, actor))) {
      return deny('Only MD or a BO Team Lead can forward a live tender.', 403);
    }
    const tender = await findTenderDoc(db, body);
    if (!tender) return deny('Tender not found.', 404);
    const tenderId = String(tender._id);
    const existing = await jobsCol(db).findOne({
      tender_id: tenderId,
      status: JOB_STATUS.LIVE,
      $and: [
        { $or: [{ parked_client_email: { $exists: false } }, { parked_client_email: null }, { parked_client_email: '' }] },
        { $or: [{ client_email: { $exists: false } }, { client_email: null }, { client_email: '' }] },
      ],
    });
    if (existing) {
      return json({ success: true, job: sanitizeJobForAudience(existing, 'staff'), reused: true });
    }
    const job = liveJobDoc(actor, tender, { title: body.title, bid_no: body.bid_no, notes: 'Forwarded to GM Suggestion Module' });
    job.history = pushHistory(job, { actor, action: 'md_forward_gm', to: JOB_STATUS.LIVE });
    const result = await jobsCol(db).insertOne(job);
    return json({ success: true, job: sanitizeJobForAudience({ ...job, _id: result.insertedId }, 'staff') }, 201);
  }

  if (!isTl(actor) && actor.role !== 'MD') return deny('Only a Doc Team TL can create a task.');
  const assignedEmpId = String(body.assigned_emp_id || '').trim();
  if (!assignedEmpId) return deny('Select a team member.', 400);

  const db = await getDb();
  await ensureWorkflowIndexes(db);
  const member = await db.collection('employees').findOne({ emp_id: assignedEmpId });
  if (!member) return deny('Team member not found.', 404);

  const teamId = actor.role === 'MD' ? (body.team_id || member.team_id || assignedEmpId) : actor.empId;
  if (actor.role !== 'MD' && member.team_id !== actor.empId) {
    return deny('You can only assign members in your own team.');
  }

  const job = {
    status: JOB_STATUS.AWAITING_PUBLISH,
    display_status: null,
    team_id: teamId,
    routed_tl_emp_id: actor.role === 'MD' ? (body.routed_tl_emp_id || teamId) : actor.empId,
    assigned_emp_id: assignedEmpId,
    assigned_emp_name: member.name || assignedEmpId,
    created_by_tl: actor.empId || actor.email,
    title: body.title || 'Check Drive / Publish tender',
    notes: body.notes || '',
    tender_id: null,
    bid_no: null,
    sow: null,
    checklist_file: null,
    prep_files: [],
    bounced_slots: [],
    receipt: null,
    client_email: null,
    suggested_by: null,
    history: [],
    created_at: new Date(),
    updated_at: new Date(),
  };
  job.history = pushHistory(job, { actor, action: 'create_task', to: JOB_STATUS.AWAITING_PUBLISH, note: job.notes });
  const result = await jobsCol(db).insertOne(job);
  await createOpsAlert(db, {
    recipient_emp_id: assignedEmpId,
    type: 'WORK_ASSIGNED',
    message: `Work assigned: ${job.title}. Check Drive, then publish from your desk.`,
    job_id: result.insertedId,
  });
  return json({ success: true, job: sanitizeJobForAudience({ ...job, _id: result.insertedId }, 'staff') }, 201);
}

export async function handleJobGet(request, id) {
  const db = await getDb();
  const job = await loadJob(db, id);
  if (!job) return deny('Job not found.', 404);

  const clientEmail = await resolveClientEmail(request);
  if (clientEmail && String(job.client_email || '').toLowerCase() === clientEmail) {
    return json({ job: sanitizeJobForAudience(job, 'client') });
  }

  const { actor, error } = await requireStaffActor(request);
  if (error) return error;
  if (!canSeeJob(actor, job)) return deny('Not allowed to view this job.');
  return json({ job: sanitizeJobForAudience(job, 'staff') });
}

function workflowSlotKeys(job) {
  const keys = [];
  const push = (slot) => {
    if (slot?.r2_key) keys.push(slot.r2_key);
  };
  push(job?.sow);
  push(job?.checklist_file);
  push(job?.receipt);
  for (const file of job?.prep_files || []) push(file);
  return keys;
}

export async function handleJobDelete(request, id) {
  const { actor, error } = await requireStaffActor(request);
  if (error) return error;
  if (actor.role !== 'MD') return deny('Only MD can delete a workflow card.', 403);

  const db = await getDb();
  let deleteReason = '';
  try {
    const url = new URL(request.url);
    deleteReason = String(url.searchParams.get('reason') || '').trim();
    if (!deleteReason && String(request.headers.get('content-type') || '').includes('application/json')) {
      const body = await request.clone().json();
      deleteReason = String(body?.reason || '').trim();
    }
  } catch { /* optional */ }
  let job = await loadJob(db, id);
  if (!job) job = await loadArchivedJob(db, id);
  if (!job) return deny('Job not found.', 404);

  const oid = asObjectId(id) || job._id;
  for (const key of workflowSlotKeys(job)) {
    try { await deleteR2Key(key); } catch { /* still remove the card */ }
  }
  await jobsCol(db).deleteOne({ _id: oid });
  await db.collection('workflow_archive').deleteOne({ _id: oid });
  try { await deactivateTasksForJob(db, oid, deleteReason ? `deleted: ${deleteReason}` : 'job deleted'); } catch (err) {
    console.error('[doc-tasks] job delete cleanup failed:', err?.message || err);
  }
  const { buildDeleteAudit } = await import('@/lib/bo-team');
  await db.collection('delete_audit_log').insertOne({
    ...buildDeleteAudit(actor, deleteReason),
    collection: 'workflow_jobs',
    target: String(id),
    status: job.status || null,
  }).catch((err) => console.error('[delete-audit]', err?.message || err));
  return json({ success: true, deleted: true, status: job.status || null });
}

export async function handlePublishAttach(request, id) {
  const { actor, error } = await requireStaffActor(request);
  if (error) return error;
  const db = await getDb();
  const job = await loadJob(db, id);
  if (!job) return deny('Job not found.', 404);
  if (!canSeeJob(actor, job)) return deny('Not allowed.');
  if (job.status !== JOB_STATUS.AWAITING_PUBLISH) return deny('This job is not waiting to be published.', 400);
  if (isMember(actor) && String(job.assigned_emp_id || '') !== String(actor.empId || '')) return deny('This task is not assigned to you.');
  if (isTl(actor) && String(job.team_id || '') !== String(actor.empId || '')) return deny('Not your team.');

  const body = await request.json().catch(() => ({}));
  const tenderId = body.tender_id;
  if (!tenderId) return deny('tender_id is required.', 400);

  const tenderOid = asObjectId(tenderId);
  const tender = tenderOid
    ? await db.collection('tenders').findOne({ _id: tenderOid })
    : await db.collection('tenders').findOne({ bid_no: String(tenderId) });
  if (!tender) return deny('Published tender not found.', 404);
  const lastDate = normalizeIsoDate(tender.last_date);
  if (!lastDate) return deny('Last date is required to publish.', 400);

  const next = await saveJob(db, id, {
    status: JOB_STATUS.LIVE,
    tender_id: String(tender._id),
    bid_no: tender.bid_no || body.bid_no || null,
    title: tender.title || job.title,
    last_date: lastDate,
    tender_date: tender.created_at || tender.last_date || new Date(),
    department: tender.department || null,
    district: tender.district || null,
    tender_pdf: tenderPdfRef(tender),
    history: pushHistory(job, { actor, action: 'publish_attach', from: job.status, to: JOB_STATUS.LIVE }),
  });
  return json({ success: true, job: sanitizeJobForAudience(next, 'staff') });
}

export async function handleSuggest(request, id) {
  const { actor, error } = await requireStaffActor(request);
  if (error) return error;

  try {
    const db = await getDb();
    const job = await loadJob(db, id);
    if (!job) return deny('Job not found.', 404);
    if (!canActOnBoJob(actor, job, 'sow')) {
      return deny('Only the BO Team Lead or the assigned BO member can attach a SOW.', 403);
    }
    if (job.status !== JOB_STATUS.LIVE) {
      return deny('Attach SOW on a live tender.', 400);
    }

    const contentType = String(request.headers.get('content-type') || '');
    let clientEmail = '';
    let clientId = '';
    let file = null;
    let quotationRequired = false;
    if (contentType.includes('application/json') && !contentType.includes('multipart/form-data')) {
      const body = await request.json().catch(() => ({}));
      clientEmail = String(body.client_email || '').trim().toLowerCase();
      clientId = String(body.client_id || '').trim();
      quotationRequired = ['true', '1', 'yes'].includes(String(body.quotation_required ?? '').trim().toLowerCase());
    } else {
      const form = await request.formData().catch(() => null);
      if (form) {
        clientEmail = String(form.get('client_email') || '').trim().toLowerCase();
        clientId = String(form.get('client_id') || '').trim();
        quotationRequired = ['true', '1', 'yes'].includes(String(form.get('quotation_required') ?? '').trim().toLowerCase());
        file = await fileFromForm(form, 'sow') || await fileFromForm(form, 'file');
      }
    }

    if (!file) return deny('SOW PDF is required.', 400);
    const sowPdfError = requirePdfFile(file, 'SOW PDF');
    if (sowPdfError) return deny(sowPdfError, 400);
    file.type = 'application/pdf';

    const parkedEmail = String(job.parked_client_email || '').trim().toLowerCase();
    const parkedId = String(job.parked_client_id || job.client_id || '').trim();
    const targetEmail = (clientEmail || parkedEmail).toLowerCase();
    const targetId = clientId || parkedId;
    if (!targetEmail && !targetId) return deny('Select a client.', 400);
    if (parkedEmail && clientEmail && targetEmail !== parkedEmail) {
      return deny('SOW must be attached for the parked client.', 400);
    }
    const client = await findClientDoc(db, { client_email: targetEmail, client_id: targetId });
    if (!client) return deny('Client not found.', 404);
    const resolvedEmail = String(client.email || targetEmail).trim().toLowerCase();
    if (!resolvedEmail) return deny('Client email is missing.', 400);
    const tender = await findTenderDoc(db, { tender_id: job.tender_id, bid_no: job.bid_no });
    const clientJobs = await findClientJobs(db, {
      tenderId: tender ? tender._id : job.tender_id,
      bidNo: tender?.bid_no || job.bid_no,
      email: resolvedEmail,
    });
    const blocked = suggestionBlock({ jobs: clientJobs, lastDate: tender?.last_date || job.last_date, excludeJobId: id });
    if (blocked) return deny(blocked.error, 400);

    let sow;
    try {
      sow = await uploadSlot(id, file, 'sow');
    } catch (err) {
      return deny(err.message || 'File storage failed.', 500);
    }
    const tender_pdf = tender ? tenderPdfRef(tender) : (job.tender_pdf || null);
    try {
      await ensureQuotationTask(db, {
        ...job,
        client_email: resolvedEmail,
        bid_no: tender?.bid_no || job.bid_no,
        last_date: tender?.last_date || job.last_date,
      }, client);
    } catch (err) {
      if (isDocTaskConflict(err)) return deny(DOC_TASK_DUPLICATE, 400);
      console.error('[doc-tasks] suggestion bridge failed:', err?.message || err);
      return deny(err.message || 'Doc team sheet update failed.', 500);
    }
    const next = await saveJob(db, id, {
      status: JOB_STATUS.AWAITING_CLIENT,
      display_status: DISPLAY_STATUS.PENDING_APPROVAL,
      client_email: resolvedEmail,
      client_id: client.client_id || targetId || null,
      client_name: parkedName(client, resolvedEmail),
      quotation_required: quotationRequired,
      sow: { ...sow, name: file.name },
      tender_id: tender ? String(tender._id) : job.tender_id,
      bid_no: tender?.bid_no || job.bid_no || null,
      tender_pdf,
      suggested_by: { emp_id: actor.empId, name: actor.name, email: actor.email },
      parked_client_email: null,
      parked_client_name: null,
      parked_client_id: null,
      parked_at: null,
      parked_by: null,
      history: pushHistory(job, { actor, action: 'suggest_sow', from: job.status, to: JOB_STATUS.AWAITING_CLIENT, note: resolvedEmail }),
    });

    try {
      await db.collection(SUGGESTION_LOGS).insertOne({
        client_id: client.client_id || targetId || null,
        client_name: parkedName(client, resolvedEmail),
        client_email: resolvedEmail,
        job_id: String(id),
        bid_number: next.bid_no || job.bid_no || '',
        title: next.title || job.title || '',
        closing_date: tender?.last_date || job.last_date || null,
        suggested_at: new Date(),
        suggested_by: { emp_id: actor.empId || null, name: actor.name || null, email: actor.email || null },
        decision: 'PENDING',
        decided_at: null,
        rejection_reason: null,
      });
    } catch (err) {
      console.error('[suggestion-log] insert failed:', err?.message || err);
    }

    await db.collection('dispatches').insertOne({
      target_type: 'client_alert',
      target_id: resolvedEmail,
      subject: 'New Tender Suggestion — Scope of Work',
      message: `[JOB:${id}] [BID: ${job.bid_no || 'N/A'}] ${job.title || 'Tender'}`,
      status: 'Sent',
      workflow_job_id: String(id),
      employee_id: actor.empId,
      employee_email: actor.email,
      employee_name: actor.name,
      created_at: new Date(),
    });

    return json({ success: true, job: sanitizeJobForAudience(next, 'staff') });
  } catch (err) {
    console.error('[workflow] suggest SOW failed:', err?.message || err);
    return deny(err.message || 'SOW upload failed.', 500);
  }
}

export async function handleUnpark(request, id) {
  const { actor, error } = await requireStaffActor(request);
  if (error) return error;
  const db = await getDb();
  if (!isBoTlActor(actor)) return deny('Only a BO Team Lead can remove a parked suggestion.');
  const job = await loadJob(db, id);
  if (!job) return deny('Job not found.', 404);
  if (job.status !== JOB_STATUS.LIVE) return deny('Only parked live tenders can be removed from the Suggestion Bar.', 400);
  if (!job.parked_client_email) return deny('This tender is not on the Suggestion Bar.', 400);

  const next = await saveJob(db, id, {
    parked_client_email: null,
    parked_client_name: null,
    parked_at: null,
    parked_by: null,
    history: pushHistory(job, { actor, action: 'unpark_suggestion', from: job.status, to: job.status }),
  });
  try { await deleteQuotationTaskForJob(db, id); } catch (err) {
    console.error('[doc-tasks] unpark delete failed:', err?.message || err);
  }
  return json({ success: true, job: sanitizeJobForAudience(next, 'staff') });
}

async function requireActiveClientPlan(db, email) {
  const { canParticipate, PLAN_BLOCK_MESSAGE } = await import('@/lib/billing-access');
  const user = await findExistingClient(db, email);
  if (!canParticipate(user)) return deny(PLAN_BLOCK_MESSAGE, 403);
  return null;
}

export async function handleClientQuotation(request, id) {
  const db = await getDb();
  const job = await loadJob(db, id);
  if (!job) return deny('Job not found.', 404);
  if (job.status !== JOB_STATUS.AWAITING_CLIENT) return deny('This tender is not waiting for your approval.', 400);
  if (!job.quotation_required) return deny('This tender does not require a quotation.', 400);

  const session = await resolveClientSession(request);
  const email = String(session.email || '').trim().toLowerCase();
  if (!email) return deny('Client identity required.', 401);
  if (String(job.client_email || '').toLowerCase() !== email) {
    return deny('You can only upload a quotation for your own tender.', 403);
  }
  const planBlock = await requireActiveClientPlan(db, email);
  if (planBlock) return planBlock;

  const form = await request.formData().catch(() => null);
  const file = form ? (await fileFromForm(form, 'quotation') || await fileFromForm(form, 'file')) : null;
  if (!file) return deny('Quotation PDF is required.', 400);
  const pdfError = requirePdfFile(file, 'Quotation PDF');
  if (pdfError) return deny(pdfError, 400);
  file.type = 'application/pdf';

  let quotation;
  try {
    quotation = await uploadSlot(id, file, 'quotation');
  } catch (err) {
    return deny(err.message || 'File storage failed.', 500);
  }

  const next = await saveJob(db, id, {
    quotation: { ...quotation, name: file.name },
    history: pushHistory(job, { actor: { name: email, email }, action: 'upload_quotation', note: file.name }),
  });
  const oid = asObjectId(id);
  if (oid) {
    await jobsCol(db).updateOne(
      { _id: oid },
      { $push: { quotation_audit_log: requestAuditMeta(request, { email, isImpersonated: session.isImpersonated }) } },
    );
  }
  const saved = oid ? await loadJob(db, id) : next;
  return json({ success: true, job: sanitizeJobForAudience(saved || next, 'client') });
}

export async function handleClientApprove(request, id) {
  const db = await getDb();
  const job = await loadJob(db, id);
  if (!job) return deny('Job not found.', 404);
  if (job.status !== JOB_STATUS.AWAITING_CLIENT) return deny('This tender is not waiting for your approval.', 400);

  const session = await resolveClientSession(request);
  const email = String(session.email || '').trim().toLowerCase();
  if (!email) return deny('Client identity required.', 401);
  if (String(job.client_email || '').toLowerCase() !== email) {
    return deny('You can only approve tenders suggested to your account.', 403);
  }
  const planBlock = await requireActiveClientPlan(db, email);
  if (planBlock) return planBlock;
  const hasQuotation = Boolean(job.quotation?.r2_key || job.quotation?.pdf_base64);
  if (job.quotation_required && !hasQuotation) {
    return deny('Please upload the required quotation to proceed.', 400);
  }

  try { await deleteQuotationTaskForJob(db, id); } catch (err) {
    console.error('[doc-tasks] approve delete failed:', err?.message || err);
  }
  const approvedStatus = nextStatusFor('client_approve', job);
  const next = await saveJob(db, id, {
    status: approvedStatus,
    display_status: approvedStatus === JOB_STATUS.QUOTATION_REVIEW ? 'Quotation Review' : DISPLAY_STATUS.IN_PROGRESS,
    client_approval_audit_log: requestAuditMeta(request, { email, isImpersonated: session.isImpersonated }),
    history: pushHistory(job, { actor: { name: email, email }, action: 'client_approve', from: job.status, to: approvedStatus }),
  });

  await db.collection('bids').insertOne({
    client_email: email,
    bid_no: job.bid_no || '',
    description: job.title || '',
    status: 'In Progress',
    workflow_job_id: String(id),
    employee_id: job.suggested_by?.emp_id || null,
    employee_name: job.suggested_by?.name || null,
    created_at: new Date(),
  });

  await db.collection('dispatches').updateMany(
    { workflow_job_id: String(id), target_id: email },
    { $set: { status: 'Completed', client_reply: 'Client Accepted the Tender', reply: 'Client Accepted the Tender', replied_at: new Date() } }
  );
  await decideSuggestionLog(db, id, email, { decision: 'ACCEPTED', decided_at: new Date() });

  return json({ success: true, job: sanitizeJobForAudience(next, 'client') });
}

export async function handleClientReject(request, id) {
  const db = await getDb();
  const job = await loadJob(db, id);
  if (!job) return deny('Job not found.', 404);
  if (job.status !== JOB_STATUS.AWAITING_CLIENT) return deny('This tender is not waiting for your approval.', 400);

  const email = String(await resolveClientEmail(request) || '').trim().toLowerCase();
  if (!email) return deny('Client identity required.', 401);
  if (String(job.client_email || '').toLowerCase() !== email) {
    return deny('You can only reject tenders suggested to your account.', 403);
  }
  const rejectBody = await request.json().catch(() => ({}));
  const rejectReason = String(rejectBody?.reason || '').trim().slice(0, 1000);
  if (!rejectReason) return deny('Please tell us why you are rejecting this tender.', 400);

  if (job.sow?.r2_key) {
    try { await deleteR2Key(job.sow.r2_key); } catch { /* keep reverting even if storage cleanup fails */ }
  }

  try { await deleteQuotationTaskForJob(db, id); } catch (err) {
    console.error('[doc-tasks] reject delete failed:', err?.message || err);
  }
  const next = await saveJob(db, id, {
    status: JOB_STATUS.LIVE,
    display_status: null,
    client_email: null,
    client_name: null,
    sow: null,
    suggested_by: job.suggested_by || null,
    parked_client_email: null,
    parked_client_name: null,
    parked_at: null,
    parked_by: null,
    history: pushHistory(job, { actor: { name: email, email }, action: 'client_reject', from: job.status, to: JOB_STATUS.LIVE, note: rejectReason }),
  });

  await db.collection('dispatches').updateMany(
    { workflow_job_id: String(id), target_id: email },
    { $set: { status: 'Completed', client_reply: `Client Rejected the Tender. Reason: ${rejectReason}`, reply: 'Client Rejected the Tender', replied_at: new Date() } }
  );
  await decideSuggestionLog(db, id, email, { decision: 'REJECTED', decided_at: new Date(), rejection_reason: rejectReason });

  await createOpsAlert(db, {
    recipient_emp_id: job.suggested_by?.emp_id || null,
    type: 'CLIENT_REJECT',
    message: `${email} rejected ${job.bid_no || job.title}. Job returned to LIVE.`,
    job_id: id,
  });

  return json({ success: true, job: sanitizeJobForAudience(next, 'client') });
}

export async function handleChecklist(request, id) {
  const { actor, error } = await requireStaffActor(request);
  if (error) return error;

  const db = await getDb();
  const job = await loadJob(db, id);
  if (!job) return deny('Job not found.', 404);
  if (!canActOnBoJob(actor, job, 'checklist')) {
    return deny('Only the BO Team can upload the checklist.', 403);
  }
  if (job.status !== JOB_STATUS.MD_CHECKLIST) return deny('Checklist is only uploaded after quotation approval.', 400);

  const form = await request.formData();
  const tlEmpId = String(form.get('routed_tl_emp_id') || '').trim();
  if (!tlEmpId) return deny('Select a Team Lead.', 400);
  const file = await fileFromForm(form, 'checklist');
  if (!file) return deny('Checklist PDF is required. Typed checklist items are not allowed.', 400);
  const checklistPdfError = requirePdfFile(file, 'Checklist PDF');
  if (checklistPdfError) return deny(checklistPdfError, 400);
  file.type = 'application/pdf';

  const tl = await db.collection('employees').findOne({
    emp_id: tlEmpId,
    deleted: { $ne: true },
    active: { $ne: false },
  });
  if (!tl || resolveStaffDesignation(tl) !== DESIGNATIONS.DOC_TEAM_TL) {
    return deny('Selected person is not a Doc Team TL.', 400);
  }

  let checklist;
  try {
    checklist = await uploadSlot(id, file, 'checklist');
  } catch (err) {
    return deny(err.message || 'File storage failed.', 500);
  }
  const next = await saveJob(db, id, {
    status: JOB_STATUS.TL_ASSIGN,
    display_status: DISPLAY_STATUS.IN_PROGRESS,
    routed_tl_emp_id: tlEmpId,
    team_id: tlEmpId,
    checklist_file: { ...checklist, name: file.name },
    history: pushHistory(job, { actor, action: 'checklist_tl_route', from: job.status, to: JOB_STATUS.TL_ASSIGN, note: tlEmpId }),
  });
  await createOpsAlert(db, {
    recipient_emp_id: tlEmpId,
    type: 'CHECKLIST_READY',
    message: `MD routed ${job.bid_no || job.title} — assign a maker on your team.`,
    job_id: id,
  });
  return json({ success: true, job: sanitizeJobForAudience(next, 'staff') });
}

export async function handleFiles(request, id) {
  const { actor, error } = await requireStaffActor(request);
  if (error) return error;
  const db = await getDb();
  const job = await loadJob(db, id);
  if (!job) return deny('Job not found.', 404);
  if (!canSeeJob(actor, job) && actor.role !== 'MD') return deny('Not allowed.');
  const form = await request.formData();
  const kind = String(form.get('kind') || 'other');
  if (kind === 'receipt' || job.status === JOB_STATUS.AWAITING_RECEIPT) {
    request._workflowForm = form;
    return handleReceiptUpload(request, id);
  }
  if (job.status !== JOB_STATUS.MAKER_PREP) return deny('Files can only be uploaded during maker prep.', 400);
  if (String(job.assigned_emp_id || '') !== String(actor.empId || '') && actor.role !== 'MD') {
    return deny('Only the assigned maker can upload files.');
  }

  const file = await fileFromForm(form, 'file');
  if (!file) return deny('Choose a file to upload.', 400);
  const prepPdfError = requirePdfFile(file, 'Employee file');
  if (prepPdfError) return deny(prepPdfError, 400);
  file.type = 'application/pdf';

  const prep = Array.isArray(job.prep_files) ? [...job.prep_files] : [];
  const bouncedSlots = (job.bounced_slots || []).map(String).filter(Boolean);
  let slot = String(form.get('slot') || `slot-${Date.now()}`);
  let existingIdx = prep.findIndex((f) => f.slot === slot);
  if (existingIdx < 0 && bouncedSlots.length) {
    const bounceIdx = prep.findIndex((f) => bouncedSlots.includes(String(f.slot)));
    if (bounceIdx >= 0) {
      slot = String(prep[bounceIdx].slot);
      existingIdx = bounceIdx;
    }
  }
  const previousKey = existingIdx >= 0 ? prep[existingIdx].r2_key : null;
  let uploaded;
  try {
    uploaded = await uploadSlot(id, file, kind);
  } catch (err) {
    return deny(err.message || 'File storage failed.', 500);
  }
  const entry = {
    ...uploaded,
    slot,
    kind,
    name: file.name,
    r2_key: uploaded.r2_key || null,
    url: uploaded.url || null,
  };
  if (existingIdx >= 0) prep[existingIdx] = entry;
  else prep.push(entry);
  if (previousKey && previousKey !== entry.r2_key) {
    try { await deleteR2Key(previousKey); } catch { /* replacement already stored */ }
  }

  const bounced = (job.bounced_slots || []).filter((s) => String(s) !== String(slot));
  const next = await saveJob(db, id, {
    prep_files: prep,
    bounced_slots: bounced,
    history: pushHistory(job, { actor, action: 'upload_file', note: `${kind}:${file.name}` }),
  });
  return json({ success: true, job: sanitizeJobForAudience(next, 'staff') });
}

async function pushQuoteLog(db, id, entry) {
  const oid = asObjectId(id);
  if (!oid || !entry) return;
  await jobsCol(db).updateOne({ _id: oid }, { $push: { quotation_review_log: entry } });
}

async function activeGms(db) {
  return db.collection('employees').find({
    designation: DESIGNATIONS.GM,
    deleted: { $ne: true },
    active: { $ne: false },
  }, { projection: { email: 1, emp_id: 1, name: 1 } }).toArray();
}

async function notifyQuote(db, job, mail, recipients) {
  for (const person of recipients) {
    const to = String(person?.email || '').trim().toLowerCase();
    if (to) {
      await sendEmailSafe({
        to,
        subject: mail.subject,
        html: mail.html,
        category: mail.category,
        job_id: String(job._id),
        bid_number: job.bid_no || '',
      });
    }
    if (person?.emp_id) {
      await createOpsAlert(db, {
        recipient_emp_id: person.emp_id,
        type: 'QUOTE_APPROVAL',
        message: mail.subject,
        job_id: job._id,
      });
    }
  }
}

export async function handleAdvance(request, id) {
  const { actor, error } = await requireStaffActor(request);
  if (error) return error;
  const db = await getDb();
  const job = await loadJob(db, id);
  if (!job) return deny('Job not found.', 404);
  if (!canSeeJob(actor, job) && actor.role !== 'MD') return deny('Not allowed.');

  const contentType = String(request.headers.get('content-type') || '');
  let body = {};
  if (contentType.includes('multipart/form-data')) {
    const form = await request.formData();
    request._workflowForm = form;
    body = { action: String(form.get('action') || '').trim() };
  } else {
    body = await request.json().catch(() => ({}));
  }
  const action = String(body.action || '').trim();

  if (action === 'assign_sow') {
    if (!canActOnBoJob(actor, job, 'assign_sow')) return deny('Only the BO Team Lead can assign an SOW.');
    if (!actionStatusOk(action, job)) return deny('Assign an SOW on a parked live tender.', 400);
    const assignedEmpId = String(body.assigned_emp_id || '').trim();
    if (assignedEmpId && assignedEmpId === String(actor.empId || '').trim()) {
      const next = await saveJob(db, id, {
        bo_team_id: job.bo_team_id || actor.empId,
        ...selfClaimPatch(actor, 'bo_sow_assignee'),
        history: pushHistory(job, { actor, action, from: job.status, to: job.status, note: `self:${assignedEmpId}` }),
      });
      return json({ success: true, job: sanitizeJobForAudience(next, 'staff') });
    }
    const member = await db.collection('employees').findOne({
      emp_id: assignedEmpId,
      deleted: { $ne: true },
      active: { $ne: false },
    });
    if (!member || matchDesignation(member.designation) !== DESIGNATIONS.BO_MEMBER) {
      return deny('Pick a BO Team member.', 400);
    }
    if (String(member.team_id || '') !== String(actor.empId || '')) {
      return deny('That member is not on your BO team.', 400);
    }
    const next = await saveJob(db, id, {
      bo_team_id: job.bo_team_id || actor.empId,
      bo_sow_assignee: {
        emp_id: assignedEmpId,
        name: member.name || assignedEmpId,
        assigned_at: new Date(),
        assigned_by: actor.empId,
      },
      history: pushHistory(job, { actor, action, from: job.status, to: job.status, note: assignedEmpId }),
    });
    await createOpsAlert(db, {
      recipient_emp_id: assignedEmpId,
      type: 'WORK_ASSIGNED',
      message: `Upload the SOW for ${job.bid_no || job.title}.`,
      job_id: id,
    });
    return json({ success: true, job: sanitizeJobForAudience(next, 'staff') });
  }

  if (action === 'bo_quote_ok' || action === 'bo_quote_renovate') {
    if (!canActOnBoJob(actor, job, 'quote')) return deny('Only the BO Team can review this quotation.');
    if (!actionStatusOk(action, job)) return deny('Quotation review is only from the BO review step.', 400);
    const cycle = (Number(job.quotation_cycle) || 0) + 1;
    let renovated = job.quotation_renovated || null;
    let reference = job.quotation_reference || null;
    if (action === 'bo_quote_renovate') {
      const form = request._workflowForm;
      const renovatedFile = form ? await fileFromForm(form, 'renovated') : null;
      if (!renovatedFile) return deny('Renovated quotation PDF is required.', 400);
      const renovatedError = requirePdfFile(renovatedFile, 'Renovated quotation PDF');
      if (renovatedError) return deny(renovatedError, 400);
      renovatedFile.type = 'application/pdf';
      const referenceFile = form ? await fileFromForm(form, 'reference') : null;
      if (referenceFile) {
        const referenceError = requirePdfFile(referenceFile, 'Reference PDF');
        if (referenceError) return deny(referenceError, 400);
        referenceFile.type = 'application/pdf';
      }
      try {
        const uploaded = await uploadSlot(id, renovatedFile, 'quotation_renovated');
        renovated = { ...uploaded, name: renovatedFile.name, uploaded_by: actor.empId, uploaded_at: new Date() };
        if (referenceFile) {
          const refUploaded = await uploadSlot(id, referenceFile, 'quotation_reference');
          reference = { ...refUploaded, name: referenceFile.name, uploaded_by: actor.empId, uploaded_at: new Date() };
        }
      } catch (err) {
        return deny(err.message || 'File storage failed.', 500);
      }
    }
    const branch = action === 'bo_quote_ok' ? 'OK' : 'RENOVATED';
    const next = await saveJob(db, id, {
      status: nextStatusFor(action, job),
      display_status: 'GM Quotation Approval',
      quotation_branch: branch,
      quotation_cycle: cycle,
      quotation_renovated: renovated,
      quotation_reference: reference,
      history: pushHistory(job, { actor, action, from: job.status, to: JOB_STATUS.GM_QUOTE_APPROVAL, note: branch }),
    });
    await pushQuoteLog(db, id, buildQuotationLogEntry({ action, actor, cycle, note: branch }));
    const mail = quotationAwaitingGmEmail({ bidNumber: job.bid_no, tenderTitle: job.title, branch });
    await notifyQuote(db, job, mail, await activeGms(db));
    return json({ success: true, job: sanitizeJobForAudience(await loadJob(db, id) || next, 'staff') });
  }

  if (action === 'gm_quote_approve' || action === 'gm_quote_reject') {
    if (!isGm(actor)) return deny('Only GM can approve or reject a quotation.');
    if (!actionStatusOk(action, job)) return deny('This quotation is not waiting for GM.', 400);
    const remarks = String(body.note || body.remarks || '').trim();
    if (action === 'gm_quote_reject' && !remarks) return deny('Remarks are required to reject a quotation.', 400);
    const nextStatus = nextStatusFor(action, job);
    const next = await saveJob(db, id, {
      status: nextStatus,
      display_status: nextStatus === JOB_STATUS.CLIENT_QUOTE_APPROVAL ? 'Approve revised quotation' : DISPLAY_STATUS.IN_PROGRESS,
      gm_quote_decision: { decision: action === 'gm_quote_approve' ? 'APPROVED' : 'REJECTED', remarks: remarks || null, by: actor.empId || actor.email, at: new Date() },
      history: pushHistory(job, { actor, action, from: job.status, to: nextStatus, note: remarks }),
    });
    await pushQuoteLog(db, id, buildQuotationLogEntry({ action, actor, cycle: job.quotation_cycle, note: remarks }));
    if (action === 'gm_quote_approve' && job.quotation_branch === 'RENOVATED' && job.client_email) {
      const mail = revisedQuotationClientEmail({ bidNumber: job.bid_no, tenderTitle: job.title });
      await sendEmailSafe({
        to: String(job.client_email).toLowerCase(),
        subject: mail.subject,
        html: mail.html,
        category: mail.category,
        job_id: String(id),
        bid_number: job.bid_no || '',
      });
    }
    if (job.bo_team_id) {
      const lead = await db.collection('employees').findOne({ emp_id: job.bo_team_id }, { projection: { email: 1, emp_id: 1 } });
      const mail = quoteDecisionEmail({
        bidNumber: job.bid_no,
        tenderTitle: job.title,
        decision: action === 'gm_quote_approve' ? 'approved by GM' : 'rejected by GM',
        remarks,
      });
      await notifyQuote(db, job, mail, lead ? [lead] : []);
    }
    return json({ success: true, job: sanitizeJobForAudience(next, 'staff') });
  }

  if (action === 'self_assign') {
    if (!isTl(actor)) return deny('Only the Doc Team Lead can take the documentation.');
    if (!actionStatusOk(action, job)) return deny('Take the job from TL assign.', 400);
    try {
      await ensureDocumentsTask(db, job, { emp_id: actor.empId, name: actor.name, team_id: actor.empId });
    } catch (err) {
      if (isDocTaskConflict(err)) return deny(DOC_TASK_DUPLICATE, 400);
      console.error('[doc-tasks] self-assign bridge failed:', err?.message || err);
    }
    const next = await saveJob(db, id, {
      status: JOB_STATUS.MAKER_PREP,
      assigned_emp_id: actor.empId,
      assigned_emp_name: actor.name || actor.empId,
      self_assigned: true,
      history: pushHistory(job, { actor, action, from: job.status, to: JOB_STATUS.MAKER_PREP, note: actor.empId }),
    });
    return json({ success: true, job: sanitizeJobForAudience(next, 'staff') });
  }

  if (action === 'docs_complete') {
    if (!isTl(actor)) return deny('Only the Doc Team Lead can mark documentation complete.');
    const docsError = docsCompleteError(job, actor.empId);
    if (docsError) return deny(docsError, 400);
    const next = await saveJob(db, id, {
      status: JOB_STATUS.MD_SUBMIT,
      display_status: 'Ready for BO Submission',
      history: pushHistory(job, { actor, action, from: job.status, to: JOB_STATUS.MD_SUBMIT }),
    });
    if (job.bo_team_id) {
      await createOpsAlert(db, {
        recipient_emp_id: job.bo_team_id,
        type: 'CHECKLIST_READY',
        message: `${job.bid_no || job.title} is ready for BO submission.`,
        job_id: id,
      });
    }
    return json({ success: true, job: sanitizeJobForAudience(next, 'staff') });
  }

  if (action === 'assign_bo_submitter') {
    if (!canActOnBoJob(actor, job, 'assign_submitter')) return deny('Only the BO Team Lead can assign submission.');
    if (!actionStatusOk('assign_bo_submitter', job)) return deny('Assign a submitter when the bid is ready to submit.', 400);
    const assignedEmpId = String(body.assigned_emp_id || '').trim();
    if (assignedEmpId && assignedEmpId === String(actor.empId || '').trim()) {
      const next = await saveJob(db, id, {
        ...selfClaimPatch(actor, 'bo_submitter'),
        history: pushHistory(job, { actor, action, from: job.status, to: job.status, note: `self:${assignedEmpId}` }),
      });
      return json({ success: true, job: sanitizeJobForAudience(next, 'staff') });
    }
    const member = await db.collection('employees').findOne({
      emp_id: assignedEmpId,
      deleted: { $ne: true },
      active: { $ne: false },
    });
    if (!member || matchDesignation(member.designation) !== DESIGNATIONS.BO_MEMBER) {
      return deny('Pick a BO Team member.', 400);
    }
    if (String(member.team_id || '') !== String(actor.empId || '')) {
      return deny('That member is not on your BO team.', 400);
    }
    const next = await saveJob(db, id, {
      bo_submitter: {
        emp_id: assignedEmpId,
        name: member.name || assignedEmpId,
        assigned_at: new Date(),
        assigned_by: actor.empId,
      },
      history: pushHistory(job, { actor, action, from: job.status, to: job.status, note: assignedEmpId }),
    });
    await createOpsAlert(db, {
      recipient_emp_id: assignedEmpId,
      type: 'WORK_ASSIGNED',
      message: `Submit ${job.bid_no || job.title} and upload the receipt.`,
      job_id: id,
    });
    return json({ success: true, job: sanitizeJobForAudience(next, 'staff') });
  }

  if (action === 'assign_maker') {
    if (!isTl(actor)) return deny('Only the Team Lead can assign a maker.');
    if (job.status !== JOB_STATUS.TL_ASSIGN) return deny('Assign a maker after MD routes the TL.', 400);
    const assignedEmpId = String(body.assigned_emp_id || '').trim();
    const member = await db.collection('employees').findOne({
      emp_id: assignedEmpId,
      deleted: { $ne: true },
      active: { $ne: false },
    });
    if (!member || !memberBelongsToTlTeam(member, job, actor)) {
      return deny('Employee must belong to this TL team.', 400);
    }
    try {
      await ensureDocumentsTask(db, job, member);
    } catch (err) {
      if (isDocTaskConflict(err)) return deny(DOC_TASK_DUPLICATE, 400);
      console.error('[doc-tasks] assignment bridge failed:', err?.message || err);
      return deny(err.message || 'Doc team sheet update failed.', 500);
    }
    const next = await saveJob(db, id, {
      status: JOB_STATUS.MAKER_PREP,
      assigned_emp_id: assignedEmpId,
      assigned_emp_name: member.name || assignedEmpId,
      history: pushHistory(job, { actor, action, from: job.status, to: JOB_STATUS.MAKER_PREP, note: assignedEmpId }),
    });
    await createOpsAlert(db, {
      recipient_emp_id: assignedEmpId,
      type: 'WORK_ASSIGNED',
      message: `Prepare bid docs for ${job.bid_no || job.title}.`,
      job_id: id,
    });
    return json({ success: true, job: sanitizeJobForAudience(next, 'staff') });
  }

  if (action === 'send_tl') {
    if (String(job.assigned_emp_id || '') !== String(actor.empId || '')) return deny('Only the assigned maker can send to TL.');
    if (job.status !== JOB_STATUS.MAKER_PREP) return deny('Send to TL from maker prep.', 400);
    if ((job.prep_files || []).length < 2) return deny('Upload at least two files before sending to TL.', 400);
    const next = await saveJob(db, id, {
      status: JOB_STATUS.TL_QC,
      history: pushHistory(job, { actor, action, from: job.status, to: JOB_STATUS.TL_QC }),
    });
    await createOpsAlert(db, {
      recipient_emp_id: job.routed_tl_emp_id || job.team_id,
      type: 'CHECKLIST_READY',
      message: `${actorLabel(actor)} sent ${job.bid_no || job.title} for TL review.`,
      job_id: id,
    });
    return json({ success: true, job: sanitizeJobForAudience(next, 'staff') });
  }

  if (action === 'bounce') {
    if (!isTl(actor)) return deny('Only TL can bounce files.');
    if (job.status !== JOB_STATUS.TL_QC) return deny('Bounce is only from TL QC.', 400);
    const note = String(body.note || '').trim();
    if (!note) return deny('A bounce note is required.', 400);
    const slots = Array.isArray(body.slots) ? body.slots.map(String).filter(Boolean) : [];
    if ((job.prep_files || []).length && !slots.length) return deny('Select at least one file to bounce.', 400);
    const next = await saveJob(db, id, {
      status: JOB_STATUS.MAKER_PREP,
      bounced_slots: slots,
      bounce_note: note,
      history: pushHistory(job, { actor, action, from: job.status, to: JOB_STATUS.MAKER_PREP, note }),
    });
    await createOpsAlert(db, {
      recipient_emp_id: job.assigned_emp_id,
      type: 'QC_BOUNCE',
      message: `TL bounced ${job.bid_no || job.title}: ${note}. Replace the marked files (old copies are deleted on re-upload).`,
      job_id: id,
    });
    try {
      await recordStaffRevolt(db, { emp_id: job.assigned_emp_id, job_id: id, action: 'bounce' });
    } catch (err) {
      console.warn('[staff-revolts]', err?.message || err);
    }
    return json({ success: true, job: sanitizeJobForAudience(next, 'staff') });
  }

  if (action === 'send_gm') {
    if (!isTl(actor)) return deny('Only TL can pass to GM.');
    if (job.status !== JOB_STATUS.TL_QC) return deny('Pass to GM from TL QC.', 400);
    const next = await saveJob(db, id, {
      status: JOB_STATUS.GM_QC,
      bounced_slots: [],
      bounce_note: null,
      history: pushHistory(job, { actor, action, from: job.status, to: JOB_STATUS.GM_QC }),
    });
    return json({ success: true, job: sanitizeJobForAudience(next, 'staff') });
  }

  if (action === 'send_md') {
    if (!isGm(actor)) return deny('Only GM can finish a legacy GM QC job.');
    if (job.status !== JOB_STATUS.GM_QC) return deny('Send to MD from GM QC.', 400);
    const next = await saveJob(db, id, {
      status: JOB_STATUS.MD_SUBMIT,
      bounce_note: null,
      history: pushHistory(job, { actor, action, from: job.status, to: JOB_STATUS.MD_SUBMIT }),
    });
    return json({ success: true, job: sanitizeJobForAudience(next, 'staff') });
  }

  if (action === 'gm_bounce') {
    if (!isGm(actor)) return deny('Only GM can bounce a legacy GM QC job.');
    if (job.status !== JOB_STATUS.GM_QC) return deny('GM bounce is only from GM QC.', 400);
    const note = String(body.note || '').trim();
    if (!note) return deny('A bounce note is required.', 400);
    const next = await saveJob(db, id, {
      status: JOB_STATUS.TL_QC,
      bounce_note: note,
      history: pushHistory(job, { actor, action, from: job.status, to: JOB_STATUS.TL_QC, note }),
    });
    await createOpsAlert(db, {
      recipient_emp_id: job.routed_tl_emp_id || job.team_id,
      type: 'QC_BOUNCE',
      message: `GM bounced ${job.bid_no || job.title}: ${note}`,
      job_id: id,
    });
    try {
      await recordStaffRevolt(db, {
        emp_id: job.routed_tl_emp_id || job.team_id,
        job_id: id,
        action: 'gm_bounce',
      });
    } catch (err) {
      console.warn('[staff-revolts]', err?.message || err);
    }
    return json({ success: true, job: sanitizeJobForAudience(next, 'staff') });
  }

  if (action === 'submit_tender') {
    if (!canActOnBoJob(actor, job, 'submit')) return deny('Only the BO Team Lead or the assigned BO member can submit this tender.');
    const submitError = submitTenderError(job);
    if (submitError) return deny(submitError, 400);
    const next = await saveJob(db, id, {
      status: JOB_STATUS.AWAITING_RECEIPT,
      history: pushHistory(job, { actor, action, from: job.status, to: JOB_STATUS.AWAITING_RECEIPT }),
    });
    return json({ success: true, job: sanitizeJobForAudience(next, 'staff'), need_receipt: true });
  }

  if (action === 'confirm_receipt') {
    return handleConfirmReceipt(request, id, actor, job, db, body);
  }

  return deny(`Unknown action: ${action}`, 400);
}

async function handleConfirmReceipt(request, id, actor, job, db, body) {
  if (!canActOnBoJob(actor, job, 'submit')) return deny('Only the BO Team Lead or the assigned BO member can confirm the receipt.');
  if (job.status !== JOB_STATUS.AWAITING_RECEIPT) {
    return deny('Receipt is confirmed after Submit Tender.', 400);
  }

  let receiptBuf = null;
  let receiptName = job.receipt?.name || 'receipt.pdf';
  const form = request._workflowForm;
  const file = form
    ? (await fileFromForm(form, 'receipt') || await fileFromForm(form, 'file'))
    : null;
  if (file) {
    const receiptPdfError = requirePdfFile(file, 'Submission Receipt PDF');
    if (receiptPdfError) return deny(receiptPdfError, 400);
    file.type = 'application/pdf';
    if (job.receipt?.r2_key) {
      try { await deleteR2Key(job.receipt.r2_key); } catch { /* keep confirming */ }
    }
    const uploaded = await uploadSlot(id, file, 'receipt');
    receiptBuf = file.buffer;
    receiptName = file.name;
    job = await saveJob(db, id, {
      receipt: { ...uploaded, name: file.name },
      history: pushHistory(job, { actor, action: 'upload_receipt', note: file.name }),
    });
  } else {
    receiptBuf = await bufferFromWorkflowSlot(job.receipt, job);
  }
  if (!receiptBuf?.length) return deny('Upload the Submission Receipt PDF first.', 400);

  const { isDriveConfigured, uploadBidPackToClientDrive, resolveClientDriveFolder } = await import('@/lib/drive');
  if (!isDriveConfigured()) return deny('Google Drive is not configured. Submission cannot complete until Drive succeeds.', 500);

  const client = await findExistingClient(db, job.client_email)
    || await findExistingClient(db, job.client_id);
  if (!client) return deny('Mapped client is missing.', 400);

  const packed = await collectDrivePackFiles(db, job, receiptBuf, receiptName);
  if (packed.error) return deny(packed.error, packed.error.includes('Could not read') ? 500 : 400);

  const folderName = bidDriveFolderName(job);
  let driveResult;
  try {
    const repaired = await resolveClientDriveFolder({ db, client });
    if (!repaired?.folderId) {
      throw new Error('Drive folder was not created for this client.');
    }
    driveResult = await uploadBidPackToClientDrive({
      clientFolderId: repaired.folderId,
      folderName,
      files: packed.packFiles,
    });
  } catch (err) {
    const detail = String(err?.message || err || '').trim();
    console.error('[workflow] Drive pack failed:', detail);
    return deny(`Drive upload failed. Job stays unsubmitted until Drive succeeds. ${detail || 'Google Drive request failed.'}`, 502);
  }

  try {
    const { spendParticipateBid } = await import('@/lib/billing-access');
    const spent = await spendParticipateBid(db, client, 1);
    if (!spent.ok) console.error('[workflow] bid not deducted after Drive submit for', job.client_email || job.client_id);
  } catch (err) {
    console.error('[workflow] bid deduction failed after Drive submit:', err?.message || err);
  }

  const pushedAt = new Date();
  const driveFiles = Array.isArray(driveResult.uploaded) ? driveResult.uploaded : [];
  const quoteUpload = driveFiles.find((file) => file.slot === 'quotation');
  const next = await saveJob(db, id, {
    status: JOB_STATUS.SUBMITTED,
    display_status: DISPLAY_STATUS.SUBMITTED,
    tracking_status: DISPLAY_STATUS.SUBMITTED,
    drive_pushed_at: pushedAt,
    drive_bid_folder_id: driveResult.folderId,
    drive_bid_folder_link: driveResult.folderLink,
    drive_files: driveFiles,
    ...(quoteUpload && job.quotation ? {
      quotation: {
        ...job.quotation,
        drive_file_id: quoteUpload.fileId,
        drive_file_link: quoteUpload.fileLink || null,
        drive_pushed_at: pushedAt,
      },
    } : {}),
    receipt_otp_required: true,
    receipt_verification_status: 'PENDING',
    history: pushHistory(job, { actor, action: 'confirm_receipt', from: job.status, to: JOB_STATUS.SUBMITTED }),
  });

  await db.collection('bids').updateMany(
    { workflow_job_id: String(id) },
    { $set: { status: 'Submitted' } }
  );

  const registeredEmail = String(client?.email || '').trim().toLowerCase();
  if (registeredEmail) {
    const lifecycle = submissionLifecycleEmail({
      bidNumber: next.bid_no,
      tenderTitle: next.title,
      timeline: lifecycleSnapshot(next),
      verifyUrl: `${appBaseUrl()}/client?verify_receipt=${encodeURIComponent(String(id))}`,
    });
    await sendEmailSafe({
      to: registeredEmail,
      cc: process.env.AUDIT_COPY_EMAIL || 'support@tgtenders.in',
      subject: lifecycle.subject,
      html: lifecycle.html,
      category: lifecycle.category,
      job_id: String(id),
      bid_number: next.bid_no || '',
    });
  }

  return json({ success: true, job: sanitizeJobForAudience(next, 'staff') });
}

const OTP_TEMP_FIELDS = [
  'receipt_otp_hash',
  'receipt_otp_expires_at',
  'receipt_otp_attempts',
  'receipt_otp_last_sent_at',
  'receipt_otp_message_id',
];

function claimedDoc(result) {
  if (!result) return null;
  return result.value !== undefined ? result.value : result;
}

function impersonationDenied(session) {
  try {
    assertClientNotImpersonated(session);
    return null;
  } catch (err) {
    return deny(err.message || IMPERSONATION_BLOCK_MESSAGE, err.status || 403);
  }
}

async function clientForOtp(db, session) {
  if (!session?.email) return null;
  const client = await findExistingClient(db, session.email);
  if (!client?.email) return null;
  return client;
}

function otpPendingError(job, email) {
  if (!job) return deny('Job not found.', 404);
  if (String(job.client_email || '').toLowerCase() !== String(email || '').toLowerCase()) {
    return deny('You can only verify a receipt for your own tender.', 403);
  }
  if (job.receipt_otp_required !== true || job.receipt_verification_status !== 'PENDING') {
    return deny('Receipt verification is not pending for this tender.', 400);
  }
  return null;
}

function snapshotOtpFields(job) {
  const snap = {};
  for (const key of OTP_TEMP_FIELDS) {
    snap[key] = Object.prototype.hasOwnProperty.call(job || {}, key) ? job[key] : undefined;
  }
  return snap;
}

async function restoreOtpFields(db, id, snap) {
  const oid = asObjectId(id);
  if (!oid) return;
  const $set = { updated_at: new Date() };
  const $unset = {};
  for (const key of OTP_TEMP_FIELDS) {
    if (snap[key] === undefined) $unset[key] = '';
    else $set[key] = snap[key];
  }
  const update = { $set };
  if (Object.keys($unset).length) update.$unset = $unset;
  await jobsCol(db).updateOne({ _id: oid }, update);
}

export async function handleReceiptOtpSend(request, id) {
  const session = await resolveClientSession(request);
  const blocked = impersonationDenied(session);
  if (blocked) return blocked;

  const db = await getDb();
  const client = await clientForOtp(db, session);
  if (!client) return deny('Client identity required.', 401);
  const email = String(client.email).trim().toLowerCase();

  const job = await loadJob(db, id);
  const pending = otpPendingError(job, email);
  if (pending) return pending;

  const waitMs = cooldownRemainingMs(job.receipt_otp_last_sent_at);
  if (waitMs > 0) {
    return deny(`Please wait ${Math.ceil(waitMs / 1000)} seconds before requesting another code.`, 429);
  }

  const previous = snapshotOtpFields(job);
  const otp = generateOtp();
  const now = new Date();
  const oid = asObjectId(id);
  await jobsCol(db).updateOne(
    { _id: oid },
    {
      $set: {
        receipt_otp_hash: hashOtp(otp),
        receipt_otp_expires_at: new Date(now.getTime() + OTP_TTL_MS),
        receipt_otp_attempts: 0,
        receipt_otp_last_sent_at: now,
        updated_at: now,
      },
      $unset: { receipt_otp_message_id: '' },
    },
  );

  const mail = receiptOtpEmail({
    bidNumber: job.bid_no,
    tenderTitle: job.title,
    otp,
  });
  const sent = await sendEmail({
    to: email,
    subject: mail.subject,
    html: mail.html,
    category: mail.category,
    job_id: String(id),
    bid_number: job.bid_no || '',
  });
  if (!sent.ok) {
    await restoreOtpFields(db, id, previous);
    return deny(sent.error || 'Could not send the verification email.', 502);
  }

  if (sent.provider_message_id) {
    await jobsCol(db).updateOne(
      { _id: oid },
      { $set: { receipt_otp_message_id: sent.provider_message_id, updated_at: new Date() } },
    );
  }
  return json({ ok: true, masked_email: maskEmail(email), cooldown_seconds: 60 });
}

export async function handleReceiptOtpVerify(request, id) {
  const session = await resolveClientSession(request);
  const blocked = impersonationDenied(session);
  if (blocked) return blocked;

  const db = await getDb();
  const client = await clientForOtp(db, session);
  if (!client) return deny('Client identity required.', 401);
  const email = String(client.email).trim().toLowerCase();

  const job = await loadJob(db, id);
  const pending = otpPendingError(job, email);
  if (pending) return pending;

  const body = await request.json().catch(() => ({}));
  const code = String(body?.otp || body?.code || '').trim();
  if (!/^\d{6}$/.test(code)) return deny('Enter the 6-digit verification code.', 400);
  if (!job.receipt_otp_hash) return deny('Request a verification code first.', 400);
  if (isLocked(job.receipt_otp_attempts)) {
    return deny('Too many incorrect codes. Request a new verification code.', 400);
  }
  if (isExpired(job.receipt_otp_expires_at)) {
    return deny('This verification code has expired. Request a new one.', 400);
  }

  const oid = asObjectId(id);
  const claimed = claimedDoc(await jobsCol(db).findOneAndUpdate(
    {
      _id: oid,
      receipt_otp_required: true,
      receipt_verification_status: 'PENDING',
      receipt_otp_attempts: { $lt: OTP_MAX_ATTEMPTS },
      receipt_otp_expires_at: { $gt: new Date() },
    },
    { $inc: { receipt_otp_attempts: 1 }, $set: { updated_at: new Date() } },
    { returnDocument: 'before' },
  ));
  if (!claimed?.receipt_otp_hash) {
    const latest = await loadJob(db, id);
    if (isLocked(latest?.receipt_otp_attempts)) {
      return deny('Too many incorrect codes. Request a new verification code.', 400);
    }
    if (isExpired(latest?.receipt_otp_expires_at)) {
      return deny('This verification code has expired. Request a new one.', 400);
    }
    return deny('Request a verification code first.', 400);
  }

  if (!otpMatches(code, claimed.receipt_otp_hash)) {
    const attempts = (Number(claimed.receipt_otp_attempts) || 0) + 1;
    if (attempts >= OTP_MAX_ATTEMPTS) {
      await jobsCol(db).updateOne(
        { _id: oid },
        { $unset: { receipt_otp_hash: '', receipt_otp_expires_at: '', receipt_otp_message_id: '' } },
      );
      return deny('Too many incorrect codes. Request a new verification code.', 400);
    }
    return deny('Incorrect verification code.', 400);
  }

  const verifiedAt = new Date();
  const audit = requestAuditMeta(request, { email, isImpersonated: false });
  await db.collection('bid_verification_logs').insertOne({
    job_id: String(id),
    bid_number: claimed.bid_no || job.bid_no || '',
    tender_title: claimed.title || job.title || '',
    client_email: email,
    client_name: client.client_name || client.name || client.company_name || '',
    otp_sent_at: claimed.receipt_otp_last_sent_at ? new Date(claimed.receipt_otp_last_sent_at).toISOString() : null,
    otp_verified_at: verifiedAt.toISOString(),
    client_ip: audit.client_ip,
    user_agent: audit.user_agent,
    is_impersonated: false,
    otp_provider_message_id: claimed.receipt_otp_message_id || null,
    lifecycle_snapshot: lifecycleSnapshot(claimed),
    created_at: verifiedAt,
  });

  const unset = {};
  for (const key of OTP_TEMP_FIELDS) unset[key] = '';
  await jobsCol(db).updateOne(
    { _id: oid },
    {
      $set: {
        receipt_verification_status: 'VERIFIED',
        receipt_verified_at: verifiedAt,
        updated_at: verifiedAt,
      },
      $unset: unset,
    },
  );

  const report = receiptAuditReportEmail({
    bidNumber: claimed.bid_no || job.bid_no,
    tenderTitle: claimed.title || job.title,
    clientEmail: email,
    verifiedAt,
    clientIp: audit.client_ip,
    isImpersonated: false,
    lifecycle: lifecycleSnapshot(claimed),
  });
  await sendEmailSafe({
    to: email,
    cc: process.env.AUDIT_COPY_EMAIL || process.env.ZEPTOMAIL_FROM_EMAIL,
    subject: report.subject,
    html: report.html,
    category: report.category,
    job_id: String(id),
    bid_number: claimed.bid_no || job.bid_no || '',
  });

  const saved = await loadJob(db, id);
  return json({ ok: true, job: sanitizeJobForAudience(saved, 'client') });
}

export async function handleReceiptUpload(request, id) {
  const { actor, error } = await requireStaffActor(request);
  if (error) return error;
  const db = await getDb();
  const job = await loadJob(db, id);
  if (!job) return deny('Job not found.', 404);
  if (!canActOnBoJob(actor, job, 'submit')) return deny('Only the BO Team Lead or the assigned BO member can upload the receipt.');
  if (job.status !== JOB_STATUS.AWAITING_RECEIPT) {
    return deny('Receipt is uploaded after Submit Tender.', 400);
  }
  const form = request._workflowForm || await request.formData();
  const file = await fileFromForm(form, 'receipt') || await fileFromForm(form, 'file');
  if (!file) return deny('Submission Receipt PDF is required.', 400);
  const receiptPdfError = requirePdfFile(file, 'Submission Receipt PDF');
  if (receiptPdfError) return deny(receiptPdfError, 400);
  file.type = 'application/pdf';
  const previousKey = job.receipt?.r2_key || null;
  let uploaded;
  try {
    uploaded = await uploadSlot(id, file, 'receipt');
  } catch (err) {
    return deny(err.message || 'File storage failed.', 500);
  }
  if (previousKey && previousKey !== uploaded.r2_key) {
    try { await deleteR2Key(previousKey); } catch { /* replacement already stored */ }
  }
  const next = await saveJob(db, id, {
    receipt: { ...uploaded, name: file.name },
    history: pushHistory(job, { actor, action: 'upload_receipt', note: file.name }),
  });
  return json({ success: true, job: sanitizeJobForAudience(next, 'staff') });
}

export async function handleTracking(request, id) {
  const { actor, error } = await requireStaffActor(request);
  if (error) return error;
  if (actor.role === 'MD' || isGm(actor)) {
    return deny('Only this bid\'s team can update submitted tracking.', 403);
  }

  const db = await getDb();
  const job = await loadJob(db, id);
  if (!job) return deny('Job not found.', 404);
  let assigneeTeamId = '';
  if (job.assigned_emp_id) {
    const assignee = await db.collection('employees').findOne(
      { emp_id: job.assigned_emp_id },
      { projection: { team_id: 1 } },
    );
    assigneeTeamId = assignee?.team_id || '';
  }
  const teamIds = trackingTeamIds(job, assigneeTeamId);
  if (!canEditTracking(actor, job, teamIds)) {
    return deny('Only this bid\'s team can update submitted tracking.', 403);
  }
  if (job.status !== JOB_STATUS.SUBMITTED) {
    return deny('Tracking stages apply after submission.', 400);
  }

  const body = await request.json().catch(() => ({}));
  const rawStage = String(body.tracking_status || body.status || '').trim();
  if (!rawStage) return deny('Tracking stage is required.', 400);
  const stage = parseTrackingStatus(rawStage);
  if (!stage) return deny('Invalid tracking stage.', 400);

  const current = currentTrackingStage(job);
  const outcome = stage === TRACKING_LABELS.WON || stage === TRACKING_LABELS.LOST;
  if (outcome) {
    if (current !== TRACKING_LABELS.BID_AWARDED) {
      return deny('Win or Loss is only available after Bid Awarded.', 400);
    }
  } else if (TRACKING_ORDER.indexOf(stage) <= TRACKING_ORDER.indexOf(current)) {
    return deny('Pick a later stage.', 400);
  }

  const updatedAtIso = (row) => {
    const d = row?.updated_at ? new Date(row.updated_at) : new Date();
    return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
  };

  if (stage === TRACKING_LABELS.LOST || stage === DISPLAY_STATUS.WON) {
    return applyTrackingOutcome(db, id, job, actor, stage, body);
  }

  if (!TRACKING_STAGES.includes(stage)) return deny('Invalid tracking stage.', 400);
  const next = await saveJob(db, id, {
    tracking_status: stage,
    display_status: displayAfterSubmit(stage),
    history: pushHistory(job, { actor, action: 'tracking', note: stage }),
  });
  publishWorkflowEvent({
    jobId: String(next._id),
    status: next.status,
    tracking_status: next.tracking_status,
    display_status: next.display_status,
    updated_at: updatedAtIso(next),
    client_email: next.client_email || '',
    assigned_emp_id: next.assigned_emp_id || '',
    team_id: next.team_id || '',
    routed_tl_emp_id: next.routed_tl_emp_id || '',
    archived: false,
  });
  return json({
    success: true,
    job: {
      ...sanitizeJobForAudience(next, 'staff'),
      tracking_editors: trackingEditorIds(next),
      tracking_team_ids: trackingTeamIds(next, assigneeTeamId),
    },
  });
}

function evidenceKind(file) {
  if (!file?.buffer || file.buffer.length > WORKFLOW_MAX_UPLOAD_BYTES) return null;
  const hex = file.buffer.subarray(0, 12).toString('hex');
  if (file.buffer.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (hex.startsWith('89504e470d0a1a0a')) return 'image/png';
  if (hex.startsWith('ffd8ff')) return 'image/jpeg';
  if (hex.startsWith('52494646') && file.buffer.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

async function mdAlertEmail() {
  return String(process.env.MD_ALERT_EMAIL || process.env.AUDIT_COPY_EMAIL || 'support@tgtenders.in').trim();
}

export async function handleJobQueries(request, id) {
  const { actor, error } = await requireStaffActor(request);
  if (error) return error;
  const db = await getDb();
  const job = await loadJob(db, id);
  if (!job) return deny('Job not found.', 404);
  if (!canSeeJob(actor, job)) return deny('Not allowed.');
  if (request.method === 'GET') {
    return json({ queries: (job.queries || []).map((query) => withQueryFlags(query)) });
  }
  if (!isBo(actor) && actor.role !== 'MD') return deny('Only the BO Team can raise a query.');
  const form = await request.formData().catch(() => null);
  const body = form ? {} : await request.json().catch(() => ({}));
  const title = String((form && form.get('title')) || body.title || '').trim();
  const description = String((form && form.get('description')) || body.description || '').trim();
  const type = String((form && form.get('type')) || body.type || 'OTHER').trim();
  if (!title) return deny('A query title is required.', 400);
  const query = buildQuery({ type, title, description, raisedBy: actor });
  const file = form ? await fileFromForm(form, 'evidence') : null;
  if (file) {
    const mime = evidenceKind(file);
    if (!mime) return deny('Evidence must be a PDF, PNG, JPG, or WebP under 4MB.', 400);
    file.type = mime;
    try {
      const uploaded = await uploadSlot(id, file, 'query_evidence');
      query.evidence.push({ ...uploaded, mime, uploaded_by: actor.empId, at: new Date() });
    } catch (err) {
      return deny(err.message || 'File storage failed.', 500);
    }
  }
  const oid = asObjectId(id);
  await jobsCol(db).updateOne({ _id: oid }, {
    $push: { queries: query },
    $set: { updated_at: new Date(), history: pushHistory(job, { actor, action: 'raise_query', note: title }) },
  });
  const audience = await db.collection('employees').find(
    { deleted: { $ne: true }, active: { $ne: false } },
    { projection: { emp_id: 1, designation: 1, role: 1, deleted: 1, active: 1 } },
  ).toArray();
  const message = `Query on ${job.bid_no || job.title}: ${title}`;
  await Promise.all(queryAlertRecipients(audience).map((recipient_emp_id) => createOpsAlert(db, {
    recipient_emp_id,
    type: 'QUERY',
    message,
    job_id: id,
  })));
  return json({ success: true, query: withQueryFlags(query) });
}

export async function handleJobQueryUpdate(request, id, qid) {
  const { actor, error } = await requireStaffActor(request);
  if (error) return error;
  const db = await getDb();
  const job = await loadJob(db, id);
  if (!job) return deny('Job not found.', 404);
  if (!canSeeJob(actor, job) && actor.role !== 'MD') return deny('Not allowed.');
  const queries = Array.isArray(job.queries) ? job.queries.map((row) => ({ ...row })) : [];
  const query = queries.find((row) => String(row.id) === String(qid));
  if (!query) return deny('Query not found.', 404);
  const contentType = String(request.headers.get('content-type') || '');
  let body = {};
  let form = null;
  if (contentType.includes('multipart/form-data')) {
    form = await request.formData();
    body = { action: String(form.get('action') || '').trim(), remarks: String(form.get('remarks') || ''), resolver_emp_id: String(form.get('resolver_emp_id') || '') };
  } else {
    body = await request.json().catch(() => ({}));
  }
  const act = String(body.action || '').trim();
  const now = new Date();
  if (act === 'resolve' || act === 'escalate' || act === 'reassign' || act === 'evidence') {
    if (!canResolveBoQuery(actor)) return deny('Only the BO Team can update a query.', 403);
  }
  if (act === 'reassign') return deny('Queries are shared with the BO Team. There is no assigned resolver.', 400);
  if (act === 'resolve') {
    const remarks = String(body.remarks || '').trim();
    if (!remarks) return deny('Resolution remarks are required.', 400);
    query.status = 'RESOLVED';
    query.resolution_remarks = remarks;
    query.resolved_by = actor.empId || actor.email || null;
    query.resolved_at = now;
  } else if (act === 'escalate') {
    query.escalated = true;
    query.escalated_at = now;
    query.escalated_by = actor.empId || actor.email || null;
    const { boQueryEmail } = await import('@/lib/email-templates');
    const mail = boQueryEmail({ bidNumber: job.bid_no, tenderTitle: job.title, event: 'escalated', title: query.title });
    await sendEmailSafe({
      to: await mdAlertEmail(),
      subject: mail.subject,
      html: mail.html,
      category: mail.category,
      job_id: String(id),
      bid_number: job.bid_no || '',
    });
    await createOpsAlert(db, {
      recipient_emp_id: job.bo_team_id || actor.empId,
      type: 'QUERY_ESCALATED',
      message: `Escalated query on ${job.bid_no || job.title}: ${query.title}`,
      job_id: id,
    });
  } else if (act === 'evidence') {
    const file = form ? await fileFromForm(form, 'evidence') : null;
    if (!file) return deny('Evidence file is required.', 400);
    const mime = evidenceKind(file);
    if (!mime) return deny('Evidence must be a PDF, PNG, JPG, or WebP under 4MB.', 400);
    file.type = mime;
    const uploaded = await uploadSlot(id, file, 'query_evidence');
    query.evidence = [...(query.evidence || []), { ...uploaded, mime, uploaded_by: actor.empId, at: now }];
  } else {
    return deny('Unknown query action.', 400);
  }
  query.updated_at = now;
  const next = await saveJob(db, id, {
    queries,
    history: pushHistory(job, { actor, action: `query_${act}`, note: query.title }),
  });
  return json({ success: true, query: withQueryFlags(query), job: sanitizeJobForAudience(next, 'staff') });
}

async function applyTrackingOutcome(db, id, job, actor, stage, body = {}) {
  const updatedAtIso = (row) => {
    const d = row?.updated_at ? new Date(row.updated_at) : new Date();
    return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
  };
  if (stage === 'Cancelled') {
    const archived = await archiveLostJob(db, job, actor, { reason: 'Cancelled' });
    await db.collection('bids').updateMany({ workflow_job_id: String(id) }, { $set: { status: 'Cancelled' } });
    publishWorkflowEvent({
      jobId: String(job._id),
      status: JOB_STATUS.SUBMITTED,
      tracking_status: job.tracking_status || '',
      display_status: 'Cancelled',
      updated_at: updatedAtIso(archived),
      client_email: job.client_email || '',
      assigned_emp_id: job.assigned_emp_id || '',
      team_id: job.team_id || '',
      routed_tl_emp_id: job.routed_tl_emp_id || '',
      archived: true,
    });
    return json({ success: true, archived: true, reason: 'Cancelled' });
  }
  if (stage === TRACKING_LABELS.LOST) {
    const archived = await archiveLostJob(db, job, actor);
    await db.collection('bids').updateMany({ workflow_job_id: String(id) }, { $set: { status: 'Lost' } });
    publishWorkflowEvent({
      jobId: String(job._id),
      status: JOB_STATUS.SUBMITTED,
      tracking_status: TRACKING_LABELS.LOST,
      display_status: TRACKING_LABELS.LOST,
      updated_at: updatedAtIso(archived),
      client_email: job.client_email || '',
      assigned_emp_id: job.assigned_emp_id || '',
      team_id: job.team_id || '',
      routed_tl_emp_id: job.routed_tl_emp_id || '',
      archived: true,
    });
    return json({ success: true, archived: true });
  }
  if (stage === DISPLAY_STATUS.WON || stage === TRACKING_LABELS.WON) {
    const l1_price = Number(String(body.l1_price ?? job.l1_quotation ?? '').replace(/,/g, '').trim());
    if (!Number.isFinite(l1_price) || l1_price <= 0) return deny('L1 price is required.', 400);
    const l1_quotation = body.l1_quotation ?? job.l1_quotation ?? l1_price;
    const l2_quotation = body.l2_quotation ?? job.l2_quotation ?? null;
    const l3_quotation = body.l3_quotation ?? job.l3_quotation ?? null;
    const result_screenshot = body.result_screenshot || job.result_screenshot || null;
    const next = await saveJob(db, id, {
      status: JOB_STATUS.WON,
      display_status: DISPLAY_STATUS.WON,
      tracking_status: DISPLAY_STATUS.WON,
      l1_price,
      l1_quotation,
      l2_quotation,
      l3_quotation,
      our_position: job.our_position || 'L1',
      our_position_type: job.our_position_type || 'L1',
      our_price: job.our_price ?? l1_price,
      result_remark: job.result_remark || null,
      result_at: job.bo_result?.at || new Date(),
      ...(result_screenshot ? { result_screenshot } : {}),
      ...(job.bo_result ? { bo_result: { ...job.bo_result, l1_price, l1_quotation, l2_quotation, l3_quotation } } : {}),
      history: pushHistory(job, { actor, action: 'won', from: job.status, to: JOB_STATUS.WON, note: String(l1_price) }),
    });
    await db.collection('bids').updateMany(
      { workflow_job_id: String(id) },
      { $set: { status: 'Won', l1_price, contract_value: l1_price } },
    );
    publishWorkflowEvent({
      jobId: String(next._id),
      status: next.status,
      tracking_status: next.tracking_status,
      display_status: next.display_status,
      updated_at: updatedAtIso(next),
      client_email: next.client_email || '',
      assigned_emp_id: next.assigned_emp_id || '',
      team_id: next.team_id || '',
      routed_tl_emp_id: next.routed_tl_emp_id || '',
      archived: false,
    });
    return json({ success: true, job: sanitizeJobForAudience(next, 'staff') });
  }
  return null;
}

export async function handleBoTracking(request, id) {
  const { actor, error } = await requireStaffActor(request);
  if (error) return error;
  const db = await getDb();
  const job = await loadJob(db, id);
  if (!job) return deny('Job not found.', 404);
  if (!canActOnBoJob(actor, job, 'checklist')) {
    return deny('Only the BO Team can update the submitted board.', 403);
  }
  if (job.status !== JOB_STATUS.SUBMITTED) return deny('Daily tracking applies after submission.', 400);
  const contentType = String(request.headers.get('content-type') || '');
  let body = {};
  let screenshot = null;
  if (contentType.includes('multipart/form-data')) {
    const form = request._workflowForm || await request.formData();
    body = {
      result: String(form.get('result') || ''),
      l1_quotation: form.get('l1_quotation'),
      l2_quotation: form.get('l2_quotation'),
      l3_quotation: form.get('l3_quotation'),
      l1_price: form.get('l1_price'),
      our_position_type: form.get('our_position_type'),
      our_position: form.get('our_position'),
      our_price: form.get('our_price'),
      result_remark: form.get('result_remark'),
      remarks: String(form.get('remarks') || form.get('result_remark') || ''),
      gem_status: String(form.get('gem_status') || ''),
    };
    screenshot = await fileFromForm(form, 'result_screenshot') || await fileFromForm(form, 'file');
  } else {
    body = await request.json().catch(() => ({}));
  }
  const result = String(body.result || '').trim().toUpperCase();
  if (result) {
    if (!BO_RESULTS.includes(result)) return deny('Result must be Won, Lost, or Cancelled.', 400);
    const remarks = String(body.remarks || '').trim();
    if (result === 'WON' || result === 'LOST') {
      const checked = validateFinalResult({
        result,
        l1: body.l1_quotation ?? body.l1_price,
        l2: body.l2_quotation,
        l3: body.l3_quotation,
        fileName: screenshot?.name || body.fileName,
        positionType: body.our_position_type,
        positionText: body.our_position,
        ourPrice: body.our_price,
        remark: body.result_remark || body.remarks,
      });
      if (!checked.ok) return deny(checked.error, 400);
      if (!screenshot) return deny('Result screenshot is required.', 400);
      const mime = evidenceKind(screenshot);
      if (!mime) return deny('Result screenshot must be a PNG, JPG, WEBP, or PDF under 4MB.', 400);
      screenshot.type = mime;
      let uploaded;
      try {
        uploaded = await uploadSlot(id, screenshot, 'result_screenshot');
      } catch (err) {
        return deny(err.message || 'File storage failed.', 500);
      }
      const result_screenshot = { ...uploaded, name: screenshot.name, content_type: mime };
      const shotMeta = {
        name: result_screenshot.name,
        r2_key: result_screenshot.r2_key || null,
        url: result_screenshot.url || null,
        content_type: result_screenshot.content_type,
      };
      job.l1_quotation = checked.l1_quotation;
      job.l2_quotation = checked.l2_quotation;
      job.l3_quotation = checked.l3_quotation;
      job.our_position = checked.our_position;
      job.our_position_type = checked.our_position_type;
      job.our_price = checked.our_price;
      job.result_remark = checked.result_remark;
      job.result_screenshot = result_screenshot;
      job.bo_result = {
        result,
        at: new Date(),
        by: actor.empId || actor.email || null,
        our_position: checked.our_position,
        our_position_type: checked.our_position_type,
        our_price: checked.our_price,
        l1_quotation: checked.l1_quotation,
        l2_quotation: checked.l2_quotation,
        l3_quotation: checked.l3_quotation,
        result_remark: checked.result_remark,
        result_screenshot: shotMeta,
        ...(remarks ? { remarks } : {}),
      };
      const payload = {
        l1_price: checked.l1_quotation,
        l1_quotation: checked.l1_quotation,
        l2_quotation: checked.l2_quotation,
        l3_quotation: checked.l3_quotation,
        result_screenshot,
      };
      if (result === 'WON') return applyTrackingOutcome(db, id, job, actor, TRACKING_LABELS.WON, payload);
      return applyTrackingOutcome(db, id, job, actor, TRACKING_LABELS.LOST, payload);
    }
    job.bo_result = {
      result,
      at: new Date(),
      by: actor.empId || actor.email || null,
      ...(remarks ? { remarks } : {}),
    };
    return applyTrackingOutcome(db, id, job, actor, 'Cancelled', body);
  }
  const built = buildBoTrackingEntry({
    actor,
    gemStatus: body.gem_status,
    competitors: body.competitors,
    ourRank: body.our_rank,
    remarks: body.remarks,
  });
  if (!built.ok) return deny(built.error, 400);
  const mirrored = mirrorTrackingStage(currentTrackingStage(job), built.entry.gem_status);
  const oid = asObjectId(id);
  const patch = { updated_at: new Date() };
  if (mirrored) {
    patch.tracking_status = mirrored;
    patch.display_status = mirrored;
  }
  await jobsCol(db).updateOne({ _id: oid }, {
    $set: patch,
    $push: { bo_tracking_log: built.entry, history: { at: new Date(), actor: actorLabel(actor), action: 'bo_tracking', note: built.entry.gem_status } },
  });
  const saved = await loadJob(db, id);
  return json({ success: true, entry: built.entry, job: sanitizeJobForAudience(saved, 'staff') });
}

export async function handleClone(request, id) {
  const { actor, error } = await requireStaffActor(request);
  if (error) return error;
  if (!(isGm(actor) || actor?.role === 'MD')) return deny('Only GM can clone a live tender for another client.');
  const db = await getDb();
  const job = await loadJob(db, id);
  if (!job) return deny('Job not found.', 404);
  if (!job.tender_id) return deny('Clone requires a published tender.', 400);
  const clone = await cloneLiveShell(db, actor, job);
  return json({ success: true, job: sanitizeJobForAudience(clone, 'staff') }, 201);
}

export async function handleArchiveGet(request) {
  const { actor, error } = await requireStaffActor(request);
  if (error) return error;
  if (actor.role !== 'MD' && !isGm(actor)) return deny('Only MD or GM can open the archive.', 403);
  const db = await getDb();
  const jobs = await listArchivedJobs(db);
  return json({ jobs: jobs.map((j) => sanitizeJobForAudience(j, 'staff')) });
}

export async function handleFileGet(request, id) {
  const db = await getDb();
  let job = await loadJob(db, id);
  let fromArchive = false;
  if (!job) {
    job = await loadArchivedJob(db, id);
    fromArchive = Boolean(job);
  }
  if (!job) return deny('Job not found.', 404);
  const slot = request.nextUrl.searchParams.get('slot') || 'sow';
  const isTenderSlot = slot === 'tender' || slot === 'tender_pdf';

  const staffHeader = String(request.headers.get('x-employee-email') || '').trim();
  const clientHeader = String(request.headers.get('x-client-id') || '').trim();
  const actor = await resolveActorRole(request);
  const useStaff = Boolean(staffHeader || (!clientHeader && actor?.role));

  if (fromArchive || useStaff) {
    if (!actor?.role) return deny('Please sign in with a staff account.', 401);
    if (fromArchive) {
      if (actor.role !== 'MD' && !isGm(actor) && !canSeeJob(actor, job)) return deny('Not allowed.');
    } else if (!canSeeJob(actor, job)) {
      return deny('Not allowed.');
    }
    const prepFile = (job.prep_files || []).find((file) => String(file?.slot || '') === String(slot));
    if (prepFile && !canViewPrepFiles(actor, job)) return deny(prepLockLabel(job.status), 403);
  } else {
    const clientEmail = await resolveClientEmail(request);
    const isClient = clientEmail && String(job.client_email || '').toLowerCase() === clientEmail;
    if (!isClient) return deny('Please sign in with a staff account.', 401);
    const renovatedVisible = slot === 'quotation_renovated' && [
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
    ].includes(job.status);
    const allowed = isTenderSlot || slot === 'sow' || slot === 'quotation' || renovatedVisible
      || (slot === 'receipt' && (job.status === JOB_STATUS.SUBMITTED || job.status === JOB_STATUS.WON));
    if (!allowed) return deny('Internal files are not visible to clients.');
  }

  if (isTenderSlot) {
    const pack = await originalTenderPackFile(db, job);
    if (!pack?.buffer?.length) return deny('Original tender PDF is missing.', 404);
    const name = pack.name || 'tender.pdf';
    const head = Buffer.from(pack.buffer.subarray(0, 5)).toString('latin1');
    const zip = pack.buffer.length >= 4 && pack.buffer.subarray(0, 4).toString('hex') === '504b0304';
    const contentType = zip ? 'application/zip' : (head === '%PDF-' ? 'application/pdf' : 'application/octet-stream');
    const inline = contentType === 'application/pdf';
    return new NextResponse(new Uint8Array(pack.buffer), {
      status: 200,
      headers: {
        'Content-Type': contentType,
        'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${encodeURIComponent(name)}"`,
        'Content-Length': String(pack.buffer.length),
        'Cache-Control': 'no-store',
      },
    });
  }

  let meta = null;
  if (slot === 'sow') meta = job.sow;
  else if (slot === 'quotation') meta = job.quotation;
  else if (slot === 'quotation_renovated') meta = job.quotation_renovated;
  else if (slot === 'quotation_reference') meta = job.quotation_reference;
  else if (slot === 'checklist') meta = job.checklist_file;
  else if (slot === 'receipt') meta = job.receipt;
  else if (slot === 'result_screenshot') meta = job.result_screenshot;
  else meta = (job.prep_files || []).find((f) => f.slot === slot);

  if (!meta) return deny('File not found.', 404);

  const buf = await bufferFromWorkflowSlot(meta, job);
  if (!buf?.length) return deny('Could not read file from storage.', 500);
  const contentType = slot === 'result_screenshot'
    ? (meta.content_type || 'application/octet-stream')
    : 'application/pdf';
  return new NextResponse(new Uint8Array(buf), {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Content-Disposition': `inline; filename="${encodeURIComponent(meta.name || 'document.pdf')}"`,
      'Content-Length': String(buf.length),
      'Cache-Control': 'no-store',
    },
  });
}

export async function handleClientQuoteDecision(request, id) {
  const db = await getDb();
  const session = await resolveClientSession(request);
  const denied = impersonationDenied(session);
  if (denied) return denied;
  const job = await loadJob(db, id);
  const guard = clientQuoteDecisionGuard({
    session,
    job,
    decision: 'approve',
  });
  if (!guard.ok) return deny(guard.error, guard.status);
  let body = {};
  try { body = await request.json(); } catch { body = {}; }
  if (body && body.decision && String(body.decision).toLowerCase() !== 'approve') {
    return deny('Renovated quotations can only be approved.', 400);
  }
  const email = String(session.email || '').trim().toLowerCase();
  const planBlock = await requireActiveClientPlan(db, email);
  if (planBlock) return planBlock;
  const next = await saveJob(db, id, {
    status: JOB_STATUS.MD_CHECKLIST,
    display_status: DISPLAY_STATUS.IN_PROGRESS,
    client_quote_decision: {
      decision: 'APPROVED',
      remarks: null,
      at: new Date(),
      audit: requestAuditMeta(request, { email, isImpersonated: false }),
    },
    history: pushHistory(job, {
      actor: { name: email, email },
      action: 'client_quote_approve',
      from: job.status,
      to: JOB_STATUS.MD_CHECKLIST,
    }),
  });
  await pushQuoteLog(db, id, buildQuotationLogEntry({
    action: 'client_quote_approve',
    actor: { email, name: email },
    cycle: job.quotation_cycle,
    note: 'approved',
  }));
  if (job.bo_team_id) {
    const lead = await db.collection('employees').findOne({ emp_id: job.bo_team_id }, { projection: { email: 1, emp_id: 1 } });
    const mail = quoteDecisionEmail({
      bidNumber: job.bid_no,
      tenderTitle: job.title,
      decision: 'approved by the client',
    });
    await notifyQuote(db, job, mail, lead ? [lead] : []);
  }
  return json({ success: true, job: sanitizeJobForAudience(next, 'client') });
}

export async function handleClientQueue(request) {
  const db = await getDb();
  const queryEmail = String(request.nextUrl.searchParams.get('email') || '').trim();
  const ident = clientIdentFromRequest(request)
    || (await resolveClientEmail(request))
    || queryEmail
    || '';
  if (!ident) return deny('Client identity required.', 401);
  const user = await findExistingClient(db, ident);
  if (!user) return deny('Client not found.', 404);
  const email = String(user.email || '').toLowerCase();
  const jobs = await jobsCol(db).find({
    client_email: email,
    status: { $in: CLIENT_VISIBLE_STATUSES },
  }).sort({ updated_at: -1 }).toArray();
  return json({ jobs: jobs.map((j) => sanitizeJobForAudience(j, 'client')) });
}

export { json, deny };
