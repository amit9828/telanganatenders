import assert from 'node:assert/strict';
import test from 'node:test';
import { matchDesignation, deskPathForDesignation, DESIGNATIONS } from '../lib/designations.js';
import { assertClientNotImpersonated } from '../lib/receipt-otp.js';
import {
  canActOnBoJob,
  canDelete,
  clientQuoteDecisionGuard,
  nextStatusFor,
  buildDeleteAudit,
  isQueryOverdue,
  mirrorTrackingStage,
  validateCompetitors,
  boSubmittedBucket,
  groupBoSubmitted,
  buildQuery,
  buildBoTrackingEntry,
  queryAlertRecipients,
  canResolveBoQuery,
  canListDocTls,
  groupBoQuotations,
  actionStatusOk,
  docsCompleteError,
  submitTenderError,
  selfClaimPatch,
  MIN_PREP_FILES,
} from '../lib/bo-team.js';
import { canEnterDesk, deskOf } from '../lib/desk-of.js';
import { impersonationAllows } from '../lib/desk-cookie.js';
import { hashPassword, isHashedPassword, verifyPassword } from '../lib/password.js';

test('BO designations match aliases and desk', () => {
  assert.equal(matchDesignation('BO_TL'), DESIGNATIONS.BO_TL);
  assert.equal(matchDesignation('bid ops tl'), DESIGNATIONS.BO_TL);
  assert.equal(matchDesignation('BO'), DESIGNATIONS.BO_MEMBER);
  assert.equal(matchDesignation('TL'), DESIGNATIONS.DOC_TEAM_TL);
  assert.equal(matchDesignation('MEMBER'), DESIGNATIONS.DOC_TEAM_MEMBER);
  assert.equal(deskPathForDesignation('BO_TL'), '/bo');
  assert.equal(deskPathForDesignation('BO_MEMBER'), '/bo');
  assert.equal(deskPathForDesignation('GM'), '/gm');
});

test('client approval with a quotation goes to BO review', () => {
  assert.equal(nextStatusFor('client_approve', { quotation_required: true }), 'QUOTATION_REVIEW');
  assert.equal(nextStatusFor('client_approve', { quotation_required: false }), 'MD_CHECKLIST');
});

test('quotation branches and approve-only client decision', () => {
  assert.equal(nextStatusFor('bo_quote_ok', {}), 'GM_QUOTE_APPROVAL');
  assert.equal(nextStatusFor('bo_quote_renovate', {}), 'GM_QUOTE_APPROVAL');
  assert.equal(nextStatusFor('gm_quote_approve', { quotation_branch: 'OK' }), 'MD_CHECKLIST');
  assert.equal(nextStatusFor('gm_quote_approve', { quotation_branch: 'RENOVATED' }), 'CLIENT_QUOTE_APPROVAL');
  assert.equal(nextStatusFor('gm_quote_reject', { quotation_branch: 'RENOVATED' }), 'QUOTATION_REVIEW');
  assert.equal(nextStatusFor('client_quote_approve', {}), 'MD_CHECKLIST');
  assert.equal(nextStatusFor('docs_complete', {}), 'MD_SUBMIT');
  assert.equal(nextStatusFor('submit_tender', {}), 'AWAITING_RECEIPT');
});

