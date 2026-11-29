'use client';

import { useCallback, useEffect, useState } from 'react';
import BoQueriesBoard from '@/components/workflow/BoQueriesBoard';
import BoSubmittedBoard from '@/components/workflow/BoSubmittedBoard';
import WinningBidsBoard from '@/components/workflow/WinningBidsBoard';
import { fetchWorkflowQueue } from '@/components/workflow/api';
import { belongsOnWinning, dropJob } from '@/lib/job-board-state';

/** The MD BO Audit layout. Delete stays off unless canDelete is set, and the server still allows only MD. */
export default function BoAuditPanel({ canDelete = false }) {
  const [queries, setQueries] = useState([]);
  const [quotes, setQuotes] = useState([]);
  const [submitted, setSubmitted] = useState([]);
  const [winning, setWinning] = useState([]);

  useEffect(() => {
    fetchWorkflowQueue('bo_queries').then((data) => setQueries(data.jobs || [])).catch(() => {});
    fetchWorkflowQueue('quotation').then((data) => setQuotes(data.jobs || [])).catch(() => {});
    fetchWorkflowQueue('bo_submitted').then((data) => setSubmitted(data.jobs || [])).catch(() => {});
    fetchWorkflowQueue('winning').then((data) => setWinning((data.jobs || []).filter(belongsOnWinning))).catch(() => {});
  }, []);

  const removeAuditJob = useCallback((id) => {
    setSubmitted((prev) => dropJob(prev, id));
    setWinning((prev) => dropJob(prev, id));
  }, []);

  return (
    <div className="space-y-8">
      <BoQueriesBoard jobs={queries} readOnly />
      <div className="space-y-2">
        <h3 className="font-bold text-[#0A2647]">Quotation decisions</h3>
        {quotes.length === 0 && <p className="text-sm text-slate-400">No quotations in review.</p>}
        {quotes.map((job) => (
          <div key={job._id} className="rounded-lg border border-slate-200 p-3 text-sm">
            <p className="font-bold text-[#0A2647]">{job.bid_no || job.title}</p>
            <p className="text-xs text-slate-500">{job.status} · {job.quotation_branch || 'pending'} · cycle {job.quotation_cycle || 1}</p>
            {job.gm_quote_decision?.decision && (
              <p className="text-xs">GM {job.gm_quote_decision.decision}{job.gm_quote_decision.remarks ? `: ${job.gm_quote_decision.remarks}` : ''}</p>
            )}
            {job.client_quote_decision?.decision && <p className="text-xs">Client {job.client_quote_decision.decision}</p>}
          </div>
        ))}
      </div>
      <BoSubmittedBoard jobs={submitted} readOnly canDelete={canDelete} onRemoveJob={canDelete ? removeAuditJob : undefined} />
      <WinningBidsBoard jobs={winning} showClientName />
    </div>
  );
}
