'use client';

import { useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { toast } from 'sonner';
import CompactTenderCard from '@/components/workflow/CompactTenderCard';
import { workflowFetch } from '@/components/workflow/api';
import { mdDeleteCardAction } from '@/components/workflow/jobDocActions';
import { askDeleteReason, withDeleteReason } from '@/lib/delete-reason';
import { groupBoSubmitted, groupJobsByClient, jobMatchesBoardSearch, validateFinalResult } from '@/lib/bo-team';

const GEM = [
  ['SUBMITTED', 'Submitted'],
  ['TECHNICAL_EVALUATION', 'Technical evaluation'],
  ['FINANCIAL_EVALUATION', 'Financial evaluation'],
];

const BUCKETS = [
  ['submitted', 'Submitted'],
  ['technical', 'Technical Evaluation'],
  ['financial', 'Financial Evaluation'],
];

function receiptBadge(job) {
  if (!job?.receipt_otp_required && !job?.receipt_verification_status) return null;
  const verified = job.receipt_verification_status === 'VERIFIED';
  return (
    <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-bold uppercase ${verified ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'}`}>
      {verified ? 'Verified' : 'Pending'}
    </span>
  );
}

export default function BoSubmittedBoard({
  jobs = [],
  onPatchJob,
  onRemoveJob,
  readOnly = false,
  canDelete = false,
  showOverallSummary = true,
}) {
  const [drafts, setDrafts] = useState({});
  const [busyId, setBusyId] = useState('');
  const [outcome, setOutcome] = useState(null);
  const [query, setQuery] = useState('');
  const [l1, setL1] = useState('');
  const [l2, setL2] = useState('');
  const [l3, setL3] = useState('');
  const [shot, setShot] = useState(null);
  const [positionType, setPositionType] = useState('L2');
  const [positionText, setPositionText] = useState('');
  const [ourPrice, setOurPrice] = useState('');
  const [remark, setRemark] = useState('');

  const draft = (id) => drafts[id] || { gem_status: 'SUBMITTED' };
  const setDraft = (id, patch) => setDrafts((prev) => ({ ...prev, [id]: { ...draft(id), ...patch } }));

  const saveDaily = async (job) => {
    const row = draft(job._id);
    setBusyId(job._id);
    try {
      const data = await workflowFetch(`/api/workflow/jobs/${job._id}/bo-tracking`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ gem_status: row.gem_status }),
      });
      if (data?.job) onPatchJob?.(data.job);
      toast.success('Daily status saved.');
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusyId('');
    }
  };

  const deleteCard = async (job) => {
    const name = job.bid_no || job.title || 'this card';
    const reason = askDeleteReason(`Delete ${name}? It is removed from every board. This cannot be undone.`);
    if (reason === null) return;
    setBusyId(job._id);
    try {
      await workflowFetch(withDeleteReason(`/api/workflow/jobs/${job._id}`, reason), { method: 'DELETE' });
      onRemoveJob?.(job._id);
      toast.success('Card deleted.');
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusyId('');
    }
  };

  const closeOutcome = () => {
    setOutcome(null);
    setL1('');
    setL2('');
    setL3('');
    setShot(null);
    setPositionType('L2');
    setPositionText('');
    setOurPrice('');
    setRemark('');
  };

  const commitOutcome = async () => {
    if (!outcome?.job) return;
    const { job, result } = outcome;
    const checked = validateFinalResult({
      result,
      l1,
      l2,
      l3,
      fileName: shot?.name,
      positionType: result === 'WON' ? 'L1' : positionType,
      positionText,
      ourPrice,
      remark,
    });
    if (!checked.ok) {
      toast.error(checked.error);
      return;
    }
    const form = new FormData();
    form.append('result', result);
    form.append('l1_quotation', String(checked.l1_quotation));
    if (checked.l2_quotation) form.append('l2_quotation', String(checked.l2_quotation));
    if (checked.l3_quotation) form.append('l3_quotation', String(checked.l3_quotation));
    form.append('our_position_type', checked.our_position_type);
    form.append('our_position', checked.our_position);
    if (checked.our_price) form.append('our_price', String(checked.our_price));
    if (checked.result_remark) form.append('result_remark', checked.result_remark);
    form.append('result_screenshot', shot);
    setBusyId(job._id);
    try {
      const data = await workflowFetch(`/api/workflow/jobs/${job._id}/bo-tracking`, {
        method: 'POST',
        body: form,
      });
      if (data?.archived) onRemoveJob?.(job._id);
      else if (data?.job) onPatchJob?.(data.job);
      toast.success(`${result} recorded.`);
      closeOutcome();
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusyId('');
    }
  };

  const summary = useMemo(() => groupBoSubmitted(jobs), [jobs]);
  const clients = useMemo(() => {
    const matched = (jobs || []).filter((job) => jobMatchesBoardSearch(job, query));
    return groupJobsByClient(matched);
  }, [jobs, query]);

  const renderJob = (job) => {
    const row = draft(job._id);
    const log = [...(job.bo_tracking_log || [])].reverse();
    const badge = receiptBadge(job);
    const driveLink = job.drive_bid_folder_link || '';
    const actions = [
      driveLink && { label: 'Open Drive folder', icon: 'file', onClick: () => window.open(driveLink, '_blank', 'noopener,noreferrer') },
      canDelete && mdDeleteCardAction(job, deleteCard),
    ].filter(Boolean);
    return (
      <div key={job._id} className="space-y-2 rounded-xl border border-slate-200 p-3">
        <CompactTenderCard job={job} showClientName actions={actions} />
        {badge}
        <ul className="text-[11px] text-slate-600 space-y-1 max-h-28 overflow-y-auto">
          {log.map((entry) => {
            const who = entry.actor?.name || entry.actor?.email || entry.actor?.emp_id || '';
            return (
              <li key={entry.id}>
                {new Date(entry.at).toLocaleString()} · {entry.gem_status || 'Update'}
                {who ? ` · ${who}` : ''}
                {entry.remarks ? ` · ${entry.remarks}` : ''}
              </li>
            );
          })}
        </ul>
        {!readOnly && (
          <>
            <select className="h-8 w-full rounded-md border px-2 text-xs" value={row.gem_status} onChange={(e) => setDraft(job._id, { gem_status: e.target.value })}>
              {GEM.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
            <Button size="sm" disabled={busyId === job._id} onClick={() => saveDaily(job)}>Save daily status</Button>
            <div className="flex gap-2">
              {['WON', 'LOST'].map((result) => (
                <Button key={result} size="sm" variant="outline" disabled={busyId === job._id} onClick={() => setOutcome({ job, result })}>{result}</Button>
              ))}
            </div>
          </>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-bold text-[#0A2647]">BO Track</h3>
        <Input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search by tender number, title, or client..."
          className="h-8 max-w-xs text-xs"
        />
      </div>
      {showOverallSummary && (
        <div className="grid gap-2 sm:grid-cols-4">
          <p className="rounded-lg bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-600">Total ({jobs.length})</p>
          <p className="rounded-lg bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-600">Submitted ({summary.submitted.length})</p>
          <p className="rounded-lg bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-600">Technical Evaluation ({summary.technical.length})</p>
          <p className="rounded-lg bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-600">Financial Evaluation ({summary.financial.length})</p>
        </div>
      )}
      {clients.length === 0 && (
        <p className="text-sm text-slate-400">{query.trim() ? 'No tender matches that search.' : 'No submitted bids.'}</p>
      )}
      {clients.map((group) => {
        const buckets = groupBoSubmitted(group.jobs);
        return (
          <section key={group.key} className="space-y-3 rounded-xl border border-slate-200 p-3">
            <h4 className="flex items-center gap-2 text-sm font-bold text-[#0A2647]">
              {group.name}
              <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-bold text-slate-600">{group.jobs.length}</span>
            </h4>
            {BUCKETS.map(([value, label]) => (
              buckets[value].length === 0 ? null : (
                <div key={value} className="space-y-2">
                  <h5 className="text-xs font-black uppercase tracking-wide text-slate-500">{label} ({buckets[value].length})</h5>
                  <div className="grid lg:grid-cols-2 gap-3">{buckets[value].map(renderJob)}</div>
                </div>
              )
            ))}
          </section>
        );
      })}

      <AlertDialog open={Boolean(outcome)} onOpenChange={(open) => { if (!open) closeOutcome(); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Record {outcome?.result || 'result'}</AlertDialogTitle>
            <AlertDialogDescription>
              {outcome?.result === 'WON'
                ? `Our position is L1 for ${outcome?.job?.bid_no || 'this bid'}. L1 and a screenshot are required.`
                : `Record where we finished for ${outcome?.job?.bid_no || 'this bid'}.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-2">
            {outcome?.result === 'LOST' && (
              <select className="h-9 w-full rounded-md border px-2 text-sm" value={positionType} onChange={(e) => setPositionType(e.target.value)}>
                <option value="L2">L2</option>
                <option value="L3">L3</option>
                <option value="OTHER">Other / Not in L1–L3</option>
              </select>
            )}
            {outcome?.result === 'LOST' && positionType === 'OTHER' && (
              <>
                <Input placeholder="Our position / rank (L4, L5, Technically Disqualified)" value={positionText} onChange={(e) => setPositionText(e.target.value)} />
                <Input type="number" min="0" inputMode="decimal" placeholder="Our quoted price (optional)" value={ourPrice} onChange={(e) => setOurPrice(e.target.value)} />
              </>
            )}
            <Input type="number" min="1" inputMode="decimal" placeholder={outcome?.result === 'WON' ? 'L1 quotation (our price)' : 'L1 quotation'} value={l1} onChange={(e) => setL1(e.target.value)} />
            <Input type="number" min="0" inputMode="decimal" placeholder={positionType === 'L2' && outcome?.result === 'LOST' ? 'L2 quotation (our position)' : 'L2 quotation (optional)'} value={l2} onChange={(e) => setL2(e.target.value)} />
            <Input type="number" min="0" inputMode="decimal" placeholder={positionType === 'L3' && outcome?.result === 'LOST' ? 'L3 quotation (our position)' : 'L3 quotation (optional)'} value={l3} onChange={(e) => setL3(e.target.value)} />
            <textarea rows={2} className="w-full rounded-md border px-2 py-1 text-sm" placeholder={positionType === 'OTHER' && outcome?.result === 'LOST' ? 'Result remark (required)' : 'Remark (optional)'} value={remark} onChange={(e) => setRemark(e.target.value)} />
            <input
              type="file"
              accept=".png,.jpg,.jpeg,.webp,.pdf,image/png,image/jpeg,image/webp,application/pdf"
              className="block w-full text-xs"
              onChange={(e) => setShot(e.target.files?.[0] || null)}
            />
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <Button onClick={commitOutcome} disabled={busyId === outcome?.job?._id}>Confirm</Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
