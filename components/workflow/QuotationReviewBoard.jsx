'use client';

import { useEffect, useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { toast } from 'sonner';
import CompactTenderCard from '@/components/workflow/CompactTenderCard';
import { workflowFetch, openWorkflowFile } from '@/components/workflow/api';
import { groupBoQuotations, jobMatchesBoardSearch, sortJobsByNearestClosingDate } from '@/lib/bo-team';
import { closingCountdown } from '@/lib/suggestion-policy';

const WAITING = [
  ['awaitingClient', 'Awaiting Client - SOW / Quotation', 'Waiting on client: SOW / quotation'],
  ['revisedQuote', 'Awaiting Client - Revised Quote', 'Waiting on client: revised quote'],
  ['gm', 'Awaiting GM Approval', 'Waiting on GM approval'],
];

function waitingSince(job, key) {
  const slot = key === 'awaitingClient'
    ? job.sow
    : key === 'revisedQuote'
      ? (job.quotation_renovated || job.quotation)
      : (job.quotation_renovated || job.quotation);
  const raw = slot?.uploaded_at || slot?.at || job.updated_at || job.created_at;
  const at = raw ? new Date(raw) : null;
  if (!at || Number.isNaN(at.getTime())) return '';
  const hours = Math.max(0, Math.floor((Date.now() - at.getTime()) / 3600000));
  const span = hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d ${hours % 24}h`;
  return `Waiting ${span} · since ${at.toLocaleString()}`;
}

function openSlot(job, slot) {
  openWorkflowFile(job._id, slot).catch((err) => toast.error(err.message));
}

function ClosingBadge({ job }) {
  const countdown = closingCountdown(job.last_date || job.tender_date);
  const tone = countdown.urgent ? 'text-red-600' : countdown.closed ? 'text-slate-400' : 'text-slate-600';
  return <p className={`px-1 text-[11px] font-semibold ${tone}`}>{countdown.label}</p>;
}

function WaitingCard({ job, bucket, badge }) {
  const since = waitingSince(job, bucket);
  return (
    <div className="space-y-1">
      <CompactTenderCard
        job={{ ...job, display_status: badge }}
        showClientName
        actions={[
          job.sow && { label: 'View SOW', icon: 'eye', onClick: () => openSlot(job, 'sow') },
          job.quotation && { label: 'View Quotation', icon: 'eye', onClick: () => openSlot(job, 'quotation') },
          job.quotation_renovated && { label: 'View Revised Quotation', icon: 'eye', onClick: () => openSlot(job, 'quotation_renovated') },
        ].filter(Boolean)}
      />
      <ClosingBadge job={job} />
      {since && <p className="px-1 text-[11px] text-slate-500">{since}</p>}
    </div>
  );
}

export default function QuotationReviewBoard({ jobs = [], onPatchJob, focus = 'review' }) {
  const [busyId, setBusyId] = useState('');
  const [query, setQuery] = useState('');
  const [tab, setTab] = useState(focus);
  useEffect(() => { if (focus) setTab(focus); }, [focus]);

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

  const visible = useMemo(() => (jobs || []).filter((job) => jobMatchesBoardSearch(job, query)), [jobs, query]);
  const grouped = groupBoQuotations(visible);
  const groups = {
    review: sortJobsByNearestClosingDate(grouped.review),
    awaitingClient: sortJobsByNearestClosingDate(grouped.awaitingClient),
    revisedQuote: sortJobsByNearestClosingDate(grouped.revisedQuote),
    gm: sortJobsByNearestClosingDate(grouped.gm),
  };
  const rows = groups.review;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-bold text-[#0A2647]">Quotations</h3>
        <Input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search by tender number or client..."
          className="h-8 max-w-xs text-xs"
        />
      </div>
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList className="flex flex-wrap h-auto">
          <TabsTrigger value="review" className="text-xs">BO Review ({rows.length})</TabsTrigger>
          {WAITING.map(([key, label]) => (
            <TabsTrigger key={key} value={key} className="text-xs">{label} ({groups[key].length})</TabsTrigger>
          ))}
        </TabsList>
        {WAITING.map(([key, label, badge]) => (
          <TabsContent key={key} value={key}>
            {groups[key].length === 0
              ? <p className="text-sm text-slate-400">Nothing in {label}.</p>
              : (
                <div className="grid sm:grid-cols-2 xl:grid-cols-3 gap-3">
                  {groups[key].map((job) => <WaitingCard key={job._id} job={job} bucket={key} badge={badge} />)}
                </div>
              )}
          </TabsContent>
        ))}
        <TabsContent value="review">
          {rows.length === 0 && <p className="text-sm text-slate-400">No quotations waiting for BO review.</p>}
          <div className="grid sm:grid-cols-2 xl:grid-cols-3 gap-3">
            {rows.map((job) => (
              <div key={job._id} className="space-y-2">
                <CompactTenderCard
                  job={{ ...job, display_status: `Cycle ${job.quotation_cycle || 1}` }}
                  showClientName
                  actions={[
                    job.quotation && { label: 'Client quotation', icon: 'eye', onClick: () => openSlot(job, 'quotation') },
                    job.gm_quote_decision?.remarks && { label: `GM: ${job.gm_quote_decision.remarks}`, disabled: true },
                  ].filter(Boolean)}
                />
                <ClosingBadge job={job} />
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
        </TabsContent>
      </Tabs>
    </div>
  );
}
