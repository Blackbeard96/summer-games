/**
 * Class Flow metrics for Live Event History / Tracking reports.
 * Reads room sprint archive + submissions (+ live sprint snapshot).
 */

import { collection, getDocs } from 'firebase/firestore';
import { db } from '../firebase';
import type {
  LiveEventOverviewMetrics,
  LiveEventParticipantRecord,
} from '../types/liveEventHistory';
import { parseClassFlowSprint } from './liveEventSprintService';
import { parseSprintSummariesFromBattleLog } from './liveEventSessionActivitySummary';

export interface ClassFlowSprintHistoryRow {
  sprintId: string;
  title: string;
  status: string;
  workAssigned: number;
  workTitles: string[];
  approvedPlayerIds: string[];
  approvedPlayerNames: string[];
  submittedPlayerIds: string[];
  completed: boolean;
}

export interface ClassFlowHistoryMetrics {
  sprintsRun: number;
  sprintsCompleted: number;
  workAssigned: number;
  workApprovals: number;
  studentsApproved: number;
  approvedPlayerIds: string[];
  approvedPlayerNames: string[];
  sprints: ClassFlowSprintHistoryRow[];
  /** Per-player approved assignment counts (required work only when possible). */
  approvalsByPlayer: Record<string, { name: string; approved: number; assigned: number }>;
}

type RawSubmission = {
  id: string;
  sprintId: string;
  assignmentId: string;
  assignmentTitle: string;
  playerId: string;
  playerName: string;
  status: string;
  isExtraCredit?: boolean;
  contributorIds?: string[];
};

type RawSprint = {
  sprintId: string;
  title: string;
  status: string;
  assignments: Array<{ assignmentId?: string; title?: string; isExtraCredit?: boolean; points?: number }>;
  markedCompleteUids?: string[];
  rewardsGrantedUids?: string[];
};

function nameMapFromPlayers(room: Record<string, unknown>): Map<string, string> {
  const map = new Map<string, string>();
  const players = Array.isArray(room.players) ? room.players : [];
  for (const p of players) {
    if (!p || typeof p !== 'object') continue;
    const uid = String((p as { userId?: string }).userId || '');
    const name = String((p as { displayName?: string }).displayName || '').trim();
    if (uid && name) map.set(uid, name);
  }
  return map;
}

function requiredAssignments(sprint: RawSprint) {
  const list = Array.isArray(sprint.assignments) ? sprint.assignments : [];
  const required = list.filter((a) => !a?.isExtraCredit);
  return required.length ? required : list;
}

