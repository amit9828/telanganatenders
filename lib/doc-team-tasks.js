import { getDb } from '@/lib/db';
import { asObjectId } from '@/lib/workflow';
import { DESIGNATIONS, isGmActor, resolveActorRole, resolveStaffDesignation } from '@/lib/staff-auth';
import { computeDocTaskStatus, compareDocTasks, normalizeIsoDate } from '@/lib/doc-task-dates';
import { buildDeleteAudit } from '@/lib/bo-team';
import { ACTIVE_SUGGESTION_STATUSES } from '@/lib/suggestion-policy';

export const DOC_TASK_DUPLICATE = 'This bid is already on the sheet for this client.';

export function docTaskConflict(message = DOC_TASK_DUPLICATE) {
  const err = new Error(message);
  err.code = 'DOC_TASK_CONFLICT';
  return err;
}

export function isDocTaskConflict(err) {
  return err?.code === 'DOC_TASK_CONFLICT' || err?.code === 11000;
}

function tasks(db) {
  return db.collection('doc_team_tasks');
}

function namesFromClient(client) {
  return {
    clientName: String(client?.client_name || '').trim(),
    companyName: String(client?.company_name || '').trim(),
  };
}

function deskOf(actor) {
  if (!actor?.role) return null;
  if (actor.role === 'MD') return 'md';
  if (isGmActor(actor)) return 'gm';
  if (actor.designation === DESIGNATIONS.DOC_TEAM_TL) return 'tl';
  if (actor.designation === DESIGNATIONS.DOC_TEAM_MEMBER && actor.empId) return 'maker';
  return null;
}

const ACTIVE_ROW = { inactive: { $ne: true } };

/**
 * Takes a row off the sheet without deleting it. The id and bid number move into
 * `inactive_original` so neither unique index (workflowJobId, bidNumber + clientEmail) collides.
 */
export async function deactivateTaskRow(db, row, reason = 'stale') {
  if (!row?._id || row.inactive === true) return;
  await tasks(db).updateOne({ _id: row._id }, {
    $set: {
      inactive: true,
      inactive_at: new Date(),
      inactive_reason: String(reason || 'stale'),
      inactive_original: { workflowJobId: row.workflowJobId || null, bidNumber: row.bidNumber || null },
      workflowJobId: `${row.workflowJobId || 'none'}:inactive:${row._id}`,
    },
    $unset: { bidNumber: '' },
  });
}

export async function deactivateTasksForJob(db, jobId, reason = 'job deleted') {
  const workflowJobId = String(jobId || '');
  if (!workflowJobId) return;
  const rows = await tasks(db).find({ workflowJobId, ...ACTIVE_ROW }).toArray();
  for (const row of rows) await deactivateTaskRow(db, row, reason);
}

async function rowJobIsActive(db, row) {
  const oid = asObjectId(row?.workflowJobId);
  if (!oid) return false;
  const job = await db.collection('workflow_jobs').findOne(
    { _id: oid },
    { projection: { status: 1, archived_at: 1, archive_reason: 1, parked_client_email: 1, client_email: 1, deleted: 1 } },
  );
  if (!job || job.deleted === true || job.archived_at || job.archive_reason) return false;
  if (ACTIVE_SUGGESTION_STATUSES.includes(job.status)) return true;
  const email = String(row.clientEmail || '').toLowerCase();
  return job.status === 'LIVE' && Boolean(email) && String(job.parked_client_email || '').toLowerCase() === email;
}

/**
 * One active sheet row per bid per client. A row left by a deleted, archived, or
 * finished job is set inactive instead of blocking the new suggestion.
 */
export async function assertBidAvailable(db, bidNumber, clientEmail, workflowJobId) {
  if (!bidNumber || !clientEmail) return;
  const others = await tasks(db).find({
    bidNumber,
    clientEmail,
    workflowJobId: { $ne: String(workflowJobId) },
  }).toArray();
  for (const other of others) {
    if (await rowJobIsActive(db, other)) throw docTaskConflict();
    await deactivateTaskRow(db, other, 'stale: job no longer active');
  }
}

