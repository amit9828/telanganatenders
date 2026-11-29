import { NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { resolveActorRole } from '@/lib/staff-auth';
import { canViewClientSuggestions } from '@/lib/bo-team';
import { buildSuggestionReport, mergeSuggestionSources } from '@/lib/suggestion-report';
import { buildSuggestionPdf, suggestionPdfFilename } from '@/lib/suggestion-report-pdf';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const JOB_HISTORY_PROJECTION = { _id: 1, bid_no: 1, title: 1, last_date: 1, history: 1 };

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function GET(request) {
  const actor = await resolveActorRole(request);
  if (!actor?.role) {
    return NextResponse.json({ error: 'Please sign in with a staff account.' }, { status: 401 });
  }
  if (!canViewClientSuggestions(actor)) {
    return NextResponse.json({ error: 'Not allowed to view suggestion history.' }, { status: 403 });
  }

  const params = new URL(request.url).searchParams;
  try {
    const db = await getDb();

    if (params.get('summary') === '1') {
      const [logs, dispatches] = await Promise.all([
        db.collection('client_suggestion_logs').find({}, {
          projection: { client_email: 1, job_id: 1, suggested_at: 1, decision: 1 },
        }).toArray(),
        db.collection('dispatches').find({
          target_type: 'client_alert',
          message: { $regex: '^\\[JOB:' },
        }, { projection: { target_id: 1, workflow_job_id: 1, message: 1, created_at: 1 } }).toArray(),
      ]);
      const events = mergeSuggestionSources({ logs, dispatches }, '');
      const counts = {};
      for (const row of events) {
        if (!row.client_email) continue;
        counts[row.client_email] = (counts[row.client_email] || 0) + 1;
      }
      return NextResponse.json({ counts });
    }

    const email = String(params.get('client') || '').trim().toLowerCase();
    if (!email) return NextResponse.json({ error: 'client is required.' }, { status: 400 });

    const user = await db.collection('users').findOne(
      { email: { $regex: `^${escapeRegex(email)}$`, $options: 'i' } },
      { projection: { email: 1, client_id: 1, client_name: 1, company_name: 1, name: 1 } },
    );
    const client = {
      email,
      client_id: user?.client_id || null,
      name: user?.company_name || user?.client_name || user?.name || email,
    };

    const historyMatch = { 'history.action': 'suggest_sow', 'history.note': email };
    const [logs, dispatches, liveJobs, archivedJobs] = await Promise.all([
      db.collection('client_suggestion_logs').find({ client_email: email }).toArray(),
      db.collection('dispatches').find({ target_type: 'client_alert', target_id: email }).toArray(),
      db.collection('workflow_jobs').find(historyMatch).project(JOB_HISTORY_PROJECTION).toArray(),
      db.collection('workflow_archive').find(historyMatch).project(JOB_HISTORY_PROJECTION).toArray(),
    ]);

    const merged = mergeSuggestionSources({ logs, dispatches, jobs: [...liveJobs, ...archivedJobs] }, email)
      .map((row) => ({ ...row, client_name: row.client_name || client.name }));
    const now = new Date();
    const report = buildSuggestionReport(merged, now);

    if (params.get('format') === 'pdf') {
      const bytes = await buildSuggestionPdf({ client, summary: report.summary, rows: report.rows, generatedAt: now });
      return new NextResponse(Buffer.from(bytes), {
        status: 200,
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `attachment; filename="${suggestionPdfFilename(client.name, now)}"`,
          'Cache-Control': 'no-store',
        },
      });
    }

    return NextResponse.json({ client, summary: report.summary, rows: report.rows });
  } catch (err) {
    console.error('[reports/client-suggestions]', err?.message || err);
    return NextResponse.json({ error: 'Could not load suggestion history.' }, { status: 500 });
  }
}