test('client quote decision blocks impersonation before anything else', () => {
  const blocked = clientQuoteDecisionGuard({
    session: { isImpersonated: true, email: 'client@example.com' },
    job: { status: 'LIVE', client_email: 'other@example.com' },
    decision: 'reject',
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, 403);
  assert.throws(
    () => assertClientNotImpersonated({ isImpersonated: true, email: 'client@example.com' }),
    (err) => err.status === 403,
  );
});

test('client quote decision is approve-only for the owning client', () => {
  const job = { status: 'CLIENT_QUOTE_APPROVAL', client_email: 'client@example.com' };
  const session = { email: 'client@example.com', isImpersonated: false };
  assert.equal(clientQuoteDecisionGuard({ session, job, decision: 'approve' }).nextStatus, 'MD_CHECKLIST');
  assert.equal(clientQuoteDecisionGuard({ session, job, decision: 'reject' }).status, 400);
  assert.equal(clientQuoteDecisionGuard({
    session: { email: 'other@example.com' },
    job,
  }).status, 403);
});

test('BO write rights stay off MD and follow assignment', () => {
  const job = {
    bo_team_id: 'BO1',
    bo_sow_assignee: { emp_id: 'M1' },
    bo_submitter: { emp_id: 'M2' },
  };
  const tl = { role: 'EMPLOYEE', designation: 'BO_TL', empId: 'BO1' };
  const sowMember = { role: 'EMPLOYEE', designation: 'BO_MEMBER', empId: 'M1', teamId: 'BO1' };
  const other = { role: 'EMPLOYEE', designation: 'BO_MEMBER', empId: 'M9', teamId: 'BO1' };
  const md = { role: 'MD', designation: null, empId: 'MD1' };
  assert.equal(canActOnBoJob(md, job, 'checklist'), false);
  assert.equal(canActOnBoJob(tl, job, 'sow'), true);
  assert.equal(canActOnBoJob(sowMember, job, 'sow'), true);
  assert.equal(canActOnBoJob(other, job, 'sow'), false);
  assert.equal(canActOnBoJob(other, job, 'checklist'), true);
  assert.equal(canActOnBoJob(sowMember, job, 'submit'), false);
  assert.equal(canActOnBoJob(tl, job, 'submit'), true);
  assert.equal(canActOnBoJob({ role: 'EMPLOYEE', designation: 'GM', empId: 'G1' }, job, 'quote'), false);
});

test('only MD can delete, and the reason is optional', () => {
  assert.equal(canDelete({ role: 'MD' }), true);
  assert.equal(canDelete({ role: 'EMPLOYEE', designation: 'GM' }), false);
  assert.equal(canDelete({ role: 'EMPLOYEE', designation: 'BO_TL' }), false);
  assert.equal(canDelete({ role: 'EMPLOYEE', designation: 'DOC_TEAM_TL' }), false);
  const blank = buildDeleteAudit({ role: 'MD', email: 'md@example.com' }, '   ');
  assert.equal(blank.delete_reason, null);
  assert.equal(blank.deleted_by, 'md@example.com');
  assert.ok(blank.deleted_at);
  assert.equal(buildDeleteAudit({ role: 'MD', empId: 'MD1' }, ' duplicate ').delete_reason, 'duplicate');
});

test('query overdue and tracking mirror stay forward-only', () => {
  const old = new Date(Date.now() - 49 * 60 * 60 * 1000).toISOString();
  assert.equal(isQueryOverdue({ status: 'OPEN', created_at: old }), true);
  assert.equal(isQueryOverdue({ status: 'RESOLVED', created_at: old }), false);
  assert.equal(mirrorTrackingStage('Submitted', 'TECHNICAL_EVALUATION'), 'Technical evaluation');
  assert.equal(mirrorTrackingStage('Financial evaluation', 'TECHNICAL_EVALUATION'), null);
  assert.equal(validateCompetitors([{ rank: 'L4', name: 'x' }]).ok, false);
  assert.equal(validateCompetitors([{ rank: 'L1', name: 'A', price: '10' }]).ok, true);
});

test('BO logins resolve to the bo desk, including role-only and alias records', () => {
  assert.equal(deskOf({ role: 'EMPLOYEE', designation: 'BO_TL', emp_id: 'E1' }), 'bo');
  assert.equal(deskOf({ role: 'EMPLOYEE', designation: 'BO_MEMBER', emp_id: 'E2' }), 'bo');
  assert.equal(deskOf({ role: 'BO_TL', designation: null, emp_id: 'E3' }), 'bo');
  assert.equal(deskOf({ role: 'EMPLOYEE', designation: 'bid ops', emp_id: 'E4' }), 'bo');
  assert.equal(deskOf({ role: 'EMPLOYEE', designation: 'DOC_TEAM_MEMBER', emp_id: 'E5' }), 'employee');
  assert.equal(deskOf({ role: 'EMPLOYEE', designation: 'DOC_TEAM_TL', emp_id: 'E6' }), 'tl');
  assert.equal(deskOf({ role: 'MD' }), 'md');
  assert.equal(deskOf({ email: 'client@example.com' }), 'client');
});

test('a leftover MD cookie does not hide a BO login from /bo', () => {
  const tokenDesk = deskOf({ role: 'EMPLOYEE', designation: 'BO_TL', emp_id: 'E1' });
  assert.equal(canEnterDesk('bo', { tokenDesk, mdCookie: true, authed: true }), true);
  assert.equal(canEnterDesk('bo', { tokenDesk, mdCookie: false, authed: true }), true);
});

test('MD and GM can open /bo; Doc staff and clients cannot', () => {
  assert.equal(canEnterDesk('bo', { tokenDesk: 'md' }), true);
  assert.equal(canEnterDesk('bo', { tokenDesk: '', mdCookie: true }), true);
  assert.equal(canEnterDesk('bo', { tokenDesk: 'gm', authed: true }), false);
  assert.equal(canEnterDesk('bo', { tokenDesk: 'gm', authed: true, impersonationOk: true }), true);
  assert.equal(canEnterDesk('bo', { tokenDesk: 'employee', authed: true }), false);
  assert.equal(canEnterDesk('bo', { tokenDesk: 'tl', authed: true }), false);
  assert.equal(canEnterDesk('bo', { tokenDesk: 'client', authed: true }), false);
});

test('GM impersonation cookie opens /bo only for the GM who minted it', () => {
  const gm = { role: 'EMPLOYEE', designation: 'GM', emp_id: 'G1' };
  const cookie = { desk: 'bo', by: 'G1' };
  assert.equal(impersonationAllows(gm, cookie, 'bo', deskOf(gm)), true);
  assert.equal(impersonationAllows(gm, { desk: 'bo', by: 'G2' }, 'bo', 'gm'), false);
  assert.equal(impersonationAllows(gm, { desk: 'tl', by: 'G1' }, 'bo', 'gm'), false);
  const doc = { role: 'EMPLOYEE', designation: 'DOC_TEAM_MEMBER', emp_id: 'E5' };
  assert.equal(impersonationAllows(doc, { desk: 'bo', by: 'E5' }, 'bo', 'employee'), false);
});

test('BO submitted bids split into three buckets without dropping any', () => {
  const jobs = [
    { _id: 'a' },
    { _id: 'b', tracking_status: 'Technical evaluation' },
    { _id: 'c', bo_tracking_log: [{ gem_status: 'TECHNICAL_EVALUATION' }, { gem_status: 'FINANCIAL_EVALUATION' }] },
    { _id: 'd', bo_tracking_log: [{ gem_status: 'RESULT' }] },
    { _id: 'e', tracking_status: 'Financial evaluation', bo_tracking_log: [{ gem_status: 'TECHNICAL_EVALUATION' }] },
    { _id: 'f', tracking_status: 'Submitted', bo_tracking_log: [{ remarks: 'no status' }] },
  ];
  assert.equal(boSubmittedBucket(jobs[0]), 'submitted');
  assert.equal(boSubmittedBucket(jobs[1]), 'technical');
  assert.equal(boSubmittedBucket(jobs[2]), 'financial');
  assert.equal(boSubmittedBucket(jobs[3]), 'financial');
  assert.equal(boSubmittedBucket(jobs[4]), 'technical');
  assert.equal(boSubmittedBucket(jobs[5]), 'submitted');
  const groups = groupBoSubmitted(jobs);
  assert.deepEqual(groups.submitted.map((j) => j._id), ['a', 'f']);
  assert.deepEqual(groups.technical.map((j) => j._id), ['b', 'e']);
  assert.deepEqual(groups.financial.map((j) => j._id), ['c', 'd']);
  assert.equal(groups.submitted.length + groups.technical.length + groups.financial.length, jobs.length);
});

test('a raised query records who raised it and leaves the resolver empty', () => {
  const query = buildQuery({
    type: 'MISSING_DOC',
    title: 'GST certificate',
    description: 'Please upload it',
    raisedBy: { empId: 'M1', name: 'Mina', email: 'mina@example.com' },
  });
  assert.equal(query.resolver, null);
  assert.equal(query.status, 'OPEN');
  assert.equal(query.raised_by.emp_id, 'M1');
  assert.equal(query.raised_by.name, 'Mina');
  const kept = buildQuery({
    type: 'OTHER',
    title: 'Old',
    description: '',
    raisedBy: { emp_id: 'M2' },
    resolver: { emp_id: 'M9', name: 'Old resolver' },
  });
  assert.equal(kept.resolver.emp_id, 'M9');
});

test('daily GeM tracking does not need competitors, and old lists still validate', () => {
  const daily = buildBoTrackingEntry({
    actor: { empId: 'B1', name: 'Bo' },
    gemStatus: 'SUBMITTED',
    remarks: 'Filed on GeM',
  });
  assert.equal(daily.ok, true);
  assert.equal(daily.entry.gem_status, 'SUBMITTED');
  assert.deepEqual(daily.entry.competitors, []);
  assert.equal(daily.entry.our_rank, null);
  assert.equal(daily.entry.remarks, 'Filed on GeM');
  const legacy = buildBoTrackingEntry({
    actor: { empId: 'B1' },
    gemStatus: 'RESULT',
    competitors: [{ rank: 'L1', name: 'Rival', price: '100' }],
    ourRank: 'L2',
  });
  assert.equal(legacy.ok, true);
  assert.equal(legacy.entry.competitors[0].name, 'Rival');
  assert.equal(buildBoTrackingEntry({ gemStatus: 'NOPE' }).ok, false);
});

test('query alerts reach the whole BO team, GM, and MD, and only BO can resolve', () => {
  const recipients = queryAlertRecipients([
    { emp_id: 'B1', designation: 'BO_TL' },
    { emp_id: 'B2', designation: 'BO', role: 'EMPLOYEE' },
    { emp_id: 'G1', role: 'GM' },
    { emp_id: 'T1', designation: 'DOC_TEAM_TL' },
    { emp_id: 'X1', designation: 'BO_MEMBER', active: false },
    { emp_id: 'D1', designation: 'GM', deleted: true },
  ]);
  assert.deepEqual(recipients, ['B1', 'B2', 'G1', 'MD']);
  assert.equal(canResolveBoQuery({ designation: 'BO_MEMBER', role: 'EMPLOYEE' }), true);
  assert.equal(canResolveBoQuery({ designation: 'BO_TL' }), true);
  assert.equal(canResolveBoQuery({ role: 'GM', designation: 'GM' }), false);
  assert.equal(canResolveBoQuery({ role: 'MD' }), false);
  assert.equal(canResolveBoQuery({ designation: 'DOC_TEAM_MEMBER' }), false);
});

test('MD, GM, and both BO roles can list Doc TLs; Doc staff cannot', () => {
  assert.equal(canListDocTls({ role: 'MD' }), true);
  assert.equal(canListDocTls({ role: 'EMPLOYEE', designation: 'GM' }), true);
  assert.equal(canListDocTls({ role: 'EMPLOYEE', designation: 'BO_TL' }), true);
  assert.equal(canListDocTls({ role: 'EMPLOYEE', designation: 'BO_MEMBER' }), true);
  assert.equal(canListDocTls({ role: 'BO_TL' }), true);
  assert.equal(canListDocTls({ role: 'EMPLOYEE', designation: 'DOC_TEAM_TL' }), false);
  assert.equal(canListDocTls({ role: 'EMPLOYEE', designation: 'DOC_TEAM_MEMBER' }), false);
  assert.equal(canListDocTls(null), false);
});

test('BO quotation buckets split by waiting stage without dropping a job', () => {
  const jobs = [
    { _id: '1', status: 'QUOTATION_REVIEW' },
    { _id: '2', status: 'AWAITING_CLIENT' },
    { _id: '3', status: 'CLIENT_QUOTE_APPROVAL' },
    { _id: '4', status: 'GM_QUOTE_APPROVAL' },
    { _id: '5', status: 'AWAITING_CLIENT' },
  ];
  const groups = groupBoQuotations(jobs);
  assert.deepEqual(groups.review.map((j) => j._id), ['1']);
  assert.deepEqual(groups.awaitingClient.map((j) => j._id), ['2', '5']);
  assert.deepEqual(groups.revisedQuote.map((j) => j._id), ['3']);
  assert.deepEqual(groups.gm.map((j) => j._id), ['4']);
  const total = groups.review.length + groups.awaitingClient.length + groups.revisedQuote.length + groups.gm.length;
  assert.equal(total, jobs.length);
});

test('Doc TL Do it myself moves TL_ASSIGN to MAKER_PREP, never straight to MD_SUBMIT', () => {
  assert.equal(nextStatusFor('self_assign', { status: 'TL_ASSIGN' }), 'MAKER_PREP');
  assert.equal(actionStatusOk('self_assign', { status: 'TL_ASSIGN' }), true);
  assert.equal(actionStatusOk('docs_complete', { status: 'TL_ASSIGN' }), false);
  assert.ok(docsCompleteError({ status: 'TL_ASSIGN', prep_files: [{}, {}] }, 'TL1'));
});

test('docs_complete needs the prepared bid documents before MD_SUBMIT', () => {
  const pdf = (slot) => ({ slot, name: `${slot}.pdf` });
  const self = { status: 'MAKER_PREP', self_assigned: true, assigned_emp_id: 'TL1' };
  assert.equal(MIN_PREP_FILES, 2);
  assert.match(docsCompleteError({ ...self, prep_files: [] }, 'TL1'), /Upload bid documents/);
  assert.match(docsCompleteError({ ...self, prep_files: [pdf('a')] }, 'TL1'), /Upload bid documents/);
  assert.match(docsCompleteError({ ...self, prep_files: [pdf('a'), pdf('b')], bounced_slots: ['a'] }, 'TL1'), /bounced/);
  assert.ok(docsCompleteError({ ...self, prep_files: [pdf('a'), pdf('b')] }, 'TL2'));
  assert.equal(docsCompleteError({ ...self, prep_files: [pdf('a'), pdf('b')] }, 'TL1'), null);
  assert.match(docsCompleteError({ status: 'TL_QC', prep_files: [] }, 'TL1'), /Upload bid documents/);
  assert.equal(docsCompleteError({ status: 'TL_QC', prep_files: [pdf('a'), pdf('b')] }, 'TL1'), null);
});

test('BO TL Do it myself on submission stays at MD_SUBMIT and still needs submit + receipt', () => {
  const claim = selfClaimPatch({ empId: 'BOTL1', name: 'Lead' }, 'bo_submitter');
  assert.equal('status' in claim, false);
  assert.equal(claim.bo_submitter.emp_id, 'BOTL1');
  assert.equal(claim.bo_submitter.self, true);
  const sowClaim = selfClaimPatch({ empId: 'BOTL1' }, 'bo_sow_assignee');
  assert.equal('status' in sowClaim, false);

  const ready = { status: 'MD_SUBMIT', bo_team_id: 'BOTL1' };
  assert.match(submitTenderError(ready), /Do it myself/);
  const claimed = { ...ready, ...claim };
  assert.equal(submitTenderError(claimed), null);
  assert.equal(nextStatusFor('submit_tender', claimed), 'AWAITING_RECEIPT');
  assert.equal(actionStatusOk('confirm_receipt', claimed), false);
  assert.equal(actionStatusOk('confirm_receipt', { ...claimed, status: 'AWAITING_RECEIPT' }), true);
  assert.equal(nextStatusFor('confirm_receipt', {}), 'SUBMITTED');
  assert.ok(submitTenderError({ ...claimed, status: 'AWAITING_RECEIPT' }));
});

test('staff passwords are hashed and legacy plain text still verifies', () => {
  const stored = hashPassword('s3cret!');
  assert.equal(isHashedPassword(stored), true);
  assert.notEqual(stored, 's3cret!');
  assert.equal(verifyPassword(stored, 's3cret!'), true);
  assert.equal(verifyPassword(stored, 'wrong'), false);
  assert.equal(verifyPassword('legacy-plain', 'legacy-plain'), true);
  assert.equal(verifyPassword('legacy-plain', 'legacy'), false);
  assert.equal(verifyPassword('', ''), false);
  assert.equal(isHashedPassword('legacy-plain'), false);
});
