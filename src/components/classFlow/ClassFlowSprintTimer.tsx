import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ClassFlowSprintState } from '../../types/season1';
import type { CfSprintAssignment } from '../../types/classFlowWork';
import { formatClock, sprintPhase, sprintRemainingMs, sprintTasks, submissionsOpen } from '../../utils/classFlowConfig';
import { sprintTimerInput } from '../../utils/liveEventSprintService';
import { rosterReviewState, type CfRosterStatusRow } from '../../utils/classFlowAnalytics';
import type { CfSupportRequest } from '../../utils/classFlowWorkService';
import type { CfToastInput } from './classFlowPanelTypes';
import SprintSubmissionsCard, { type SprintReviewActions } from './facilitator/SprintSubmissionsCard';

function rosterChip(r: CfRosterStatusRow): { label: string; cls: string } {
  if (rosterReviewState(r) === 'pending') return { label: '📝 Awaiting review', cls: 'cf-status-awaiting_approval' };
  if (r.total === 0) return { label: r.submitted ? 'Submitted' : '—', cls: '' };
  if (r.approved >= r.total) return { label: 'All approved', cls: 'cf-status-approved' };
  if (r.revisions > 0) return { label: `${r.submitted}/${r.total} · revise`, cls: 'cf-status-revision_requested' };
  if (r.submitted >= r.total) return { label: 'All submitted', cls: 'cf-status-submitted' };
  return { label: `${r.submitted}/${r.total} submitted`, cls: 'cf-status-in_progress' };
}

/** Host review controls shown in Expanded / Full screen view (same actions as the normal Sprint panel). */
export interface CfTimerFacilitatorReview {
  sessionId: string;
  actorUid: string;
  support: CfSupportRequest[];
  rewardedUids: string[];
  actions: SprintReviewActions;
  notify: (n: CfToastInput) => void;
}