function identityFromJob(job, client) {
  const names = namesFromClient(client);
  const bidNumber = String(job?.bid_no || '').trim();
  return {
    workflowJobId: String(job._id),
    ...(bidNumber ? { bidNumber } : {}),
    clientEmail: String(job?.client_email || client?.email || '').trim().toLowerCase(),
    clientName: names.clientName,
    companyName: names.companyName,
    lastDate: normalizeIsoDate(job?.last_date || job?.tender_date),
  };
}

export async function ensureQuotationTask(db, job, client) {
  const identity = identityFromJob(job, client);
  if (!identity.clientEmail) {
    identity.clientEmail = String(job?.parked_client_email || client?.email || '').trim().toLowerCase();
  }
  await assertBidAvailable(db, identity.bidNumber, identity.clientEmail, identity.workflowJobId);
  const now = new Date();
  const existing = await tasks(db).findOne({ workflowJobId: identity.workflowJobId });
  if (existing) {
    const status = existing.status || computeDocTaskStatus(existing);
    if (status !== 'Waiting for Quotation') return existing;
    const update = { $set: { ...identity, updatedAt: now } };
    if (!identity.bidNumber) update.$unset = { bidNumber: '' };
    await tasks(db).updateOne({ _id: existing._id }, update);
    return existing;
  }
  const created = {
    ...identity,
    quotationRequired: true,
    missingDocuments: false,
    workCompleted: false,
    assignedEmployeeId: '',
    assignedEmployeeName: '',
    status: 'Waiting for Quotation',
    clientNextUpdateDate: null,
    missingDocDetails: '',
    checklistError: '',
    remark: '',
    createdAt: now,
    updatedAt: now,
  };
  await tasks(db).insertOne(created);
  return created;
}

export async function ensureDocTaskFromSuggestion(db, job, client) {
  return ensureQuotationTask(db, job, client);
}

export async function backfillSuggestionDocTasks(db) {
  const jobs = await db.collection('workflow_jobs').find({
    $or: [
      { status: 'AWAITING_CLIENT' },
      { status: 'LIVE', parked_client_email: { $exists: true, $nin: [null, ''] } },
    ],
  }, { projection: { bid_no: 1, client_email: 1, parked_client_email: 1, last_date: 1 } }).toArray();
  if (!jobs.length) return;
  const emails = [...new Set(jobs.map((job) => String(job.client_email || job.parked_client_email || '').trim().toLowerCase()).filter(Boolean))];
  const users = emails.length
    ? await db.collection('users').find({ email: { $in: emails } }, { projection: { email: 1, client_name: 1, company_name: 1 } }).toArray()
    : [];
  const byEmail = new Map(users.map((user) => [String(user.email || '').toLowerCase(), user]));
  for (const job of jobs) {
    const email = String(job.client_email || job.parked_client_email || '').trim().toLowerCase();
    try {
      await ensureQuotationTask(db, { ...job, client_email: email || job.client_email }, byEmail.get(email) || null);
    } catch (err) {
      if (!isDocTaskConflict(err)) console.error('[doc-tasks] suggestion backfill skipped:', err?.message || err);
    }
  }
}

export async function deleteQuotationTaskForJob(db, jobId) {
  const workflowJobId = String(jobId || '');
  if (!workflowJobId) return;
  await tasks(db).deleteMany({ workflowJobId, status: 'Waiting for Quotation' });
}

const SUGGESTION_JOBS = {
  $or: [
    { status: 'AWAITING_CLIENT' },
    { status: 'LIVE', parked_client_email: { $exists: true, $nin: [null, ''] } },
  ],
};

function suggestionClientEmail(job) {
  return String(job?.client_email || job?.parked_client_email || '').trim().toLowerCase();
}

export async function retainJobsWithLiveClients(db, jobs) {
  const emails = [...new Set(jobs.map(suggestionClientEmail).filter(Boolean))];
  const users = emails.length
    ? await db.collection('users').find(
      { $expr: { $in: [{ $toLower: { $ifNull: ['$email', ''] } }, emails] } },
      { projection: { email: 1, client_name: 1, company_name: 1 } },
    ).toArray()
    : [];
  const byEmail = new Map(users.map((user) => [String(user.email || '').trim().toLowerCase(), user]));
  return {
    jobs: jobs.filter((job) => byEmail.has(suggestionClientEmail(job))),
    byEmail,
  };
}

