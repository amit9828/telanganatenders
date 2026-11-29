'use client';

import CompactTenderCard, { TrackingProgressBar } from '@/components/workflow/CompactTenderCard';
import ResultQuotes from '@/components/workflow/ResultQuotes';
import { groupJobsByClient } from '@/lib/bo-team';

export default function WinningBidsBoard({
  jobs = [],
  showClientName = true,
  barStages,
  activeLabelFor,
  actionsFor,
}) {
  const won = (jobs || []).filter((job) => job.status === 'WON' || job.display_status === 'Won');

  const renderCard = (job, { showName, showDrive }) => {
    const driveLink = showDrive ? (job.drive_bid_folder_link || '') : '';
    const activeLabel = activeLabelFor ? activeLabelFor(job) : undefined;
    const docActions = !showClientName && actionsFor ? actionsFor(job) : [];
    const driveAction = driveLink ? [{
      label: 'Open Drive folder',
      icon: 'file',
      onClick: () => window.open(driveLink, '_blank', 'noopener,noreferrer'),
    }] : [];
    const price = Number(job.l1_price);
    return (
      <div key={job._id} className="space-y-1">
        <CompactTenderCard
          job={job}
          showClientName={showName}
          showWinBadge
          progress={(
            <TrackingProgressBar
              job={job}
              stages={barStages}
              activeLabel={activeLabel}
            />
          )}
          actions={[...docActions, ...driveAction]}
        />
        {showClientName
          ? <ResultQuotes job={job} />
          : (price > 0 && (
            <p className="px-1 text-xs font-semibold text-emerald-800">Winning price: ₹{price.toLocaleString('en-IN')}</p>
          ))}
      </div>
    );
  };

  let body = null;
  if (won.length === 0) {
    body = <p className="text-sm text-slate-400">No won tenders yet.</p>;
  } else if (showClientName) {
    const groups = groupJobsByClient(won);
    body = (
      <div className="space-y-5">
        {groups.map((group) => (
          <section key={group.key} className="space-y-2">
            <h4 className="flex items-center gap-2 border-b border-slate-200 pb-1 text-sm font-bold text-[#0A2647]">
              {group.name}
              <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-bold text-slate-600">{group.jobs.length}</span>
            </h4>
            <div className="grid sm:grid-cols-2 xl:grid-cols-3 gap-3">
              {group.jobs.map((job) => renderCard(job, { showName: false, showDrive: true }))}
            </div>
          </section>
        ))}
      </div>
    );
  } else {
    body = (
      <div className="grid sm:grid-cols-2 xl:grid-cols-3 gap-3">
        {won.map((job) => renderCard(job, { showName: false, showDrive: false }))}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <h3 className="font-bold text-[#0A2647]">Winning bids</h3>
      {body}
    </div>
  );
}