const RosterColumn: React.FC<{
  title: string;
  rows: CfRosterStatusRow[];
  viewerUid?: string;
  tone: 'todo' | 'done';
  reviewActions?: SprintReviewActions | null;
  onNotify?: (n: CfToastInput) => void;
}> = ({ title, rows, viewerUid, tone, reviewActions, onNotify }) => {
  const [busyUid, setBusyUid] = useState<string | null>(null);

  const approve = async (r: CfRosterStatusRow) => {
    if (!reviewActions) return;
    setBusyUid(r.uid);
    const res = await reviewActions.approvePlayer(r.uid);
    setBusyUid(null);
    if (!res.ok) onNotify?.({ title: 'Could not approve', body: res.error, tone: 'bad' });
    else onNotify?.({ title: 'Approved', body: r.name, tone: 'good' });
  };

  const revise = async (r: CfRosterStatusRow) => {
    if (!reviewActions) return;
    const feedback = window.prompt(`What should ${r.name} fix before resubmitting?`);
    if (feedback === null) return;
    if (!feedback.trim()) {
      onNotify?.({ title: 'Feedback needed', body: 'Add feedback so the player knows what to fix.', tone: 'warn' });
      return;
    }
    setBusyUid(r.uid);
    const res = await reviewActions.requestRevision(r.uid, feedback);
    setBusyUid(null);
    if (!res.ok) onNotify?.({ title: 'Could not request revision', body: res.error, tone: 'bad' });
  };

  const accept = async (r: CfRosterStatusRow) => {
    if (!reviewActions) return;
    const note = window.prompt(
      `Accept ${r.name}'s work for this sprint? They get full credit even if offline.\n\nOptional note:`,
      ''
    );
    if (note === null) return;
    setBusyUid(r.uid);
    const res = await reviewActions.acceptForPlayer(r.uid, r.name, note);
    setBusyUid(null);
    if (res.ok) onNotify?.({ title: 'Work accepted', body: r.name, tone: 'good' });
    else onNotify?.({ title: 'Could not accept work', body: res.error, tone: 'bad' });
  };

  return (
    <div className={`cf-roster-col cf-roster-col--${tone}`}>
      <div className="cf-stat-label" style={{ marginBottom: 6 }}>
        {title} ({rows.length})
      </div>
      {rows.length === 0 ? (
        <div className="cf-sub">{tone === 'todo' ? 'Everyone has submitted.' : 'No submissions yet.'}</div>
      ) : (
        <ul className="cf-roster-list">
          {rows.map((r) => {
            const chip = rosterChip(r);
            const state = rosterReviewState(r);
            return (
              <li
                key={r.uid}
                className={[r.uid === viewerUid ? 'cf-roster-me' : '', state === 'pending' ? 'cf-roster-pending' : '']
                  .filter(Boolean)
                  .join(' ') || undefined}
              >
                <span className="cf-roster-name">
                  {r.name}
                  {r.uid === viewerUid ? ' (you)' : ''}
                  {!r.inSession && <span className="cf-sub"> · not in event</span>}
                </span>
                <span className="cf-roster-actions">
                  {tone === 'done' || r.submitted > 0 ? <span className={`cf-badge ${chip.cls}`}>{chip.label}</span> : null}
                  {reviewActions && state === 'pending' && (
                    <>
                      <button
                        type="button"
                        className="cf-btn cf-btn--green"
                        disabled={busyUid === r.uid}
                        onClick={() => void approve(r)}
                      >
                        ✓ Approve
                      </button>
                      <button
                        type="button"
                        className="cf-btn cf-btn--ghost"
                        disabled={busyUid === r.uid}
                        onClick={() => void revise(r)}
                      >
                        ↺ Revise
                      </button>
                    </>
                  )}
                  {reviewActions && (state === 'none' || state === 'revision') && (
                    <button
                      type="button"
                      className="cf-btn cf-btn--ghost"
                      disabled={busyUid === r.uid}
                      title="Record this player's work as done and approve it"
                      onClick={() => void accept(r)}
                    >
                      ✓ Accept
                    </button>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
};

/** One row of the work list shown in the full-screen timer. */
export interface CfTimerItem {
  assignment: CfSprintAssignment;
  statusLabel?: string;
  statusClass?: string;
  /** Facilitator display, e.g. "3 submitted · 1 approved". */
  detail?: string;
  actionLabel?: string;
  onAction?: () => void;
}

interface Props {
  sprint: ClassFlowSprintState;
  nowMs: number;
  expandable: boolean;
  acceptLate: boolean;
  teamLabel?: string | null;
  availablePoints?: number | null;
  submissionSummary?: string | null;
  onSubmitWork?: () => void;
  items?: CfTimerItem[];
  /** Class roster with submission status for this sprint. */
  roster?: CfRosterStatusRow[] | null;
  /** Highlight the viewer in the roster. */
  viewerUid?: string;
  /** Host: approve / revise / accept from Expanded View (and quick actions on roster rows). */
  facilitatorReview?: CfTimerFacilitatorReview | null;
  /** Controlled full-screen state (optional). */
  fullScreen?: boolean;
  onFullScreenChange?: (open: boolean) => void;
}

const PHASE_LABEL = {
  running: 'Submissions open',
  paused: 'Paused — submissions open',
  expired: 'Time is up',
  closed: 'Sprint closed',
} as const;

const ClassFlowSprintTimer: React.FC<Props> = ({
  sprint,
  nowMs,
  expandable,
  acceptLate,
  teamLabel,
  availablePoints,
  submissionSummary,
  onSubmitWork,
  items,
  roster,
  viewerUid,
  facilitatorReview,
  fullScreen,
  onFullScreenChange,
}) => {
  const [localOpen, setLocalOpen] = useState(false);
  const [zoomUrl, setZoomUrl] = useState<string | null>(null);
  const zoomRef = useRef<string | null>(null);
  zoomRef.current = zoomUrl;
  const isOpen = expandable && (fullScreen ?? localOpen);
  const setOpen = (v: boolean) => (onFullScreenChange ? onFullScreenChange(v) : setLocalOpen(v));

  const t = sprintTimerInput(sprint);
  const remaining = sprintRemainingMs(t, nowMs);
  const phase = sprintPhase(t, nowMs);
  const open = submissionsOpen(t, nowMs, acceptLate);
  const low = phase === 'running' && remaining <= 60_000;
  const statusText = open ? (phase === 'expired' || phase === 'closed' ? 'Late submissions accepted' : PHASE_LABEL[phase]) : PHASE_LABEL[phase];
  const rows: CfTimerItem[] = items ?? sprintTasks(sprint).map((assignment) => ({ assignment }));
  const isDone = (r: CfRosterStatusRow) => (r.total > 0 ? r.submitted >= r.total : r.submitted > 0);
  const doneRows = (roster || []).filter(isDone);
  const todoRows = (roster || []).filter((r) => !isDone(r));
  const timerClass = `${low ? 'cf-timer--low' : ''} ${phase === 'paused' ? 'cf-timer--paused' : ''}`;

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (zoomRef.current) setZoomUrl(null);
      else setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = prevOverflow;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  const overlay = isOpen
    ? createPortal(
        <div className={`cf-root cf-fullscreen${roster && roster.length ? ' cf-fullscreen--roster' : ''} ${timerClass}`} role="dialog" aria-modal="true" aria-label={`${sprint.title} timer`}>
          <div className="cf-between">
            <div>
              <div className="cf-title cf-fullscreen-title">{sprint.title}</div>
              <span className={`cf-badge ${open ? 'cf-status-approved' : 'cf-status-rejected'}`}>{statusText}</span>
              {teamLabel && <span className="cf-team-tag" style={{ marginLeft: 10 }}>{teamLabel}</span>}
            </div>
            <button type="button" className="cf-btn cf-btn--ghost" onClick={() => setOpen(false)}>
              ✕ Exit full screen
            </button>
          </div>

          <div className="cf-fullscreen-clock cf-timer-clock" role="timer" aria-label={`Time remaining ${formatClock(remaining)}`}>
            {formatClock(remaining)}
          </div>

          {(sprint.objective || sprint.description || sprint.imageUrl) && (
            <div className={`cf-fullscreen-objective-wrap${sprint.imageUrl ? ' cf-fullscreen-objective-wrap--image' : ''}`}>
              {sprint.imageUrl && (
                <button type="button" className="cf-fullscreen-image" onClick={() => setZoomUrl(sprint.imageUrl!)} aria-label="Enlarge sprint image">
                  <img src={sprint.imageUrl} alt="" />
                </button>
              )}
              {(sprint.objective || sprint.description) && (
                <div className="cf-fullscreen-objective">{sprint.objective || sprint.description}</div>
              )}
            </div>
          )}

          {(availablePoints != null || submissionSummary) && (
            <div className="cf-row" style={{ justifyContent: 'center', gap: 24, marginBottom: 18 }}>
              {availablePoints != null && (
                <div style={{ textAlign: 'center' }}>
                  <div className="cf-stat-label">Sprint points available</div>
                  <div className="cf-stat-value">{availablePoints}</div>
                </div>
              )}
              {submissionSummary && (
                <div style={{ textAlign: 'center' }}>
                  <div className="cf-stat-label">Your submissions</div>
                  <div style={{ fontSize: 15 }}>{submissionSummary}</div>
                </div>
              )}
            </div>
          )}

          <div className={`cf-fullscreen-body${roster && roster.length ? ' cf-fullscreen-body--roster' : ''}`}>
          {rows.length > 0 ? (
            <div className="cf-fullscreen-items">
              <div className="cf-stat-label" style={{ marginBottom: 8 }}>Complete these items</div>
              {rows.map((r, i) => (
                <div key={r.assignment.assignmentId} className="cf-card cf-card--gold cf-fullscreen-item">
                  <div className="cf-fullscreen-item-num">{i + 1}</div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div className="cf-fullscreen-item-title">{r.assignment.title}</div>
                    <div className="cf-sub">
                      {r.assignment.points} pts · {r.assignment.workType === 'team' ? 'Team' : 'Individual'}
                      {r.assignment.isExtraCredit ? ' · Extra credit' : ''}
                      {r.detail ? ` · ${r.detail}` : ''}
                    </div>
                    <div className={r.assignment.imageUrl ? 'cf-fullscreen-item-content' : undefined}>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        {r.assignment.description && <div style={{ marginTop: 4, fontSize: 14 }}>{r.assignment.description}</div>}
                        {r.assignment.instructions && (
                          <div className="cf-sub" style={{ marginTop: 4, whiteSpace: 'pre-wrap' }}>{r.assignment.instructions}</div>
                        )}
                      </div>
                      {r.assignment.imageUrl && (
                        <button
                          type="button"
                          className="cf-fullscreen-image cf-fullscreen-image--item"
                          onClick={() => setZoomUrl(r.assignment.imageUrl!)}
                          aria-label={`Enlarge image for ${r.assignment.title}`}
                        >
                          <img src={r.assignment.imageUrl} alt="" />
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="cf-row" style={{ flexShrink: 0 }}>
                    {r.statusLabel && <span className={`cf-badge ${r.statusClass || ''}`}>{r.statusLabel}</span>}
                    {r.onAction && (
                      <button type="button" className="cf-btn cf-btn--primary" disabled={!open} onClick={r.onAction}>
                        {r.actionLabel || 'Submit'}
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="cf-empty">No work attached to this sprint.</div>
          )}

          {roster && roster.length > 0 && (
            <div className="cf-card cf-card--gold cf-roster" aria-label="Class submission status">
              <div className="cf-between" style={{ marginBottom: 10 }}>
                <div className="cf-stat-label">Class</div>
                <div className="cf-sub">
                  {doneRows.length} of {roster.length} submitted everything
                </div>
              </div>
              <div className="cf-progress" style={{ marginBottom: 12 }}>
                <span style={{ width: `${(doneRows.length / roster.length) * 100}%` }} />
              </div>
              <div className="cf-roster-cols">
                <RosterColumn
                  title="Not submitted yet"
                  rows={todoRows}
                  viewerUid={viewerUid}
                  tone="todo"
                  reviewActions={facilitatorReview?.actions}
                  onNotify={facilitatorReview?.notify}
                />
                <RosterColumn
                  title="Submitted"
                  rows={doneRows}
                  viewerUid={viewerUid}
                  tone="done"
                  reviewActions={facilitatorReview?.actions}
                  onNotify={facilitatorReview?.notify}
                />
              </div>
            </div>
          )}

          {facilitatorReview && roster && roster.length > 0 && (
            <div className="cf-fullscreen-review">
              <SprintSubmissionsCard
                sessionId={facilitatorReview.sessionId}
                actorUid={facilitatorReview.actorUid}
                rows={roster}
                support={facilitatorReview.support}
                rewardedUids={facilitatorReview.rewardedUids}
                actions={facilitatorReview.actions}
                notify={facilitatorReview.notify}
              />
            </div>
          )}
          </div>

          {onSubmitWork && (
            <div style={{ textAlign: 'center', marginTop: 18 }}>
              <button type="button" className="cf-btn cf-btn--primary cf-btn--lg" onClick={onSubmitWork} disabled={!open}>
                {open ? 'Submit Work' : 'Submissions closed'}
              </button>
            </div>
          )}

          {zoomUrl && (
            <button type="button" className="cf-image-zoom" onClick={() => setZoomUrl(null)} aria-label="Close image">
              <img src={zoomUrl} alt="" />
            </button>
          )}
        </div>,
        document.body
      )
    : null;

  return (
    <div className={`cf-timer ${timerClass}`} role="timer" aria-live="off">
      <div className="cf-between">
        <div className="cf-row" style={{ gap: 14 }}>
          <div className="cf-timer-clock" aria-label={`Time remaining ${formatClock(remaining)}`}>
            {formatClock(remaining)}
          </div>
          <div>
            <div className="cf-title" style={{ fontSize: 13 }}>{sprint.title}</div>
            <div className="cf-sub">
              <span className={`cf-badge ${open ? 'cf-status-approved' : 'cf-status-rejected'}`}>{statusText}</span>
            </div>
          </div>
        </div>
        <div className="cf-row">
          {onSubmitWork && open && (
            <button type="button" className="cf-btn cf-btn--primary" onClick={onSubmitWork}>
              Submit Work
            </button>
          )}
          {expandable && (
            <button type="button" className="cf-btn cf-btn--ghost" onClick={() => setOpen(true)}>
              ⛶ Full screen
            </button>
          )}
        </div>
      </div>
      {overlay}
    </div>
  );
};

export default ClassFlowSprintTimer;