const JOB_FILE_PROJECTION = {
  'tender_pdf.pdf_base64': 0,
  'sow.pdf_base64': 0,
  'checklist_file.pdf_base64': 0,
  'receipt.pdf_base64': 0,
  'prep_files.pdf_base64': 0,
  history: 0,
};

/**
 * One membership rule for Global Suggestions and Waiting for Quotation.
 * Rows are the quotation tasks that exist after sync, sorted like the sheet.
 * Jobs are those same workflow jobs in that same order. A bid conflict, or a
 * task that has already left Waiting for Quotation, is in neither list.
 */
export async function loadSuggestionMirror(db) {
  const found = await db.collection('workflow_jobs').find(SUGGESTION_JOBS, {
    projection: JOB_FILE_PROJECTION,
  }).toArray();
  const { jobs, byEmail } = await retainJobsWithLiveClients(db, found);
  const liveIds = new Set(jobs.map((job) => String(job._id)));
  const existing = await tasks(db).find(
    { status: 'Waiting for Quotation', ...ACTIVE_ROW },
    { projection: { workflowJobId: 1 } },
  ).toArray();
  const stale = existing.filter((row) => !liveIds.has(String(row.workflowJobId || ''))).map((row) => row._id);
  if (stale.length) await tasks(db).deleteMany({ _id: { $in: stale } });
  for (const job of jobs) {
    const email = suggestionClientEmail(job);
    try {
      await ensureQuotationTask(db, { ...job, client_email: email || job.client_email }, byEmail.get(email) || null);
    } catch (err) {
      if (!isDocTaskConflict(err)) console.error('[doc-tasks] suggestion sync skipped:', err?.message || err);
    }
  }
  const docs = await tasks(db).find({ status: 'Waiting for Quotation', ...ACTIVE_ROW }).toArray();
  const byId = new Map(jobs.map((job) => [String(job._id), job]));
  const ordered = docs
    .map(presentDocTask)
    .filter((row) => liveIds.has(String(row.workflowJobId || '')))
    .sort(compareDocTasks)
    .map((row) => ({ row, job: byId.get(String(row.workflowJobId)) }))
    .filter((pair) => pair.job);
  return {
    rows: ordered.map((pair) => pair.row),
    jobs: ordered.map((pair) => pair.job),
  };
}

export async function syncQuotationTasks(db) {
  const { rows } = await loadSuggestionMirror(db);
  return rows.length;
}

export async function dropStaleQuotationTasks(db) {
  await syncQuotationTasks(db);
}

export async function ensureDocumentsTask(db, job, member) {
  const email = String(job?.client_email || '').trim().toLowerCase();
  const client = email
    ? await db.collection('users').findOne({ email }, { projection: { client_name: 1, company_name: 1, email: 1 } })
    : null;
  const identity = identityFromJob(job, client);
  await assertBidAvailable(db, identity.bidNumber, identity.clientEmail, identity.workflowJobId);
  const now = new Date();
  const assignee = {
    assignedEmployeeId: String(member?.emp_id || ''),
    assignedEmployeeName: member?.name || String(member?.emp_id || ''),
  };
  const existing = await tasks(db).findOne({ workflowJobId: identity.workflowJobId });
  if (existing) {
    const status = existing.status || computeDocTaskStatus(existing);
    if (status === 'Under Preparation' || status === 'Completed') {
      await tasks(db).updateOne({ _id: existing._id }, { $set: { ...assignee, updatedAt: now } });
      return;
    }
    const next = {
      ...existing,
      ...identity,
      ...assignee,
      quotationRequired: false,
      missingDocuments: true,
    };
    const update = {
      $set: {
        ...identity,
        ...assignee,
        quotationRequired: false,
        missingDocuments: true,
        status: computeDocTaskStatus(next),
        updatedAt: now,
      },
    };
    if (!identity.bidNumber) update.$unset = { bidNumber: '' };
    await tasks(db).updateOne({ _id: existing._id }, update);
    return;
  }
  const created = {
    ...identity,
    ...assignee,
    quotationRequired: false,
    missingDocuments: true,
    workCompleted: false,
    status: 'Waiting for Documents',
    clientNextUpdateDate: null,
    missingDocDetails: '',
    checklistError: '',
    remark: '',
    createdAt: now,
    updatedAt: now,
  };
  await tasks(db).insertOne(created);
}

