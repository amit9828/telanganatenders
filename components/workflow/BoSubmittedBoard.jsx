'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { toast } from 'sonner';
import CompactTenderCard from '@/components/workflow/CompactTenderCard';
import { workflowFetch } from '@/components/workflow/api';
import { groupBoSubmitted } from '@/lib/bo-team';

const GEM = [
  ['TECHNICAL_EVALUATION', 'Technical evaluation'],
  ['FINANCIAL_EVALUATION', 'Financial evaluation'],
];

const BUCKETS = [
  ['submitted', 'Submitted'],
  ['technical', 'Technical Evaluation'],
  ['financial', 'Financial Evaluation'],
];

export default function BoSubmittedBoard({ jobs = [], onPatchJob, onRemoveJob, readOnly = false }) {
  const [drafts, setDrafts] = useState({});
  const [busyId, setBusyId] = useState('');

  const draft = (id) => drafts[id] || {
    gem_status: 'TECHNICAL_EVALUATION',
    competitors: [
      { rank: 'L1', name: '', price: '' },
      { rank: 'L2', name: '', price: '' },
      { rank: 'L3', name: '', price: '' },
    ],
    our_rank: '',
    remarks: '',
  };

  const setDraft = (id, patch) => setDrafts((prev) => ({ ...prev, [id]: { ...draft(id), ...patch } }));

  const saveDaily = async (job) => {
    setBusyId(job._id);
    try {
      const data = await workflowFetch(`/api/workflow/jobs/${job._id}/bo-tracking`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(draft(job._id)),
      });
      if (data?.job) onPatchJob?.(data.job);
      toast.success('Daily status saved.');
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusyId('');
    }
  };

  const finish = async (job, result) => {
    const l1 = window.prompt(result === 'WON' ? 'L1 price' : `Confirm ${result}? Type the result to confirm.`, result === 'WON' ? '' : '');
    if (result !== 'WON' && l1 !== result) return;
    if (result === 'WON' && !(Number(l1) > 0)) return toast.error('L1 price is required.');
    if (!window.confirm(`Record ${result} for ${job.bid_no || 'this bid'}?`)) return;
    setBusyId(job._id);
    try {
      const data = await workflowFetch(`/api/workflow/jobs/${job._id}/bo-tracking`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ result, l1_price: result === 'WON' ? Number(l1) : undefined }),
      });
      if (data?.archived) onRemoveJob?.(job._id);
      else if (data?.job) onPatchJob?.(data.job);
      toast.success(`${result} recorded.`);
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
    return (
      <div key={job._id} className="space-y-2 rounded-xl border border-slate-200 p-3">
        <CompactTenderCard job={job} showClientName />
        <ul className="text-[11px] text-slate-600 space-y-1 max-h-28 overflow-y-auto">
          {log.map((entry) => (
            <li key={entry.id}>{new Date(entry.at).toLocaleString()} · {entry.gem_status} · {entry.remarks || ''}</li>
          ))}
        </ul>
        {!readOnly && (
          <>
            <select className="h-8 w-full rounded-md border px-2 text-xs" value={row.gem_status} onChange={(e) => setDraft(job._id, { gem_status: e.target.value })}>
              {GEM.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
            <Input placeholder="Our rank (L1/L2/L3)" value={row.our_rank} onChange={(e) => setDraft(job._id, { our_rank: e.target.value })} />
            {row.competitors.map((competitor, index) => (
              <div key={competitor.rank} className="grid grid-cols-3 gap-1">
                <span className="text-xs font-bold self-center">{competitor.rank}</span>
                <Input placeholder="Name" value={competitor.name} onChange={(e) => {
                  const competitors = row.competitors.slice();
                  competitors[index] = { ...competitor, name: e.target.value };
                  setDraft(job._id, { competitors });
                }} />
                <Input placeholder="Price" value={competitor.price} onChange={(e) => {
                  const competitors = row.competitors.slice();
                  competitors[index] = { ...competitor, price: e.target.value };
                  setDraft(job._id, { competitors });
                }} />
              </div>
            ))}
            <Textarea rows={2} placeholder="Remarks" value={row.remarks} onChange={(e) => setDraft(job._id, { remarks: e.target.value })} />
            <Button size="sm" disabled={busyId === job._id} onClick={() => saveDaily(job)}>Save daily status</Button>
            <div className="flex gap-2">
              {['WON', 'LOST', 'CANCELLED'].map((result) => (
                <Button key={result} size="sm" variant="outline" disabled={busyId === job._id} onClick={() => finish(job, result)}>{result}</Button>
              ))}
            </div>
          </>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-3">
      <h3 className="font-bold text-[#0A2647]">BO submitted board</h3>
      <Tabs defaultValue="submitted">
        <TabsList className="flex flex-wrap h-auto">
          {BUCKETS.map(([value, label]) => (
            <TabsTrigger key={value} value={value} className="text-xs">
              {label} ({groups[value].length})
            </TabsTrigger>
          ))}
        </TabsList>
        {BUCKETS.map(([value, label]) => (
          <TabsContent key={value} value={value}>
            {groups[value].length === 0
              ? <p className="text-sm text-slate-400">No bids in {label}.</p>
              : <div className="grid lg:grid-cols-2 gap-3">{groups[value].map(renderJob)}</div>}
          </TabsContent>
        ))}
      </Tabs>
    </div>
  );
}
