'use client';

import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { staffHeaders } from '@/components/workflow/api';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { groupJobsByClient } from '@/lib/bo-team';

const LANES = [
  ['BO & Client Stage', [
    ['suggestion', 'BO Suggestion Bar (SOW Pending)', 'suggestion-bar'],
    ['awaitingClient', 'Awaiting Client — SOW / Quotation', 'quotations', 'awaitingClient'],
    ['review', 'BO Quotation Review', 'quotations', 'review'],
  ]],
  ['Approvals', [
    ['gm', 'Pending GM Approval', 'quotations', 'gm'],
    ['revised', 'Awaiting Client — Revised Quote', 'quotations', 'revisedQuote'],
  ]],
  ['BO Internal Team', [
    ['boInternal.checklist', 'Checklist Upload', 'internal'],
    ['boInternal.ready', 'Ready for BO Submission', 'internal'],
    ['boInternal.receipt', 'Awaiting Receipt', 'internal'],
  ]],
  ['Documentation Team', [
    ['documentation.tlAssign', 'Doc TL Assign', 'docs'],
    ['documentation.maker', 'Doc Maker Prep', 'docs'],
    ['documentation.qc', 'Doc QC', 'docs'],
  ]],
  ['Submitted Track', [
    ['track.submitted', 'Submitted', 'bo-submitted'],
    ['track.technical', 'Technical Evaluation', 'bo-submitted'],
    ['track.financial', 'Financial Evaluation', 'bo-submitted'],
    ['track.won', 'Won', 'bo-submitted'],
  ]],
];

function readCount(data, path) {
  const value = path.split('.').reduce((node, key) => node?.[key], data);
  if (typeof value === 'number') return value;
  return value?.count || 0;
}

function readItems(data, path) {
  const value = path.split('.').reduce((node, key) => node?.[key], data);
  return value?.items || [];
}

export default function BoPipelineOverview({ onOpen }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [docs, setDocs] = useState(null);

  const load = () => {
    setLoading(true);
    fetch('/api/workflow/bo-overview', { credentials: 'include', headers: staffHeaders() })
      .then(async (res) => {
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || 'Could not load the pipeline.');
        setData(body);
        setError('');
      })
      .catch((err) => setError(err.message))
      .finally(() => setLoading(false));
  };

  useEffect(() => { load(); }, []);

  const open = (path, tab, focus) => {
    if (tab === 'docs') {
      const items = [
        ...readItems(data, 'documentation.tlAssign'),
        ...readItems(data, 'documentation.maker'),
        ...readItems(data, 'documentation.qc'),
      ];
      setDocs(groupJobsByClient(items));
      return;
    }
    onOpen?.(tab, focus);
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h3 className="font-bold text-[#0A2647]">Pipeline Under Control</h3>
          <p className="text-xs text-slate-500">Live counts across BO, the client, GM, documentation, and submitted bids.</p>
        </div>
        <Button type="button" size="sm" variant="outline" onClick={load} disabled={loading}>Refresh</Button>
      </div>
      {loading && !data && <p className="flex items-center gap-2 text-sm text-slate-500"><Loader2 className="h-4 w-4 animate-spin" /> Loading pipeline…</p>}
      {error && <p className="text-sm text-red-600">{error}</p>}
      {data && (
        <div className="space-y-4">
          <div className="grid gap-2 sm:grid-cols-3">
            <p className="rounded-lg bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-600">BO Internal total: {data.boInternal?.total || 0}</p>
            <p className="rounded-lg bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-600">Documentation total: {data.documentation?.total || 0}</p>
            <p className="rounded-lg bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-600">Submitted track: {data.track?.total || 0}</p>
          </div>
          {LANES.map(([title, cards]) => (
            <section key={title} className="space-y-2">
              <h4 className="text-xs font-black uppercase tracking-wide text-slate-500">{title}</h4>
              <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
                {cards.map(([path, label, tab, focus]) => (
                  <button
                    key={path}
                    type="button"
                    onClick={() => open(path, tab, focus)}
                    className="rounded-xl border border-slate-200 bg-white p-3 text-left shadow-sm hover:border-blue-300 hover:bg-blue-50"
                  >
                    <p className="text-[11px] font-bold text-slate-500">{label}</p>
                    <p className="text-2xl font-black text-[#0A2647]">{readCount(data, path)}</p>
                  </button>
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
      <Dialog open={Boolean(docs)} onOpenChange={(openDialog) => { if (!openDialog) setDocs(null); }}>
        <DialogContent className="max-w-3xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Pending in Documentation Team</DialogTitle>
            <DialogDescription>Read only. These tenders are with the Doc Team.</DialogDescription>
          </DialogHeader>
          {(docs || []).length === 0 && <p className="text-sm text-slate-400">Nothing is with the Doc Team.</p>}
          {(docs || []).map((group) => (
            <section key={group.key} className="space-y-2">
              <h4 className="text-sm font-bold text-[#0A2647]">{group.name} ({group.jobs.length})</h4>
              <ul className="space-y-1">
                {group.jobs.map((job) => (
                  <li key={job.id || job.bid_no} className="rounded-md border border-slate-100 px-3 py-2 text-xs">
                    <p className="font-bold text-[#0A2647]">{job.bid_no || 'No bid no'} · {job.title || 'Untitled'}</p>
                    <p className="text-slate-500">{job.status}{job.owner ? ` · ${job.owner}` : ''}{job.closing_date ? ` · closes ${job.closing_date}` : ''}</p>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </DialogContent>
      </Dialog>
    </div>
  );
}
