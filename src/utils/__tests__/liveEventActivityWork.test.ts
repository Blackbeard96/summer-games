import type { LiveEventActivityWork } from '../../types/inSessionStats';

/** Pure helper mirrored from loadLiveEventActivityWork Class Flow grouping. */
function groupClassFlowApprovals(
  rows: Array<{
    status?: string;
    assignmentId?: string;
    assignmentTitle?: string;
    playerId?: string;
    contributorIds?: string[];
  }>,
  rosterIds: string[]
): LiveEventActivityWork[] {
  const roster = new Set(rosterIds);
  const classFlow = new Map<string, { title: string; done: Set<string> }>();
  rows.forEach((data, i) => {
    if (data.status !== 'approved') return;
    const assignmentId = String(data.assignmentId || `row-${i}`);
    const entry = classFlow.get(assignmentId) || {
      title: String(data.assignmentTitle || 'Class Flow work'),
      done: new Set<string>(),
    };
    if (data.assignmentTitle) entry.title = String(data.assignmentTitle);
    const uids =
      Array.isArray(data.contributorIds) && data.contributorIds.length
        ? data.contributorIds
        : data.playerId
          ? [data.playerId]
          : [];
    uids.forEach((uid) => {
      if (uid && roster.has(uid)) entry.done.add(uid);
    });
    classFlow.set(assignmentId, entry);
  });
  return Array.from(classFlow.entries())
    .filter(([, e]) => e.done.size > 0)
    .map(([assignmentId, entry]) => ({
      id: `class_flow:${assignmentId}`,
      kind: 'class_flow' as const,
      title: entry.title,
      completedPlayerIds: Array.from(entry.done),
    }));
}

describe('liveEventActivityWork Class Flow grouping', () => {
  it('counts approved submissions per assignment and ignores non-roster players', () => {
    const activities = groupClassFlowApprovals(
      [
        { status: 'approved', assignmentId: 'a1', assignmentTitle: 'Holiday Card', playerId: 'p1' },
        { status: 'approved', assignmentId: 'a1', assignmentTitle: 'Holiday Card', playerId: 'p2' },
        { status: 'submitted', assignmentId: 'a1', assignmentTitle: 'Holiday Card', playerId: 'p3' },
        { status: 'approved', assignmentId: 'a2', assignmentTitle: 'Backgrounds', playerId: 'p1' },
        { status: 'approved', assignmentId: 'a2', assignmentTitle: 'Backgrounds', playerId: 'outsider' },
      ],
      ['p1', 'p2', 'p3']
    );
    expect(activities).toHaveLength(2);
    const card = activities.find((a) => a.id === 'class_flow:a1');
    const bg = activities.find((a) => a.id === 'class_flow:a2');
    expect(card?.completedPlayerIds.sort()).toEqual(['p1', 'p2']);
    expect(bg?.completedPlayerIds).toEqual(['p1']);
  });
});
