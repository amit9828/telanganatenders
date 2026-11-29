'use client';

import { useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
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
import { openWorkflowFile, workflowFetch } from '@/components/workflow/api';
import { mdDeleteCardAction } from '@/components/workflow/jobDocActions';
import { askDeleteReason, withDeleteReason } from '@/lib/delete-reason';
import { groupBoSubmitted, groupJobsByClient } from '@/lib/bo-team';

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

export default function BoSubmittedBoard({ jobs = [], onPatchJob, onRemoveJob, readOnly = false, canDelete = false }) {
  const [drafts, setDrafts] = useState({});
  const [busyId, setBusyId] = useState('');
  const [outcome, setOutcome] = useState(null);
  const [clientQuery, setClientQuery] = useState('');
  const [winPrice, setWinPrice] = useState('');
  const [winRemarks, setWinRemarks] = useState('');

  const draft = (id) => drafts[id] || { gem_status: 'SUBMITTED', remarks: '' };
  const setDraft = (id, patch) => setDrafts((prev) => ({ ...prev, [id]: { ...draft(id), ...patch } }));

  const saveDaily = async (job) => {
    const row = draft(job._id);
    setBusyId(job._id);
    try {
      const data = await workflowFetch(`/api/workflow/jobs/${job._id}/bo-tracking`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ gem_status: row.gem_status, remarks: row.remarks }),
      });
      if (data?.job) onPatchJob?.(data.job);
      toast.success('Daily status saved.');
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusyId('');
    }
  };

  const openReceipt = async (job) => {
    try {
      await openWorkflowFile(job._id, 'receipt');
    } catch (err) {
      toast.error(err.message);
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
    setWinPrice('');
    setWinRemarks('');
  };

  const commitOutcome = async () => {
    if (!outcome?.job) return;
    const { job, result } = outcome;
    const price = Number(String(winPrice).replace(/,/g, '').trim());
    if (result === 'WON' && !(price > 0)) {
      toast.error('Winning price is required.');
      return;
    }
    setBusyId(job._id);
    try {
      const data = await workflowFetch(`/api/workflow/jobs/${job._id}/bo-tracking`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          result,
          ...(result === 'WON' ? { l1_price: price, remarks: winRemarks } : {}),
        }),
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

  const groups = groupBoSubmitted(jobs);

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
        {(job.receipt || badge) && (
          <div className="flex flex-wrap items-center gap-2">
            {job.receipt && (
              <Button type="button" size="sm" variant="outline" className="h-7 text-[10px]" onClick={() => openReceipt(job)}>
                Open receipt PDF
              </Button>
            )}
            {badge}
          </div>
        )}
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
            <Textarea rows={2} placeholder="Remarks" value={row.remarks} onChange={(e) => setDraft(job._id, { remarks: e.target.value })} />
            <Button size="sm" disabled={busyId === job._id} onClick={() => saveDaily(job)}>Save daily status</Button>
            <div className="flex gap-2">
              {['WON', 'LOST', 'CANCELLED'].map((result) => (
                <Button key={result} size="sm" variant="outline" disabled={busyId === job._id} onClick={() => setOutcome({ job, result })}>{result}</Button>
              ))}
            </div>
          </>
        )}
      </div>
    );
  };

  const needle = clientQuery.trim().toLowerCase();
  const sections = useMemo(() => {
    const match = (group) => !needle || group.name.toLowerCase().includes(needle) || group.key.includes(needle);
    return Object.fromEntries(BUCKETS.map(([value]) => [value, groupJobsByClient(groups[value]).filter(match)]));
  }, [groups, needle]);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-bold text-[#0A2647]">BO Track</h3>
        <Input
          value={clientQuery}
          onChange={(e) => setClientQuery(e.target.value)}
          placeholder="Find a client"
          className="h-8 max-w-xs text-xs"
        />
      </div>
      <Tabs defaultValue="submitted">
        <TabsList className="flex flex-wrap h-auto">
          {BUCKETS.map(([value, label]) => (
            <TabsTrigger key={value} value={value} className="text-xs">
              {label} ({groups[value].length})
            </TabsTrigger>
          ))}
        </TabsList>
        {BUCKETS.map(([value, label]) => (
          <TabsContent key={value} value={value} className="space-y-4">
            {sections[value].length === 0
              ? <p className="text-sm text-slate-400">{needle ? 'No client matches that search.' : `No bids in ${label}.`}</p>
              : sections[value].map((group) => (
                <section key={group.key} className="space-y-2">
                  <h4 className="flex items-center gap-2 text-sm font-bold text-[#0A2647]">
                    {group.name}
                    <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-bold text-slate-600">{group.jobs.length}</span>
                  </h4>
                  <div className="grid lg:grid-cols-2 gap-3">{group.jobs.map(renderJob)}</div>
                </section>
              ))}
          </TabsContent>
        ))}
      </Tabs>

      <AlertDialog open={Boolean(outcome)} onOpenChange={(open) => { if (!open) closeOutcome(); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{outcome?.result === 'WON' ? 'Winning price' : `Record ${outcome?.result || ''}`}</AlertDialogTitle>
            <AlertDialogDescription>
              {outcome?.result === 'WON'
                ? `Enter the winning bid price for ${outcome?.job?.bid_no || 'this bid'}. Remarks are optional.`
                : `Record ${outcome?.result || ''} for ${outcome?.job?.bid_no || 'this bid'}?`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {outcome?.result === 'WON' && (
            <div className="space-y-2">
              <Input type="number" min="1" inputMode="decimal" placeholder="Winning / L1 bid price" value={winPrice} onChange={(e) => setWinPrice(e.target.value)} />
              <Textarea rows={2} placeholder="Remarks" value={winRemarks} onChange={(e) => setWinRemarks(e.target.value)} />
            </div>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <Button onClick={commitOutcome} disabled={busyId === outcome?.job?._id}>Confirm</Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
