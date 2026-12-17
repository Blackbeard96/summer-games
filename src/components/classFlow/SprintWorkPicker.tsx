import React, { useEffect, useMemo, useState } from 'react';
import { collection, getDocs } from 'firebase/firestore';
import { db } from '../../firebase';
import type { CfSprintAssignment, CfSubmissionMethod, CfWorkAssignment, CfWorkType } from '../../types/classFlowWork';
import { CF_METHOD_LABELS, CF_SUBMISSION_METHODS, imageField, toSprintAssignment, withImage } from '../../utils/classFlowConfig';
import { copyWorkAssignmentToClasses, saveWorkAssignment, subscribeWorkLibrary } from '../../utils/classFlowWorkService';
import CfImageField from './CfImageField';
import './classFlow.css';

interface Props {
  assignments: CfSprintAssignment[];
  onChange: (next: CfSprintAssignment[]) => void;
  actorUid: string;
  classId?: string | null;
  /** Work that already has submissions (cannot be removed). */
  lockedIds?: string[];
  onMessage?: (text: string, error?: boolean) => void;
  /** Render with its own Class Flow theme wrapper (for use outside `.cf-root`). */
  standalone?: boolean;
}

function move<T>(list: T[], from: number, to: number): T[] {
  if (to < 0 || to >= list.length) return list;
  const next = [...list];
  const [x] = next.splice(from, 1);
  next.splice(to, 0, x);
  return next;
}

interface NewWork {
  title: string;
  description: string;
  instructions: string;
  submissionRequirements: string;
  workType: CfWorkType;
  points: number;
  methods: CfSubmissionMethod[];
  isExtraCredit: boolean;
  saveToLibrary: boolean;
  /** Other classroom ids to receive a Work Library copy. */
  copyToClassIds: string[];
  imageUrl?: string;
}

const EMPTY_NEW: NewWork = {
  title: '',
  description: '',
  instructions: '',
  submissionRequirements: '',
  workType: 'individual',
  points: 100,
  methods: ['confirm'],
  isExtraCredit: false,
  saveToLibrary: true,
  copyToClassIds: [],
};