/** Pure aggregator — used by archive + unit tests. */
export function computeClassFlowHistoryMetrics(args: {
  sprints: RawSprint[];
  submissions: RawSubmission[];
  nameById?: Map<string, string>;
  /** Battle-log fallback when archive is thin. */
  battleLogSprintTitlesCompleted?: string[];
}): ClassFlowHistoryMetrics {
  const nameById = args.nameById || new Map<string, string>();
  const bySprint = new Map<string, RawSprint>();
  for (const s of args.sprints) {
    if (!s.sprintId) continue;
    bySprint.set(s.sprintId, s);
  }

  // Ensure submission-only sprints still appear
  for (const sub of args.submissions) {
    if (!sub.sprintId || bySprint.has(sub.sprintId)) continue;
    bySprint.set(sub.sprintId, {
      sprintId: sub.sprintId,
      title: sub.assignmentTitle || 'Sprint',
      status: 'closed',
      assignments: [{ assignmentId: sub.assignmentId, title: sub.assignmentTitle }],
    });
  }

  const approvalsByPlayer: ClassFlowHistoryMetrics['approvalsByPlayer'] = {};
  const globalApprovedIds = new Set<string>();
  const globalApprovedNames = new Set<string>();
  let workApprovals = 0;

  const rows: ClassFlowSprintHistoryRow[] = Array.from(bySprint.values()).map((sprint) => {
    const assigns = requiredAssignments(sprint);
    const workAssigned = assigns.length;
    const workTitles = assigns.map((a) => String(a.title || a.assignmentId || 'Work')).filter(Boolean);
    const sprintSubs = args.submissions.filter((s) => s.sprintId === sprint.sprintId);
    const approvedSubs = sprintSubs.filter((s) => s.status === 'approved');
    const submittedIds = new Set<string>();
    const approvedIds = new Set<string>();
    const approvedNames: string[] = [];

    for (const s of sprintSubs) {
      const uids =
        Array.isArray(s.contributorIds) && s.contributorIds.length
          ? s.contributorIds
          : s.playerId
            ? [s.playerId]
            : [];
      uids.forEach((uid) => {
        if (uid) submittedIds.add(uid);
      });
    }

    for (const s of approvedSubs) {
      workApprovals += 1;
      const uids =
        Array.isArray(s.contributorIds) && s.contributorIds.length
          ? s.contributorIds
          : s.playerId
            ? [s.playerId]
            : [];
      uids.forEach((uid) => {
        if (!uid) return;
        approvedIds.add(uid);
        globalApprovedIds.add(uid);
        const nm = nameById.get(uid) || s.playerName || uid;
        if (!approvedNames.includes(nm)) approvedNames.push(nm);
        globalApprovedNames.add(nm);
        const cur = approvalsByPlayer[uid] || { name: nm, approved: 0, assigned: 0 };
        cur.approved += 1;
        cur.name = nm;
        approvalsByPlayer[uid] = cur;
      });
    }

    // Rewards / mark-complete also count as “completed sprint” people
    for (const uid of [...(sprint.rewardsGrantedUids || []), ...(sprint.markedCompleteUids || [])]) {
      if (!uid) continue;
      approvedIds.add(uid);
      globalApprovedIds.add(uid);
      const nm = nameById.get(uid) || uid;
      if (!approvedNames.includes(nm)) approvedNames.push(nm);
      globalApprovedNames.add(nm);
      if (!approvalsByPlayer[uid]) {
        approvalsByPlayer[uid] = { name: nm, approved: Math.max(1, workAssigned || 1), assigned: workAssigned };
      }
    }

    const status = String(sprint.status || '');
    const completed =
      status === 'closed' ||
      status === 'finalized' ||
      (sprint.rewardsGrantedUids || []).length > 0 ||
      (sprint.markedCompleteUids || []).length > 0 ||
      (args.battleLogSprintTitlesCompleted || []).includes(sprint.title);

    // Fill assigned counts for players we saw
    Object.keys(approvalsByPlayer).forEach((uid) => {
      if (approvedIds.has(uid) || submittedIds.has(uid)) {
        approvalsByPlayer[uid].assigned = Math.max(approvalsByPlayer[uid].assigned, workAssigned);
      }
    });

    return {
      sprintId: sprint.sprintId,
      title: sprint.title || 'Sprint',
      status,
      workAssigned,
      workTitles,
      approvedPlayerIds: Array.from(approvedIds),
      approvedPlayerNames: approvedNames.sort((a, b) => a.localeCompare(b)),
      submittedPlayerIds: Array.from(submittedIds),
      completed,
    };
  });

  rows.sort((a, b) => a.title.localeCompare(b.title));

  const workAssigned = rows.reduce((n, r) => n + r.workAssigned, 0);
  const sprintsCompleted = rows.filter((r) => r.completed).length;

  return {
    sprintsRun: rows.length,
    sprintsCompleted,
    workAssigned,
    workApprovals,
    studentsApproved: globalApprovedIds.size,
    approvedPlayerIds: Array.from(globalApprovedIds),
    approvedPlayerNames: Array.from(globalApprovedNames).sort((a, b) => a.localeCompare(b)),
    sprints: rows,
    approvalsByPlayer,
  };
}