export async function applyChecklistToDocTask(db, job) {
  const email = String(job?.client_email || '').trim().toLowerCase();
  const client = email
    ? await db.collection('users').findOne({ email }, { projection: { client_name: 1, company_name: 1, email: 1 } })
    : null;
  const identity = identityFromJob(job, client);
  await assertBidAvailable(db, identity.bidNumber, identity.clientEmail, identity.workflowJobId);
  const now = new Date();
  const existing = await tasks(db).findOne({ workflowJobId: identity.workflowJobId });
  if (existing) {
    const bidNumber = identity.bidNumber || existing.bidNumber || '';
    const next = {
      ...existing,
      bidNumber,
      clientEmail: identity.clientEmail || existing.clientEmail || '',
      clientName: identity.clientName || existing.clientName || '',
      companyName: identity.companyName || existing.companyName || '',
      lastDate: identity.lastDate || existing.lastDate || null,
      missingDocuments: true,
      quotationRequired: false,
    };
    const update = {
      $set: {
        clientEmail: next.clientEmail,
        clientName: next.clientName,
        companyName: next.companyName,
        lastDate: next.lastDate,
        missingDocuments: true,
        quotationRequired: false,
        status: computeDocTaskStatus(next),
        updatedAt: now,
      },
    };
    if (bidNumber) update.$set.bidNumber = bidNumber;
    await tasks(db).updateOne({ _id: existing._id }, update);
    return;
  }
  const created = {
    ...identity,
    quotationRequired: false,
    missingDocuments: true,
    workCompleted: false,
    assignedEmployeeId: '',
    assignedEmployeeName: '',
    clientNextUpdateDate: null,
    missingDocDetails: '',
    checklistError: '',
    remark: '',
    createdAt: now,
    updatedAt: now,
  };
  created.status = computeDocTaskStatus(created);
  await tasks(db).insertOne(created);
}

async function hydrateLastDates(db, docs) {
  const oids = [];
  const seen = new Set();
  for (const doc of docs || []) {
    const oid = asObjectId(doc.workflowJobId);
    if (!oid) continue;
    const key = String(oid);
    if (seen.has(key)) continue;
    seen.add(key);
    oids.push(oid);
  }
  const jobs = oids.length
    ? await db.collection('workflow_jobs').find(
      { _id: { $in: oids } },
      { projection: { last_date: 1, tender_date: 1 } },
    ).toArray()
    : [];
  const byId = new Map(jobs.map((job) => [String(job._id), job]));
  const persist = [];
  const rows = (docs || []).map((doc) => {
    const job = byId.get(String(doc.workflowJobId || ''));
    const snapshot = normalizeIsoDate(doc.lastDate);
    const fromJob = normalizeIsoDate(job?.last_date || job?.tender_date);
    const lastDate = snapshot || fromJob || '';
    if (!snapshot && fromJob && doc._id) persist.push({ id: doc._id, lastDate: fromJob });
    return presentDocTask({ ...doc, lastDate });
  }).sort(compareDocTasks);
  if (persist.length) {
    await Promise.all(persist.map((row) => tasks(db).updateOne({ _id: row.id }, { $set: { lastDate: row.lastDate } })));
  }
  return rows;
}

export function presentDocTask(doc) {
  return {
    id: String(doc._id),
    workflowJobId: doc.workflowJobId || '',
    bidNumber: doc.bidNumber || '',
    clientEmail: doc.clientEmail || '',
    clientName: doc.clientName || '',
    companyName: doc.companyName || '',
    assignedEmployeeId: doc.assignedEmployeeId || '',
    assignedEmployeeName: doc.assignedEmployeeName || '',
    lastDate: doc.lastDate || '',
    clientNextUpdateDate: doc.clientNextUpdateDate || '',
    quotationRequired: doc.quotationRequired === true,
    missingDocuments: doc.missingDocuments === true,
    missingDocDetails: doc.missingDocDetails || '',
    checklistError: doc.checklistError || '',
    workCompleted: doc.workCompleted === true,
    remark: doc.remark || '',
    status: doc.status || computeDocTaskStatus(doc),
  };
}

