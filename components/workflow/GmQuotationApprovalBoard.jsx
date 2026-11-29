'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { toast } from 'sonner';
import CompactTenderCard from '@/components/workflow/CompactTenderCard';
import { workflowFetch, openWorkflowFile } from '@/components/workflow/api';

export default function GmQuotationApprovalBoard({ jobs = [], onPatchJob }) {
  const [busyId, setBusyId] = useState('');
  const [remarks, setRemarks] = useState({});

  const decide = async (job, action) => {
    const note = String(remarks[job._id] || '').trim();
    if (action === 'gm_quote_reject' && !note) return toast.error('Remarks are required to reject.');
    setBusyId(job._id);
    try {
      const data = await workflowFetch(`/api/workflow/jobs/${job._id}/advance`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, note }),
      });
      if (data?.job) onPatchJob?.(data.job);
      toast.success(action === 'gm_quote_approve' ? 'Quotation approved.' : 'Sent back to BO.');
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusyId('');
    }
  };

  const open = (job, slot) => openWorkflowFile(job._id, slot).catch((err) => toast.error(err.message));
  const rows = jobs.filter((job) => job.status === 'GM_QUOTE_APPROVAL');

  return (
    <div className="space-y-3">
      <h3 className="font-bold text-[#0A2647]">Quotation approval</h3>
      {rows.length === 0 && <p className="text-sm text-slate-400">No quotations waiting for GM.</p>}
      <div className="grid sm:grid-cols-2 xl:grid-cols-3 gap-3">
        {rows.map((job) => {
          const renovated = job.quotation_branch === 'RENOVATED';
          return (
            <div key={job._id} className="space-y-2">
              <CompactTenderCard
                job={{ ...job, display_status: renovated ? 'Renovated' : 'OK' }}
                showClientName
                actions={[
                  job.quotation && { label: 'Original quotation', icon: 'eye', onClick: () => open(job, 'quotation') },
                  renovated && job.quotation_renovated && { label: 'Renovated quotation', icon: 'eye', onClick: () => open(job, 'quotation_renovated') },
                  renovated && job.quotation_reference && { label: 'Reference PDF', icon: 'file', onClick: () => open(job, 'quotation_reference') },
                ].filter(Boolean)}
              />
              <Textarea
                rows={2}
                placeholder="Remarks (required to reject)"
                value={remarks[job._id] || ''}
                onChange={(e) => setRemarks((prev) => ({ ...prev, [job._id]: e.target.value }))}
              />
              <div className="flex gap-2">
                <Button size="sm" className="flex-1" disabled={busyId === job._id} onClick={() => decide(job, 'gm_quote_approve')}>Approve</Button>
                <Button size="sm" variant="outline" className="flex-1" disabled={busyId === job._id} onClick={() => decide(job, 'gm_quote_reject')}>Reject</Button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
