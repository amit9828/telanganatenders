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
} from '../lib/bo-team.js';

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