export async function aggregateDocTaskSummary(db) {
  const grouped = await tasks(db).aggregate([
    { $match: ACTIVE_ROW },
    { $group: { _id: '$status', count: { $sum: 1 } } },
  ]).toArray();
  const summary = {
    waitingForQuotation: 0,
    waitingForDocuments: 0,
    underPreparation: 0,
    completed: 0,
    totalOngoing: 0,
  };
  for (const row of grouped) {
    const count = Number(row.count) || 0;
    if (row._id === 'Waiting for Quotation') summary.waitingForQuotation = count;
    else if (row._id === 'Waiting for Documents') summary.waitingForDocuments = count;
    else if (row._id === 'Under Preparation') summary.underPreparation = count;
    else if (row._id === 'Completed') summary.completed = count;
  }
  summary.totalOngoing = summary.waitingForQuotation + summary.waitingForDocuments + summary.underPreparation;
  return summary;
}

function visibleFilter(actor) {
  const desk = deskOf(actor);
  if (!desk) return { filter: null, desk };
  if (desk === 'md' || desk === 'gm' || desk === 'tl') return { filter: {}, desk };
  const quotation = { status: 'Waiting for Quotation' };
  if (desk === 'maker') {
    return { filter: { $or: [{ assignedEmployeeId: String(actor.empId) }, quotation] }, desk };
  }
  return { filter: quotation, desk };
}

const QUOTATION = 'Waiting for Quotation';

/** Jobs the GM has sent to the client. Parked Suggestion Bar jobs are not in this set. */
export function sentToClientIds(mirrorJobs) {
  return new Set((mirrorJobs || [])
    .filter((job) => job?.status === 'AWAITING_CLIENT')
    .map((job) => String(job._id)));
}

/** The Doc Team never sees a quotation row while its tender is still on the Suggestion Bar. */
export function hideParked(rows, sentIds) {
  return (rows || []).filter((row) => row.status !== QUOTATION || sentIds.has(String(row.workflowJobId || '')));
}

async function isParkedQuotationRow(db, row) {
  const status = row?.status || computeDocTaskStatus(row);
  if (status !== QUOTATION) return false;
  const oid = asObjectId(row.workflowJobId);
  if (!oid) return true;
  const job = await db.collection('workflow_jobs').findOne({ _id: oid }, { projection: { status: 1 } });
  return job?.status !== 'AWAITING_CLIENT';
}

async function loadVisible(db, actor) {
  const scope = visibleFilter(actor);
  if (!scope.filter) return { ...scope, rows: [] };
  const docs = await tasks(db).find({ ...scope.filter, ...ACTIVE_ROW }).toArray();
  const rows = await hydrateLastDates(db, docs);
  return { ...scope, rows };
}

function asBool(value) {
  if (value === true || value === false) return value;
  const text = String(value ?? '').trim().toLowerCase();
  if (text === 'true' || text === 'yes' || text === '1') return true;
  if (text === 'false' || text === 'no' || text === '0') return false;
  return null;
}

async function routedToTl(db, actor, row) {
  if (deskOf(actor) !== 'tl') return false;
  const empId = String(actor.empId || '');
  if (!empId || !row?.workflowJobId) return false;
  const oid = asObjectId(row.workflowJobId);
  if (!oid) return false;
  const job = await db.collection('workflow_jobs').findOne({ _id: oid }, { projection: { team_id: 1, routed_tl_emp_id: 1 } });
  return Boolean(job && (String(job.team_id || '') === empId || String(job.routed_tl_emp_id || '') === empId));
}

export async function handleDocTasksGet(request) {
  const actor = await resolveActorRole(request);
  const desk = deskOf(actor);
  if (!desk) return { error: 'Please sign in with a staff account.', status: 401 };
  const db = await getDb();
  const mirror = await loadSuggestionMirror(db);
  const sentIds = sentToClientIds(mirror.jobs);
  const view = new URL(request.url).searchParams.get('view');
  if (view === 'assignees') {
    if (desk !== 'gm' && desk !== 'tl') return { error: 'Only a GM or TL can assign a maker.', status: 403 };
    const members = await db.collection('employees').find({
      deleted: { $ne: true },
      active: { $ne: false },
    }, { projection: { emp_id: 1, name: 1, designation: 1, role: 1 } }).toArray();
    const assignees = members
      .filter((member) => resolveStaffDesignation(member) === DESIGNATIONS.DOC_TEAM_MEMBER)
      .map((member) => ({ empId: member.emp_id, name: member.name || member.emp_id }))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));
    return { body: { assignees } };
  }
  const summary = await aggregateDocTaskSummary(db);
  summary.waitingForQuotation = mirror.rows.filter((row) => sentIds.has(String(row.workflowJobId || ''))).length;
  summary.totalOngoing = summary.waitingForQuotation + summary.waitingForDocuments + summary.underPreparation;
  if (view === 'summary') return { body: summary };
  const { rows, desk: rowDesk } = await loadVisible(db, actor);
  const body = { tasks: hideParked(rows, sentIds), summary };
  if (rowDesk === 'maker') {
    const docs = await tasks(db).find(ACTIVE_ROW).toArray();
    body.overview = hideParked(await hydrateLastDates(db, docs), sentIds).sort(compareDocTasks);
  }
  return { body };
}