export async function loadClassFlowHistoryMetrics(
  sessionId: string,
  room: Record<string, unknown>
): Promise<ClassFlowHistoryMetrics | null> {
  const nameById = nameMapFromPlayers(room);
  const sprints: RawSprint[] = [];
  const submissions: RawSubmission[] = [];

  try {
    const sprintSnap = await getDocs(collection(db, 'inSessionRooms', sessionId, 'cfSprints'));
    sprintSnap.docs.forEach((d) => {
      const data = d.data() as Record<string, unknown>;
      sprints.push({
        sprintId: d.id,
        title: String(data.title || d.id),
        status: String(data.status || 'closed'),
        assignments: Array.isArray(data.assignments) ? (data.assignments as RawSprint['assignments']) : [],
        markedCompleteUids: Array.isArray(data.markedCompleteUids)
          ? (data.markedCompleteUids as string[])
          : undefined,
        rewardsGrantedUids: Array.isArray(data.rewardsGrantedUids)
          ? (data.rewardsGrantedUids as string[])
          : undefined,
      });
    });
  } catch (e) {
    console.warn('[classFlowHistory] cfSprints', e);
  }

  const live = parseClassFlowSprint(room.classFlowSprint);
  if (live) {
    const idx = sprints.findIndex((s) => s.sprintId === live.id);
    const liveRow: RawSprint = {
      sprintId: live.id,
      title: live.title,
      status: live.status,
      assignments: Array.isArray(live.assignments)
        ? live.assignments.map((a) => ({
            assignmentId: a.assignmentId,
            title: a.title,
            isExtraCredit: a.isExtraCredit,
            points: a.points,
          }))
        : [],
      markedCompleteUids: live.markedCompleteUids || [],
      rewardsGrantedUids: live.rewardsGrantedUids || [],
    };
    if (idx >= 0) sprints[idx] = { ...sprints[idx], ...liveRow, assignments: liveRow.assignments.length ? liveRow.assignments : sprints[idx].assignments };
    else sprints.push(liveRow);
  }

  try {
    const subSnap = await getDocs(collection(db, 'inSessionRooms', sessionId, 'cfSubmissions'));
    subSnap.docs.forEach((d) => {
      const data = d.data() as Record<string, unknown>;
      submissions.push({
        id: d.id,
        sprintId: String(data.sprintId || ''),
        assignmentId: String(data.assignmentId || ''),
        assignmentTitle: String(data.assignmentTitle || ''),
        playerId: String(data.playerId || ''),
        playerName: String(data.playerName || 'Player'),
        status: String(data.status || ''),
        isExtraCredit: data.isExtraCredit === true,
        contributorIds: Array.isArray(data.contributorIds)
          ? (data.contributorIds as string[]).map(String)
          : undefined,
      });
      if (data.playerId && data.playerName) {
        nameById.set(String(data.playerId), String(data.playerName));
      }
    });
  } catch (e) {
    console.warn('[classFlowHistory] cfSubmissions', e);
  }

  const logLines = Array.isArray(room.battleLog)
    ? (room.battleLog as string[]).filter((x) => typeof x === 'string')
    : [];
  const fromLog = parseSprintSummariesFromBattleLog(logLines);
  const battleLogSprintTitlesCompleted = fromLog
    .filter((s) => s.sprintWindowClosed || (s.completedPlayerNames || []).length > 0 || (s.bulkCompletionsAnnounced || 0) > 0)
    .map((s) => s.title);

  // If archive empty but battle log has sprints, synthesize rows from the log
  if (sprints.length === 0 && fromLog.length > 0) {
    fromLog.forEach((s, i) => {
      sprints.push({
        sprintId: `log_${i}_${s.title}`,
        title: s.title,
        status: s.sprintWindowClosed ? 'closed' : 'live',
        assignments: [{ title: s.title }],
        rewardsGrantedUids: [],
        markedCompleteUids: [],
      });
      (s.completedPlayerNames || []).forEach((name) => {
        // Resolve uid if possible
        let uid = '';
        nameById.forEach((n, id) => {
          if (n === name) uid = id;
        });
        if (!uid) uid = `name:${name}`;
        if (!nameById.has(uid)) nameById.set(uid, name);
        submissions.push({
          id: `log_${uid}_${i}`,
          sprintId: `log_${i}_${s.title}`,
          assignmentId: 'goal',
          assignmentTitle: s.title,
          playerId: uid,
          playerName: name,
          status: 'approved',
        });
      });
    });
  }

  if (sprints.length === 0 && submissions.length === 0) return null;

  return computeClassFlowHistoryMetrics({
    sprints,
    submissions,
    nameById,
    battleLogSprintTitlesCompleted,
  });
}

export function applyClassFlowMetricsToOverview(
  overview: LiveEventOverviewMetrics,
  metrics: ClassFlowHistoryMetrics
): LiveEventOverviewMetrics {
  return {
    ...overview,
    classFlowSprintsRun: metrics.sprintsRun,
    classFlowSprintsCompleted: metrics.sprintsCompleted,
    classFlowWorkAssigned: metrics.workAssigned,
    classFlowWorkApprovals: metrics.workApprovals,
    classFlowStudentsApproved: metrics.studentsApproved,
    classFlowApprovedPlayerNames: metrics.approvedPlayerNames,
  };
}

export function applyClassFlowMetricsToParticipants(
  participants: LiveEventParticipantRecord[],
  metrics: ClassFlowHistoryMetrics
): LiveEventParticipantRecord[] {
  const byId = metrics.approvalsByPlayer;
  const approvedSet = new Set(metrics.approvedPlayerIds);
  const assignedTotal = metrics.workAssigned;

  return participants.map((p) => {
    const row = byId[p.userId];
    const approved = row?.approved || 0;
    const wasApproved = approvedSet.has(p.userId) || approved > 0;
    if (!wasApproved && !row) return p;
    return {
      ...p,
      classFlowWorkAssigned: row?.assigned ?? assignedTotal,
      classFlowWorkApproved: approved || (wasApproved ? 1 : 0),
      classFlowApproved: wasApproved,
      classFlowSprintsCompleted: wasApproved ? Math.max(1, metrics.sprintsCompleted || 1) : 0,
    };
  });
}
