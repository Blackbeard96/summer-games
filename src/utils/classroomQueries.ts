/**
 * Firestore classroom queries that respect security rules.
 * Never use getDocs(collection('classrooms')) for students — rules only allow reads
 * for docs where the user is in `students`, so collection-wide queries fail.
 */

import { collection, doc, getDoc, getDocs, query, where } from 'firebase/firestore';
import type { DocumentData, DocumentSnapshot } from 'firebase/firestore';
import { db } from '../firebase';
import { canUserJoinLiveEvent } from './liveEventEligibility';

/**
 * Class IDs this student should see Live Event invites for.
 * Primary source: `classrooms.students` membership. Also merges `students`/`users`.classId
 * (and optional `classIds`) so players whose roster row is missing still get invites.
 */
export async function getClassroomIdsForEnrolledStudent(userId: string): Promise<string[]> {
  const ids: string[] = [];
  try {
    const snap = await getDocs(
      query(collection(db, 'classrooms'), where('students', 'array-contains', userId))
    );
    snap.docs.forEach((d) => ids.push(d.id));
  } catch (e) {
    console.warn('[classroomQueries] roster classroom query failed', e);
  }

  try {
    const [studentSnap, userSnap] = await Promise.all([
      getDoc(doc(db, 'students', userId)),
      getDoc(doc(db, 'users', userId)),
    ]);
    const studentData = studentSnap.exists() ? studentSnap.data() : {};
    const userData = userSnap.exists() ? userSnap.data() : {};
    const extras = [
      studentData.classId,
      userData.classId,
      ...(Array.isArray(studentData.classIds) ? studentData.classIds : []),
      ...(Array.isArray(userData.classIds) ? userData.classIds : []),
    ];
    for (const raw of extras) {
      if (typeof raw === 'string' && raw.trim()) ids.push(raw.trim());
    }
  } catch (e) {
    console.warn('[classroomQueries] profile classId fallback failed', e);
  }

  return Array.from(new Set(ids));
}

const LIVE_SESSION_STATUSES = ['active', 'live'] as const;

/** Pull session IDs from bell notifications so a missed class query still surfaces the invite. */
async function sessionIdsFromLiveEventNotifications(userId: string): Promise<string[]> {
  try {
    const snap = await getDocs(
      query(
        collection(db, 'students', userId, 'notifications'),
        where('type', '==', 'live_event')
      )
    );
    const ids: string[] = [];
    snap.docs.forEach((d) => {
      const data = d.data();
      if (data?.deleted === true) return;
      if (typeof data?.sessionId === 'string' && data.sessionId.trim()) ids.push(data.sessionId.trim());
    });
    return Array.from(new Set(ids)).slice(0, 20);
  } catch (e) {
    console.warn('[classroomQueries] live_event notification fallback failed', e);
    return [];
  }
}

/**
 * Fetch inSessionRooms docs for the given class IDs (one query per class — each result set
 * passes rules for enrolled students). Filter to active/live on the client.
 * Optional `userId` also checks Live Event bell notifications by session id.
 */
export async function getLiveSessionSnapshotsForClassIds(
  classIds: string[],
  statuses: readonly string[] = LIVE_SESSION_STATUSES,
  userId?: string | null
): Promise<DocumentSnapshot<DocumentData>[]> {
  const dedupedClassIds = Array.from(new Set(classIds.filter(Boolean)));
  const queryPromises: Array<Promise<any>> = [];
  queryPromises.push(getDocs(query(collection(db, 'inSessionRooms'), where('inviteAllClasses', '==', true))));
  queryPromises.push(
    ...dedupedClassIds.map((classId) =>
      getDocs(query(collection(db, 'inSessionRooms'), where('classId', '==', classId)))
    )
  );
  queryPromises.push(
    ...dedupedClassIds.map((classId) =>
      getDocs(query(collection(db, 'inSessionRooms'), where('classIds', 'array-contains', classId)))
    )
  );

  // One query shape being denied by rules (e.g. classIds array-contains) must not hide rooms found by the others.
  const settled = await Promise.allSettled(queryPromises);
  const failures = settled.filter((s): s is PromiseRejectedResult => s.status === 'rejected');
  if (failures.length === settled.length && failures.length > 0 && !userId) throw failures[0].reason;
  failures.forEach((f) => console.warn('[classroomQueries] live room query failed', f.reason));
  const docs = settled.flatMap((s) =>
    s.status === 'fulfilled' ? s.value.docs : []
  ) as DocumentSnapshot<DocumentData>[];
  const statusSet = new Set(statuses);
  const unique = new Map<string, DocumentSnapshot<DocumentData>>();
  for (const docSnap of docs) {
    const data = docSnap.data() || {};
    if (!statusSet.has(String(data.status || ''))) continue;
    if (!canUserJoinLiveEvent(dedupedClassIds, data)) continue;
    unique.set(docSnap.id, docSnap);
  }

  // Direct invites: if a Live Event notification named this session, show it while it's still live
  // even when classroom roster discovery missed the student.
  if (userId) {
    const notifiedIds = await sessionIdsFromLiveEventNotifications(userId);
    const missing = notifiedIds.filter((id) => !unique.has(id));
    const notifiedSnaps = await Promise.allSettled(missing.map((id) => getDoc(doc(db, 'inSessionRooms', id))));
    for (const result of notifiedSnaps) {
      if (result.status !== 'fulfilled') continue;
      const snap = result.value;
      if (!snap.exists()) continue;
      const data = snap.data() || {};
      if (!statusSet.has(String(data.status || ''))) continue;
      unique.set(snap.id, snap);
    }
  }

  return Array.from(unique.values());
}

export async function getVisibleLiveEventsForUser(
  userClassIds: string[],
  statuses: readonly string[] = LIVE_SESSION_STATUSES,
  userId?: string | null
): Promise<Array<{ id: string; data: DocumentData }>> {
  const docs = await getLiveSessionSnapshotsForClassIds(userClassIds, statuses, userId);
  return docs
    .filter((d) => d.exists())
    .map((d) => ({ id: d.id, data: d.data() as DocumentData }));
}