async function canAdvanceTask(db, actor, row) {
  const desk = deskOf(actor);
  if (desk === 'gm') return true;
  if (desk === 'maker' && String(row?.assignedEmployeeId || '') === String(actor.empId || '')) return true;
  if (desk === 'tl') return routedToTl(db, actor, row);
  return false;
}

async function applyStageAction(db, actor, existing, action) {
  if (!(await canAdvanceTask(db, actor, existing))) {
    return { error: 'You cannot move this row.', status: 403 };
  }
  const status = existing.status || computeDocTaskStatus(existing);
  const now = new Date();
  if (action === 'documentSubmitted') {
    if (status !== 'Waiting for Documents') return { error: 'Document Submitted is only for Waiting for Documents.', status: 400 };
    const next = { ...existing, quotationRequired: false, missingDocuments: false, workCompleted: false };
    const patch = {
      quotationRequired: false,
      missingDocuments: false,
      workCompleted: false,
      status: computeDocTaskStatus(next),
      updatedAt: now,
    };
    await tasks(db).updateOne({ _id: existing._id }, { $set: patch });
    return { body: { task: presentDocTask({ ...existing, ...patch }) } };
  }
  if (action === 'markCompleted') {
    if (status !== 'Under Preparation') return { error: 'Completed is only for Under Preparation.', status: 400 };
    const patch = { workCompleted: true, status: 'Completed', updatedAt: now };
    await tasks(db).updateOne({ _id: existing._id }, { $set: patch });
    return { body: { task: presentDocTask({ ...existing, ...patch }) } };
  }
  if (action === 'submitDocuments') {
    if (status !== 'Completed') return { error: 'Documents Submitted is only for a completed row.', status: 400 };
    await tasks(db).deleteOne({ _id: existing._id });
    return { body: { success: true, deleted: true } };
  }
  return { error: 'Unknown action.', status: 400 };
}