/** Attach library work or create new work inside a sprint. Points here apply to this sprint only. */
const SprintWorkPicker: React.FC<Props> = ({ assignments, onChange, actorUid, classId, lockedIds = [], onMessage, standalone }) => {
  const [library, setLibrary] = useState<CfWorkAssignment[]>([]);
  const [libraryBlocked, setLibraryBlocked] = useState(false);
  const [pick, setPick] = useState('');
  const [creating, setCreating] = useState(false);
  const [draft, setDraft] = useState<NewWork>(EMPTY_NEW);
  const [saving, setSaving] = useState(false);
  const [classrooms, setClassrooms] = useState<Array<{ id: string; name: string }>>([]);

  useEffect(
    () =>
      subscribeWorkLibrary(
        (items) => {
          setLibraryBlocked(false);
          setLibrary(items);
        },
        () => {
          setLibraryBlocked(true);
          setLibrary([]);
        }
      ),
    []
  );

  useEffect(() => {
    if (!creating) return;
    let cancelled = false;
    void getDocs(collection(db, 'classrooms'))
      .then((snap) => {
        if (cancelled) return;
        const rows = snap.docs
          .map((d) => {
            const data = d.data() as { name?: string; className?: string };
            return {
              id: d.id,
              name: String(data.name || data.className || d.id).trim() || d.id,
            };
          })
          .sort((a, b) => a.name.localeCompare(b.name));
        setClassrooms(rows);
      })
      .catch(() => {
        if (!cancelled) setClassrooms([]);
      });
    return () => {
      cancelled = true;
    };
  }, [creating]);

  const otherClassrooms = useMemo(
    () => classrooms.filter((c) => !classId || c.id !== classId),
    [classrooms, classId]
  );

  const available = useMemo(
    () =>
      library.filter(
        (w) =>
          w.status === 'active' &&
          (!w.classId || !classId || w.classId === classId) &&
          !assignments.some((a) => a.assignmentId === w.id)
      ),
    [library, classId, assignments]
  );

  const patchAt = (i: number, p: Partial<CfSprintAssignment>) =>
    onChange(assignments.map((a, j) => (j === i ? { ...a, ...p } : a)));

  const toggleCopyClass = (id: string) => {
    setDraft((d) => ({
      ...d,
      copyToClassIds: d.copyToClassIds.includes(id)
        ? d.copyToClassIds.filter((x) => x !== id)
        : [...d.copyToClassIds, id],
    }));
  };

  const create = async () => {
    const title = draft.title.trim();
    if (!title || !draft.methods.length) return;
    setSaving(true);
    const base: Omit<CfWorkAssignment, 'id' | 'createdAt' | 'updatedAt' | 'createdBy'> = {
      title,
      description: draft.description.trim(),
      instructions: draft.instructions.trim(),
      submissionRequirements: draft.submissionRequirements.trim(),
      workType: draft.workType,
      basePoints: Math.max(0, Math.floor(draft.points)),
      estimatedMinutes: 10,
      difficulty: null,
      submissionMethods: draft.methods,
      evidenceRequired: draft.methods.some((m) => m === 'written' || m === 'link' || m === 'upload'),
      extraCreditEligible: false,
      isExtraCredit: draft.isExtraCredit,
      bonus: { type: 'none', value: 0, targetAssignmentId: null },
      classId: classId || null,
      status: 'active',
      ...imageField(draft.imageUrl),
    };
    let id = `adhoc_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    // Library save for this class when requested, or when copying so this class keeps a matching entry.
    if (draft.saveToLibrary || (draft.copyToClassIds.length > 0 && classId)) {
      const res = await saveWorkAssignment(base, actorUid);
      if (res.ok && res.value) id = res.value;
      else if (draft.saveToLibrary) {
        onMessage?.('Added to this sprint only — saving to the Work Library needs an admin account.', true);
      }
    }

    const copyIds = draft.copyToClassIds.filter((cid) => cid && cid !== classId);
    if (copyIds.length) {
      const { classId: _skip, ...withoutClass } = base;
      const copyRes = await copyWorkAssignmentToClasses(withoutClass, copyIds, actorUid);
      if (!copyRes.ok) {
        const copyError =
          'error' in copyRes && typeof copyRes.error === 'string'
            ? copyRes.error
            : 'Could not copy to other classes — Work Library write needs an admin account.';
        onMessage?.(copyError, true);
      } else {
        const n = copyRes.value?.saved ?? copyIds.length;
        onMessage?.(`Copied to ${n} other class librar${n === 1 ? 'y' : 'ies'}.`, false);
      }
    }

    onChange([...assignments, toSprintAssignment({ ...base, id, createdBy: actorUid })]);
    setSaving(false);
    setDraft(EMPTY_NEW);
    setCreating(false);
  };

  return (
    <div className={standalone ? 'cf-root cf-inline' : undefined} style={{ display: 'grid', gap: 6 }}>
      {assignments.length === 0 && <div className="cf-sub">No work attached yet.</div>}
      {assignments.map((a, i) => {
        const locked = lockedIds.includes(a.assignmentId);
        return (
          <div key={a.assignmentId} className="cf-row" style={{ fontSize: 13 }}>
            <span style={{ flex: 1, minWidth: 160 }}>
              {a.title}{' '}
              <span className="cf-sub">
                · {a.workType}
                {a.isExtraCredit ? ' · extra' : ''}
                {a.assignmentId.startsWith('adhoc_') ? ' · this sprint only' : ''}
              </span>
            </span>
            <input
              className="cf-input"
              type="number"
              min={0}
              value={a.points}
              style={{ width: 80 }}
              aria-label={`Points for ${a.title}`}
              onChange={(e) => patchAt(i, { points: Math.max(0, Math.floor(Number(e.target.value) || 0)) })}
            />
            <span className="cf-sub">pts</span>
            <CfImageField
              compact
              value={a.imageUrl}
              actorUid={actorUid}
              onMessage={onMessage}
              onChange={(url) => onChange(assignments.map((x, j) => (j === i ? withImage(x, url) : x)))}
            />
            <button type="button" className="cf-btn cf-btn--ghost" onClick={() => onChange(move(assignments, i, i - 1))} aria-label="Move up">↑</button>
            <button type="button" className="cf-btn cf-btn--ghost" onClick={() => onChange(move(assignments, i, i + 1))} aria-label="Move down">↓</button>
            <button
              type="button"
              className="cf-btn cf-btn--ghost"
              disabled={locked}
              title={locked ? 'Players already submitted this work' : undefined}
              onClick={() => onChange(assignments.filter((_, j) => j !== i))}
              aria-label={`Remove ${a.title}`}
            >
              ✕
            </button>
          </div>
        );
      })}

      <div className="cf-row">
        <select className="cf-select" value={pick} onChange={(e) => setPick(e.target.value)} style={{ flex: 1, minWidth: 180 }} aria-label="Add work from library">
          <option value="">
            {libraryBlocked
              ? 'Work Library unavailable — create work below'
              : available.length
                ? 'Add work from library…'
                : 'No more active library work'}
          </option>
          {available.map((w) => (
            <option key={w.id} value={w.id}>
              {w.title} ({w.basePoints} pts · {w.workType}
              {w.isExtraCredit ? ' · extra' : ''})
            </option>
          ))}
        </select>
        <button
          type="button"
          className="cf-btn"
          disabled={!pick}
          onClick={() => {
            const w = available.find((x) => x.id === pick);
            if (w) onChange([...assignments, toSprintAssignment(w)]);
            setPick('');
          }}
        >
          Attach
        </button>
        <button type="button" className="cf-btn cf-btn--purple" onClick={() => setCreating((v) => !v)}>
          {creating ? 'Cancel new work' : '+ Create new work'}
        </button>
      </div>

      {creating && (
        <div className="cf-card cf-card--gold" style={{ display: 'grid', gap: 8 }}>
          <div className="cf-row">
            <input
              className="cf-input"
              style={{ flex: 2, minWidth: 180 }}
              placeholder="Work title"
              value={draft.title}
              maxLength={120}
              onChange={(e) => setDraft({ ...draft, title: e.target.value })}
            />
            <select className="cf-select" value={draft.workType} onChange={(e) => setDraft({ ...draft, workType: e.target.value as CfWorkType })} aria-label="Work type">
              <option value="individual">Individual</option>
              <option value="team">Team</option>
            </select>
            <input
              className="cf-input"
              type="number"
              min={0}
              style={{ width: 90 }}
              value={draft.points}
              onChange={(e) => setDraft({ ...draft, points: Math.max(0, Math.floor(Number(e.target.value) || 0)) })}
              aria-label="Points"
            />
            <span className="cf-sub">pts</span>
          </div>
          <input className="cf-input" placeholder="Description (optional)" value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} />
          <textarea className="cf-textarea" style={{ minHeight: 50 }} placeholder="Instructions (optional)" value={draft.instructions} onChange={(e) => setDraft({ ...draft, instructions: e.target.value })} />
          <input className="cf-input" placeholder="Evidence required (optional)" value={draft.submissionRequirements} onChange={(e) => setDraft({ ...draft, submissionRequirements: e.target.value })} />
          <CfImageField
            value={draft.imageUrl}
            actorUid={actorUid}
            onMessage={onMessage}
            label="Image"
            onChange={(url) => setDraft((d) => withImage(d, url))}
          />
          <div className="cf-row">
            {CF_SUBMISSION_METHODS.map((m) => (
              <label key={m} className="cf-check" style={{ fontSize: 12 }}>
                <input
                  type="checkbox"
                  checked={draft.methods.includes(m)}
                  onChange={(e) =>
                    setDraft({ ...draft, methods: e.target.checked ? [...draft.methods, m] : draft.methods.filter((x) => x !== m) })
                  }
                />
                {CF_METHOD_LABELS[m]}
              </label>
            ))}
          </div>
          <div className="cf-row">
            <label className="cf-check" style={{ fontSize: 12 }}>
              <input type="checkbox" checked={draft.isExtraCredit} onChange={(e) => setDraft({ ...draft, isExtraCredit: e.target.checked })} />
              Extra-credit task
            </label>
            <label className="cf-check" style={{ fontSize: 12 }}>
              <input type="checkbox" checked={draft.saveToLibrary} onChange={(e) => setDraft({ ...draft, saveToLibrary: e.target.checked })} />
              Also save to the Work Library
            </label>
            <button
              type="button"
              className="cf-btn cf-btn--primary"
              disabled={saving || !draft.title.trim() || !draft.methods.length}
              onClick={() => void create()}
            >
              {saving ? 'Adding…' : 'Add to sprint'}
            </button>
          </div>
          {otherClassrooms.length > 0 && (
            <div
              style={{
                borderTop: '1px solid rgba(201, 162, 39, 0.25)',
                paddingTop: 8,
                display: 'grid',
                gap: 6,
              }}
            >
              <div className="cf-stat-label">Copy to other classes</div>
              <div className="cf-sub" style={{ fontSize: 12 }}>
                Saves a Work Library copy for each selected class so those rooms can attach the same work.
                {draft.copyToClassIds.length > 0 && !draft.saveToLibrary
                  ? ' (Also saves a library entry for this class when copying.)'
                  : ''}
              </div>
              <div className="cf-row" style={{ flexWrap: 'wrap', gap: 8 }}>
                <button
                  type="button"
                  className="cf-btn cf-btn--ghost"
                  style={{ fontSize: 12 }}
                  onClick={() =>
                    setDraft((d) => ({
                      ...d,
                      copyToClassIds:
                        d.copyToClassIds.length === otherClassrooms.length
                          ? []
                          : otherClassrooms.map((c) => c.id),
                    }))
                  }
                >
                  {draft.copyToClassIds.length === otherClassrooms.length ? 'Clear all' : 'Select all'}
                </button>
              </div>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(160px, 1fr))',
                  gap: 4,
                  maxHeight: 140,
                  overflowY: 'auto',
                }}
              >
                {otherClassrooms.map((c) => (
                  <label key={c.id} className="cf-check" style={{ fontSize: 12 }}>
                    <input
                      type="checkbox"
                      checked={draft.copyToClassIds.includes(c.id)}
                      onChange={() => toggleCopyClass(c.id)}
                    />
                    {c.name}
                  </label>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default SprintWorkPicker;
