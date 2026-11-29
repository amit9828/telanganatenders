import { NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { resolveActorRole } from '@/lib/staff-auth';
import { canViewBoPipeline, summarizeBoPipeline } from '@/lib/bo-team';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const PROJECTION = {
  bid_no: 1,
  title: 1,
  status: 1,
  client_name: 1,
  company_name: 1,
  client_email: 1,
  parked_client_email: 1,
  parked_client_name: 1,
  last_date: 1,
  tender_date: 1,
  updated_at: 1,
  assigned_emp_name: 1,
  routed_tl_emp_id: 1,
  'bo_submitter.name': 1,
  'bo_sow_assignee.name': 1,
  tracking_status: 1,
  display_status: 1,
  bo_tracking_log: 1,
  deleted: 1,
  archived_at: 1,
  archive_reason: 1,
};

export async function GET(request) {
  const actor = await resolveActorRole(request);
  if (!actor?.role) {
    return NextResponse.json({ error: 'Please sign in with a staff account.' }, { status: 401 });
  }
  if (!canViewBoPipeline(actor)) {
    return NextResponse.json({ error: 'Not allowed to view the BO pipeline.' }, { status: 403 });
  }
  try {
    const db = await getDb();
    const jobs = await db.collection('workflow_jobs').find({}, { projection: PROJECTION }).toArray();
    return NextResponse.json(summarizeBoPipeline(jobs));
  } catch (err) {
    console.error('[bo-overview]', err?.message || err);
    return NextResponse.json({ error: 'Could not load the pipeline.' }, { status: 500 });
  }
}
