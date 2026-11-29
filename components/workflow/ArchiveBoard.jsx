'use client';

import CompactTenderCard from '@/components/workflow/CompactTenderCard';
import ResultQuotes from '@/components/workflow/ResultQuotes';
import { toast } from 'sonner';
import { workflowFetch } from '@/components/workflow/api';
import { mdDeleteCardAction } from '@/components/workflow/jobDocActions';
import { askDeleteReason, withDeleteReason } from '@/lib/delete-reason';
import { extractBidTimelineDates } from '@/lib/bo-team';

function when(value) {
  if (!value) return 'Not recorded';
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? 'Not recorded' : at.toLocaleString();
}

function Timeline({ job }) {
  const dates = extractBidTimelineDates(job);
  const rows = [
    ['Bid Submitted Date', dates.bid_submitted_at],
    ['Technical Eval Updated Date', dates.technical_eval_at],
    ['Financial Eval Updated Date', dates.financial_eval_at],
    ['Result Date', dates.result_at],
  ];
  const position = job.our_position || job.bo_result?.our_position;
  const remark = job.result_remark || job.bo_result?.result_remark;
  const ourPrice = Number(job.our_price ?? job.bo_result?.our_price);
  return (
    <div className="space-y-1 px-1 text-[11px] text-slate-600">
      {position ? <p className="font-semibold text-[#0A2647]">Our position: {position}</p> : null}
      {ourPrice > 0 ? <p>Our price: ₹{ourPrice.toLocaleString('en-IN')}</p> : null}
      {rows.map(([label, value]) => (
        <p key={label}>{label}: {when(value)}</p>
      ))}
      {remark ? <p>Remark: {remark}</p> : null}
    </div>
  );
}

export default function ArchiveBoard({ jobs = [], canDelete = false, onRefresh, onRemoveJob }) {
  const deleteCard = async (job) => {
    const name = job.bid_no || job.title || 'this card';
    const reason = askDeleteReason(`Delete ${name}? It is removed from every board. This cannot be undone.`);
    if (reason === null) return;
    onRemoveJob?.(job._id);
    try {
      await workflowFetch(withDeleteReason(`/api/workflow/jobs/${job._id}`, reason), { method: 'DELETE' });
      toast.success('Card deleted.');
    } catch (e) {
      onRefresh?.();
      toast.error(e.message);
    }
  };

  return (
    <div className="space-y-3">
      <h3 className="font-bold text-[#0A2647]">Archive</h3>
      <p className="text-xs text-slate-500">Lost and cancelled bids stay here after they leave the live board.</p>
      {jobs.length === 0 && <p className="text-sm text-slate-400">No archived jobs.</p>}
      <div className="grid sm:grid-cols-2 xl:grid-cols-3 gap-3">
        {jobs.map((job) => (
          <div key={job._id} className="space-y-2">
            <CompactTenderCard
              job={{ ...job, display_status: job.archive_reason || 'Lost' }}
              actions={[canDelete && mdDeleteCardAction(job, deleteCard)].filter(Boolean)}
            />
            <Timeline job={job} />
            <ResultQuotes job={job} />
          </div>
        ))}
      </div>
    </div>
  );
}