export async function handleDocTaskPut(request, id) {
  const actor = await resolveActorRole(request);
  const desk = deskOf(actor);
  if (!desk) return { error: 'Please sign in with a staff account.', status: 401 };
  if (desk === 'md') return { error: 'The MD desk is read-only.', status: 403 };
  const oid = asObjectId(id);
  if (!oid) return { error: 'Row not found.', status: 404 };
  const db = await getDb();
  const existing = await tasks(db).findOne({ _id: oid, ...ACTIVE_ROW });
  if (!existing || await isParkedQuotationRow(db, existing)) return { error: 'Row not found.', status: 404 };
  const body = await request.json().catch(() => ({}));
  const action = String(body.action || '').trim();
  if (action) return applyStageAction(db, actor, existing, action);

  if ((desk === 'gm' || desk === 'tl') && 'clientNextUpdateDate' in body && !('assignedEmployeeId' in body)) {
    const currentStatus = existing.status || computeDocTaskStatus(existing);
    if (currentStatus !== 'Waiting for Quotation') {
      return { error: 'Client Next Update Date is only edited on Waiting for Quotation.', status: 400 };
    }
    const text = String(body.clientNextUpdateDate ?? '');
    const saved = { clientNextUpdateDate: text, updatedAt: new Date() };
    await tasks(db).updateOne({ _id: oid }, { $set: saved });
    return { body: { task: presentDocTask({ ...existing, ...saved }) } };
  }

  if (desk === 'gm' || desk === 'tl') {
    if (desk === 'tl' && !(await routedToTl(db, actor, existing))) {
      return { error: 'This row is outside your team.', status: 403 };
    }
    if (!('assignedEmployeeId' in body)) return { error: 'Choose an employee.', status: 400 };
    const currentStatus = existing.status || computeDocTaskStatus(existing);
    if (currentStatus === 'Waiting for Quotation') {
      return { error: 'Assign an employee after this row reaches Waiting for Documents.', status: 400 };
    }
    const assignedEmployeeId = String(body.assignedEmployeeId || '').trim();
    if (!assignedEmployeeId) {
      const cleared = {
        assignedEmployeeId: '',
        assignedEmployeeName: '',
        updatedAt: new Date(),
      };
      await tasks(db).updateOne({ _id: oid }, { $set: cleared });
      return { body: { task: presentDocTask({ ...existing, ...cleared }) } };
    }
    const member = await db.collection('employees').findOne({
      emp_id: assignedEmployeeId,
      deleted: { $ne: true },
      active: { $ne: false },
    });
    if (!member || resolveStaffDesignation(member) !== DESIGNATIONS.DOC_TEAM_MEMBER) {
      return { error: 'Assign a Doc Team employee.', status: 400 };
    }
    const patch = {
      assignedEmployeeId,
      assignedEmployeeName: member.name || assignedEmployeeId,
      updatedAt: new Date(),
    };
    await tasks(db).updateOne({ _id: oid }, { $set: patch });
    return { body: { task: presentDocTask({ ...existing, ...patch }) } };
  }

  const assignedToMaker = String(existing.assignedEmployeeId || '') === String(actor.empId || '');
  const quotationOpen = (existing.status || computeDocTaskStatus(existing)) === 'Waiting for Quotation';
  if (!assignedToMaker && !quotationOpen) return { error: 'This row is not assigned to you.', status: 403 };
  if (!assignedToMaker) {
    const extra = Object.keys(body).filter((key) => key !== 'quotationRequired' && key !== 'clientNextUpdateDate');
    if (extra.length) return { error: 'This row is not assigned to you.', status: 403 };
  }
  const patch = {};
  if ('clientNextUpdateDate' in body) patch.clientNextUpdateDate = String(body.clientNextUpdateDate ?? '');
  for (const key of ['quotationRequired', 'missingDocuments', 'workCompleted']) {
    if (key in body) {
      const flag = asBool(body[key]);
      if (flag == null) return { error: 'Choose Yes or No.', status: 400 };
      patch[key] = flag;
    }
  }
  for (const key of ['missingDocDetails', 'checklistError', 'remark']) {
    if (key in body) patch[key] = String(body[key] ?? '');
  }
  if (!Object.keys(patch).length) return { error: 'Nothing to save.', status: 400 };
  const next = { ...existing, ...patch };
  patch.status = computeDocTaskStatus(next);
  patch.updatedAt = new Date();
  await tasks(db).updateOne({ _id: oid }, { $set: patch });
  return { body: { task: presentDocTask({ ...existing, ...patch }) } };
}

export async function handleDocTaskDelete(request, id) {
  const actor = await resolveActorRole(request);
  const desk = deskOf(actor);
  if (!desk) return { error: 'Please sign in with a staff account.', status: 401 };
  if (desk !== 'md') return { error: 'Only MD can delete.', status: 403 };
  const oid = asObjectId(id);
  if (!oid) return { error: 'Row not found.', status: 404 };
  const db = await getDb();
  const existing = await tasks(db).findOne({ _id: oid, ...ACTIVE_ROW });
  if (!existing || await isParkedQuotationRow(db, existing)) return { error: 'Row not found.', status: 404 };
  let reason = '';
  try {
    const url = new URL(request.url);
    reason = String(url.searchParams.get('reason') || '').trim();
    if (!reason && String(request.headers.get('content-type') || '').includes('application/json')) {
      const body = await request.clone().json();
      reason = String(body?.reason || '').trim();
    }
  } catch { /* reason stays empty */ }
  await tasks(db).deleteOne({ _id: oid });
  await db.collection('delete_audit_log').insertOne({
    ...buildDeleteAudit(actor, reason),
    collection: 'doc_team_tasks',
    target: String(id),
  }).catch((err) => console.error('[delete-audit]', err?.message || err));
  return { body: { success: true } };
}
