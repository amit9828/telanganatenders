'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { toast } from 'sonner';
import CompactTenderCard from '@/components/workflow/CompactTenderCard';
import { workflowFetch, openWorkflowFile } from '@/components/workflow/api';

export default function QuotationReviewBoard({ jobs = [], onPatchJob }) {
  const [busyId, setBusyId] = useState('');

  const send = async (job, action, form) => {
    setBusyId(job._id);
    try {
      const data = await workflowFetch(`/api/workflow/jobs/${job._id}/advance`, {
        method: 'POST',
        ...(form
          ? { body: form }
          : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }) }),
      });
      if (!form) {
        /* action already in the JSON body */
      }
      if (data?.job) onPatchJob?.(data.job);
      toast.success(action === 'bo_quote_ok' ? 'Sent to GM.' : 'Renovated quotation sent to GM.');
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusyId('');
    }
  };

  const renovate = (job, renovated, reference) => {
    if (!renovated) return toast.error('The renovated quotation PDF is required.');
    const form = new FormData();
    form.append('action', 'bo_quote_renovate');
    form.append('renovated', renovated);
    if (reference) form.append('reference', reference);
    return send(job, 'bo_quote_renovate', form);
  };

  const rows = jobs.filter((job) => job.status === 'QUOTATION_REVIEW');

  return (
    <div className="space-y-3">
      <h3 className="font-bold text-[#0A2647]">Quotation review</h3>
      {rows.length === 0 && <p className="text-sm text-slate-400">No quotations waiting for BO review.</p>}
      <div className="grid sm:grid-cols-2 xl:grid-cols-3 gap-3">
        {rows.map((job) => (
          <div key={job._id} className="space-y-2">
            <CompactTenderCard
              job={{ ...job, display_status: `Cycle ${job.quotation_cycle || 1}` }}
              showClientName
              actions={[
                job.quotation && { label: 'Client quotation', icon: 'eye', onClick: () => openWorkflowFile(job._id, 'quotation').catch((err) => toast.error(err.message)) },
                job.gm_quote_decision?.remarks && { label: `GM: ${job.gm_quote_decision.remarks}`, disabled: true },
              ].filter(Boolean)}
            />
            <Button size="sm" className="w-full" disabled={busyId === job._id} onClick={() => send(job, 'bo_quote_ok')}>
              Quotation OK, send to GM
            </Button>
            <label className="block text-[11px] font-bold text-slate-500">
              Renovated PDF
              <input type="file" accept="application/pdf" className="mt-1 block w-full text-xs" id={`renovated-${job._id}`} />
            </label>
            <label className="block text-[11px] font-bold text-slate-500">
              Reference PDF (optional)
              <input type="file" accept="application/pdf" className="mt-1 block w-full text-xs" id={`reference-${job._id}`} />
            </label>
            <Button
              size="sm"
              variant="outline"
              className="w-full"
              disabled={busyId === job._id}
              onClick={() => {
                const renovated = document.getElementById(`renovated-${job._id}`)?.files?.[0];
                const reference = document.getElementById(`reference-${job._id}`)?.files?.[0];
                renovate(job, renovated, reference);
              }}
            >
              Upload renovated quotation
            </Button>
          </div>
        ))}
      </div>
    </div>
  );
}
