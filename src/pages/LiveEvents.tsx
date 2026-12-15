import React, { useState, useEffect, useMemo } from 'react';
import { useAuth } from '../context/AuthContext';
import { useNavigate } from 'react-router-dom';
import { doc, getDoc, Timestamp } from 'firebase/firestore';
import { db } from '../firebase';
import { canHostSession, isGlobalHost, joinSession } from '../utils/inSessionService';
import { getClassroomIdsForEnrolledStudent, getVisibleLiveEventsForUser } from '../utils/classroomQueries';
import {
  canUserJoinLiveEvent,
  normalizeLiveEventEligibility,
  resolvePlayerClassIdForLiveEvent,
} from '../utils/liveEventEligibility';
import { battleEnergyDisplayLabel, inferEnergyTypeForLiveEvent } from '../constants/energyTypes';
import { isUserAdmin } from '../utils/roleManagement';

interface LiveEvent {
  id: string;
  classId: string | null;
  classIds?: string[];
  inviteAllClasses?: boolean;
  eventType?: 'live_event' | 'universal_event';
  className: string;
  status: 'open' | 'active' | 'closed' | 'live' | 'ended';
  hostUid: string;
  /** Season 1 live mode — absent on legacy rooms (treat as quiz). */
  liveEventMode?: string;
  goalLinkingEnabled?: boolean;
  energyType?: string;
  energyTypeAwarded?: string;
  neutralFlowEnergyType?: string;
  players: Array<{
    userId: string;
    displayName: string;
    photoURL?: string;
    level: number;
    powerPoints: number;
  }>;
  createdAt: Timestamp | Date | null;
  startedAt: Timestamp | Date | null;
  endedAt?: Timestamp | Date | null;
}

function liveEventMatchesSearch(event: LiveEvent, q: string): boolean {
  const needle = q.trim().toLowerCase();
  if (!needle) return true;
  if (event.className.toLowerCase().includes(needle)) return true;
  return event.players.some((p) => {
    const name = (p.displayName || '').toLowerCase();
    const uid = (p.userId || '').toLowerCase();
    return name.includes(needle) || uid.includes(needle);
  });
}

function matchingPlayersInEvent(event: LiveEvent, q: string): LiveEvent['players'] {
  const needle = q.trim().toLowerCase();
  if (!needle) return [];
  return event.players.filter((p) => {
    const name = (p.displayName || '').toLowerCase();
    const uid = (p.userId || '').toLowerCase();
    return name.includes(needle) || uid.includes(needle);
  });
}

const LiveEvents: React.FC = () => {
  const { currentUser } = useAuth();
  const navigate = useNavigate();
  const [liveEvents, setLiveEvents] = useState<LiveEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [userClassrooms, setUserClassrooms] = useState<string[]>([]);
  const [joiningEventId, setJoiningEventId] = useState<string | null>(null);
  const [playerSearch, setPlayerSearch] = useState('');
  const [canLaunchModes, setCanLaunchModes] = useState(false);
  const [hostCheckDone, setHostCheckDone] = useState(false);

  // Get user's classrooms + whether they can host / launch modes
  useEffect(() => {
    const fetchUserClassrooms = async () => {
      if (!currentUser) {
        setHostCheckDone(true);
        return;
      }

      try {
        const userClassIds = await getClassroomIdsForEnrolledStudent(currentUser.uid);
        setUserClassrooms(userClassIds);
        const admin = await isUserAdmin(currentUser.uid, currentUser.email);
        const global = isGlobalHost(currentUser.uid, currentUser.email || undefined, currentUser.displayName || undefined);
        let classHost = false;
        if (!admin && !global && userClassIds[0]) {
          classHost = await canHostSession(
            currentUser.uid,
            userClassIds[0],
            currentUser.email || undefined,
            currentUser.displayName || undefined
          );
        }
        setCanLaunchModes(admin || global || classHost);
      } catch (error) {
        console.error('Error fetching user classrooms:', error);
      } finally {
        setHostCheckDone(true);
      }
    };

    fetchUserClassrooms();
  }, [currentUser]);

  // Discover live events for enrolled classes AND sessions this user hosts
  useEffect(() => {
    if (!currentUser) {
      setLoading(false);
      return;
    }

    setLoading(true);
    
    const DEBUG_EVENTS = process.env.REACT_APP_DEBUG_LIVE_EVENTS === 'true' || 
                         process.env.REACT_APP_DEBUG === 'true';
    
    if (DEBUG_EVENTS) {
      console.log('🔵 EVENT DISCOVERY: Querying for events', {
        userClassrooms,
        userClassroomsCount: userClassrooms.length
      });
    }
    
    let cancelled = false;
    let pollTimer: ReturnType<typeof setInterval> | null = null;

    const runFetch = async () => {
      try {
        const { collection, getDocs, query, where } = await import('firebase/firestore');
        const rows = await getVisibleLiveEventsForUser(userClassrooms, ['open', 'active', 'live'], currentUser.uid);
        const byId = new Map(rows.map((r) => [r.id, r]));

        // Hosts may not be enrolled in the class — still show rooms they host / teach
        try {
          const hostSnap = await getDocs(
            query(collection(db, 'inSessionRooms'), where('hostUid', '==', currentUser.uid))
          );
          const teacherSnap = await getDocs(
            query(collection(db, 'inSessionRooms'), where('teacherId', '==', currentUser.uid))
          );
          for (const docSnap of [...hostSnap.docs, ...teacherSnap.docs]) {
            const data = docSnap.data();
            const status = String(data.status || '');
            if (status !== 'open' && status !== 'active' && status !== 'live') continue;
            byId.set(docSnap.id, { id: docSnap.id, data });
          }
        } catch (hostQueryErr) {
          console.warn('[LiveEvents] Hosted-session discovery failed', hostQueryErr);
        }

        if (cancelled) return;
        const nextEvents: LiveEvent[] = Array.from(byId.values()).map(({ id, data }) => ({
          id,
          classId: data.classId ?? null,
          classIds: Array.isArray(data.classIds) ? data.classIds : undefined,
          inviteAllClasses: data.inviteAllClasses === true,
          eventType: data.eventType,
          className: data.className || `Class ${data.classId || 'Event'}`,
          status: data.status,
          hostUid: data.hostUid || data.teacherId,
          liveEventMode: data.liveEventMode,
          goalLinkingEnabled: data.goalLinkingEnabled,
          energyType: data.energyType,
          energyTypeAwarded: data.energyTypeAwarded,
          neutralFlowEnergyType: data.neutralFlowEnergyType,
          players: data.players || [],
          createdAt: data.createdAt,
          startedAt: data.startedAt,
          endedAt: data.endedAt,
        }));

        nextEvents.sort((a, b) => {
          const aTime =
            a.startedAt instanceof Timestamp ? a.startedAt.toMillis() : a.startedAt instanceof Date ? a.startedAt.getTime() : 0;
          const bTime =
            b.startedAt instanceof Timestamp ? b.startedAt.toMillis() : b.startedAt instanceof Date ? b.startedAt.getTime() : 0;
          return bTime - aTime;
        });

        if (DEBUG_EVENTS) {
          console.log('✅ EVENT DISCOVERY: Found events', {
            count: nextEvents.length,
            events: nextEvents.map((e) => ({ id: e.id, className: e.className, status: e.status })),
          });
        }

        setLiveEvents(nextEvents);
      } catch (error) {
        console.error('❌ EVENT DISCOVERY ERROR:', error);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    runFetch();
    pollTimer = setInterval(runFetch, 3000);

    return () => {
      cancelled = true;
      if (pollTimer) clearInterval(pollTimer);
    };
  }, [currentUser, userClassrooms]);

  const handleJoinEvent = async (
    event: LiveEvent,
    participationMode: 'online' | 'offline' = 'online'
  ) => {
    if (!currentUser || joiningEventId) return;

    setJoiningEventId(event.id);

    try {
      // Get user data
      const studentDoc = await getDoc(doc(db, 'students', currentUser.uid));
      const userDoc = await getDoc(doc(db, 'users', currentUser.uid));

      const studentData = studentDoc.exists() ? studentDoc.data() : {};
      const userData = userDoc.exists() ? userDoc.data() : {};

      // Ensure displayName is always a valid string
      const displayName = userData.displayName || studentData.displayName || currentUser.displayName || 'Unknown Player';
      if (!displayName || typeof displayName !== 'string' || displayName.trim() === '') {
        throw new Error('Invalid player name. Please update your profile.');
      }

      const isHostOfEvent =
        event.hostUid === currentUser.uid ||
        (event as { teacherId?: string }).teacherId === currentUser.uid;

      const newPlayer = {
        userId: currentUser.uid,
        displayName: displayName.trim(),
        classId: isHostOfEvent
          ? null
          : resolvePlayerClassIdForLiveEvent(
              userClassrooms,
              event,
              studentData.classId || studentData.class || null
            ),
        photoURL: userData.photoURL || studentData.photoURL || currentUser.photoURL,
        level: studentData.level || 1,
        powerPoints: studentData.powerPoints || 0,
        participationCount: 0,
        movesEarned: isHostOfEvent ? 5 : 0,
        ...(isHostOfEvent ? { isTeacher: true } : {}),
      };

      // Validate player data before attempting join
      if (!newPlayer.userId || typeof newPlayer.userId !== 'string') {
        throw new Error('Invalid user ID. Please log in again.');
      }

      console.log('[LiveEvents] Attempting to join session:', {
        sessionId: event.id,
        playerId: newPlayer.userId,
        playerName: newPlayer.displayName,
        eventStatus: event.status,
        eventClassId: event.classId,
        playerLevel: newPlayer.level,
        playerPP: newPlayer.powerPoints
      });

      if (!isHostOfEvent && !canUserJoinLiveEvent(userClassrooms, event)) {
        alert('You are not invited to this live event.');
        return;
      }

      const result = await joinSession(event.id, newPlayer, { participationMode });

      if (result.success) {
        console.log('[LiveEvents] Successfully joined session:', event.id);
        navigate(`/live-events/${event.id}`);
      } else {
        console.error('[LiveEvents] Failed to join session:', {
          sessionId: event.id,
          error: result.error,
          playerId: newPlayer.userId
        });
        const errorMessage = result.error || 'The event may be full or no longer active.';
        alert(`Failed to join live event: ${errorMessage}`);
      }
    } catch (error: any) {
      console.error('[LiveEvents] Error joining live event:', error);
      const errorMessage = error?.message || 'An unexpected error occurred. Please try again.';
      alert(`Failed to join live event: ${errorMessage}`);
    } finally {
      setJoiningEventId(null);
    }
  };

  const isUserInEvent = (event: LiveEvent): boolean => {
    if (!currentUser) return false;
    return event.players.some(p => p.userId === currentUser.uid);
  };

  const getStatusLabel = (status: string): string => {
    switch (status) {
      case 'open':
      case 'active':
      case 'live':
        return 'Live';
      case 'closed':
        return 'Ending';
      case 'ended':
        return 'Ended';
      default:
        return 'Unknown';
    }
  };

  const getStatusColor = (status: string): string => {
    switch (status) {
      case 'open':
      case 'active':
      case 'live':
        return '#10b981'; // green
      case 'closed':
        return '#f59e0b'; // amber
      case 'ended':
        return '#6b7280'; // gray
      default:
        return '#9ca3af';
    }
  };

  const formatSeason1Mode = (event: LiveEvent): string => {
    if (!event.liveEventMode) return 'Classic session';
    const m = event.liveEventMode.replace(/_/g, ' ');
    const battle = inferEnergyTypeForLiveEvent({
      energyType: event.energyType,
      liveEventMode: event.liveEventMode,
      energyTypeAwarded: event.energyTypeAwarded as import('../types/season1').EnergyType | undefined,
      neutralFlowEnergyType: event.neutralFlowEnergyType as import('../types/season1').EnergyType | undefined,
    });
    const en = ` · ${battleEnergyDisplayLabel(battle)}`;
    const g = event.goalLinkingEnabled === false ? '' : ' · goals on';
    return `Mode: ${m}${en}${g}`;
  };

  const formatEventAudience = (event: LiveEvent): string => {
    const normalized = normalizeLiveEventEligibility(event);
    if (normalized.inviteAllClasses) return 'Audience: All classes';
    if (normalized.eventType === 'universal_event') {
      return `Audience: ${normalized.classIds.length} classes`;
    }
    return 'Audience: Single class';
  };

  const filteredLiveEvents = useMemo(() => {
    const trimmed = playerSearch.trim();
    if (!trimmed) return liveEvents;
    const matched = liveEvents.filter((e) => liveEventMatchesSearch(e, trimmed));
    const activeInRoom = currentUser
      ? liveEvents.find((e) => e.players.some((p) => p.userId === currentUser.uid))
      : undefined;
    if (activeInRoom && !matched.some((e) => e.id === activeInRoom.id)) {
      return [activeInRoom, ...matched];
    }
    return matched;
  }, [liveEvents, playerSearch, currentUser]);

  if (loading || !hostCheckDone) {
    return (
      <div style={{ padding: '2rem', textAlign: 'center' }}>
        <div>Loading Live Events...</div>
      </div>
    );
  }

  if (userClassrooms.length === 0 && !canLaunchModes) {
    return (
      <div style={{ padding: '2rem', maxWidth: '800px', margin: '0 auto', textAlign: 'center' }}>
        <div style={{
          background: 'white',
          border: '2px solid #e5e7eb',
          borderRadius: '1rem',
          padding: '2rem'
        }}>
          <h2 style={{ marginBottom: '1rem' }}>No Class Assigned</h2>
          <p style={{ color: '#6b7280', marginBottom: '1rem' }}>
            You need to be assigned to a class to access Live Events.
          </p>
          <p style={{ color: '#6b7280' }}>
            Please contact your teacher or administrator to be added to a class.
          </p>
        </div>
      </div>
    );
  }

  // Separate events: user's active event first, then others (respects search filter)
  const userActiveEvent = filteredLiveEvents.find((e) => isUserInEvent(e));
  const otherEvents = filteredLiveEvents.filter((e) => !isUserInEvent(e));
  const searchTrimmed = playerSearch.trim();
  const activePlayerMatches =
    userActiveEvent && searchTrimmed ? matchingPlayersInEvent(userActiveEvent, searchTrimmed) : [];

  return (
    <div style={{ padding: '2rem', maxWidth: '1200px', margin: '0 auto' }}>
      {/* Header */}
      <div style={{
        background: 'linear-gradient(135deg, #8b5cf6 0%, #7c3aed 100%)',
        color: 'white',
        padding: '2rem',
        borderRadius: '1rem',
        marginBottom: '2rem',
        textAlign: 'center'
      }}>
        <h1 style={{ fontSize: '2.5rem', marginBottom: '0.5rem' }}>📚 Live Events</h1>
        <p style={{ fontSize: '1.1rem', opacity: 0.9 }}>
          Join active classroom battles and compete with your classmates!
        </p>
      </div>

      {canLaunchModes && (
        <div
          className="mst-light-surface"
          style={{
            marginBottom: '1.5rem',
            background: 'linear-gradient(135deg, #f8fafc 0%, #eef2ff 100%)',
            border: '2px solid #818cf8',
            borderRadius: '1rem',
            padding: '1.25rem 1.5rem',
            color: '#0f172a',
            boxShadow: '0 4px 14px rgba(79, 70, 229, 0.12)',
          }}
        >
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '1rem',
            }}
          >
            <div style={{ flex: '1 1 240px', minWidth: 0 }}>
              <h2 style={{ margin: '0 0 0.35rem', fontSize: '1.25rem', fontWeight: 800, color: '#312e81' }}>
                Launch Live Event Modes
              </h2>
              <p style={{ margin: 0, fontSize: '0.9rem', color: '#334155', lineHeight: 1.45 }}>
                Create a room and pick <strong>Class Flow</strong>, <strong>Quiz</strong>,{' '}
                <strong>Battle Royale</strong>, <strong>Exam</strong>, <strong>Reflection</strong>, or{' '}
                <strong>Goal setting</strong>. Inside an active room you can also open Modes from the host toolbar.
              </p>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.65rem' }}>
              <button
                type="button"
                onClick={() => navigate('/in-session/create')}
                style={{
                  background: 'linear-gradient(135deg, #4f46e5 0%, #7c3aed 100%)',
                  color: 'white',
                  border: 'none',
                  borderRadius: '0.65rem',
                  padding: '0.85rem 1.35rem',
                  fontSize: '0.95rem',
                  fontWeight: 800,
                  cursor: 'pointer',
                  boxShadow: '0 2px 8px rgba(79, 70, 229, 0.35)',
                }}
              >
                📋 Create with Modes
              </button>
              {userActiveEvent && (
                <button
                  type="button"
                  onClick={() => navigate(`/live-events/${userActiveEvent.id}`)}
                  style={{
                    background: 'white',
                    color: '#4338ca',
                    border: '2px solid #818cf8',
                    borderRadius: '0.65rem',
                    padding: '0.85rem 1.15rem',
                    fontSize: '0.9rem',
                    fontWeight: 700,
                    cursor: 'pointer',
                  }}
                >
                  Open active room → Modes
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Search: filter by player name, user id, or class name */}
      <div
        style={{
          marginBottom: '1.5rem',
          background: 'white',
          border: '1px solid #e5e7eb',
          borderRadius: '0.75rem',
          padding: '1rem 1.25rem',
          boxShadow: '0 1px 3px rgba(0,0,0,0.06)',
        }}
      >
        <label
          htmlFor="live-events-player-search"
          style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, color: '#475569', marginBottom: '0.35rem' }}
        >
          Find event or player
        </label>
        <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
          <input
            id="live-events-player-search"
            type="search"
            value={playerSearch}
            onChange={(e) => setPlayerSearch(e.target.value)}
            placeholder="Type a player name, ID, or class…"
            autoComplete="off"
            style={{
              flex: '1 1 220px',
              minWidth: 0,
              padding: '0.6rem 0.85rem',
              fontSize: '1rem',
              border: '1px solid #cbd5e1',
              borderRadius: '0.5rem',
              outline: 'none',
            }}
          />
          {searchTrimmed ? (
            <button
              type="button"
              onClick={() => setPlayerSearch('')}
              style={{
                padding: '0.55rem 1rem',
                fontSize: '0.875rem',
                fontWeight: 600,
                color: '#64748b',
                background: '#f1f5f9',
                border: '1px solid #e2e8f0',
                borderRadius: '0.5rem',
                cursor: 'pointer',
              }}
            >
              Clear
            </button>
          ) : null}
        </div>
        {searchTrimmed ? (
          <p style={{ margin: '0.55rem 0 0', fontSize: '0.8rem', color: '#64748b' }}>
            Showing {filteredLiveEvents.length} of {liveEvents.length} event
            {liveEvents.length !== 1 ? 's' : ''} matching &quot;{searchTrimmed}&quot;
          </p>
        ) : null}
      </div>

      {/* User's Active Event (if any) */}
      {userActiveEvent && (
        <div style={{ marginBottom: '2rem' }}>
          <h2 style={{ fontSize: '1.5rem', marginBottom: '1rem', color: '#1f2937' }}>
            🎮 Your Active Event
          </h2>
          <div style={{
            background: 'white',
            border: '2px solid #8b5cf6',
            borderRadius: '1rem',
            padding: '1.5rem',
            boxShadow: '0 4px 6px rgba(139, 92, 246, 0.1)'
          }}>
            <div style={{ marginBottom: '1rem' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.5rem' }}>
                <h3 style={{ margin: 0, fontSize: '1.25rem', fontWeight: '600' }}>
                  {userActiveEvent.className}
                </h3>
                <span style={{
                  padding: '0.25rem 0.75rem',
                  borderRadius: '0.5rem',
                  fontSize: '0.875rem',
                  fontWeight: '500',
                  backgroundColor: getStatusColor(userActiveEvent.status) + '20',
                  color: getStatusColor(userActiveEvent.status)
                }}>
                  {getStatusLabel(userActiveEvent.status)}
                </span>
              </div>
              <div style={{ color: '#6b7280', fontSize: '0.875rem' }}>
                {userActiveEvent.players.length} player{userActiveEvent.players.length !== 1 ? 's' : ''} joined
              </div>
              {searchTrimmed ? (
                <div style={{ marginTop: '0.55rem', fontSize: '0.78rem', color: '#334155' }}>
                  {activePlayerMatches.length > 0 ? (
                    <>
                      <strong style={{ color: '#0f172a' }}>Matches:</strong>{' '}
                      {activePlayerMatches
                        .slice(0, 8)
                        .map((p) => p.displayName || p.userId)
                        .join(', ')}
                      {activePlayerMatches.length > 8 ? ` +${activePlayerMatches.length - 8} more` : ''}
                    </>
                  ) : (
                    <span style={{ color: '#64748b' }}>Matched by class name — open event to see roster.</span>
                  )}
                </div>
              ) : null}
              <div style={{ color: '#7c3aed', fontSize: '0.8rem', marginTop: 6 }}>{formatSeason1Mode(userActiveEvent)}</div>
              <div style={{ color: '#6b7280', fontSize: '0.78rem', marginTop: 4 }}>{formatEventAudience(userActiveEvent)}</div>
            </div>
            <button
              onClick={() => navigate(`/live-events/${userActiveEvent.id}`)}
              disabled={joiningEventId === userActiveEvent.id}
              style={{
                background: 'linear-gradient(135deg, #3b82f6 0%, #2563eb 100%)',
                color: 'white',
                border: 'none',
                borderRadius: '0.5rem',
                padding: '0.75rem 1.5rem',
                fontSize: '1rem',
                fontWeight: 'bold',
                cursor: 'pointer',
                width: '100%',
                opacity: joiningEventId === userActiveEvent.id ? 0.6 : 1
              }}
            >
              {joiningEventId === userActiveEvent.id ? 'Joining...' : '🎮 Rejoin Live Event'}
            </button>
          </div>
        </div>
      )}

      {/* All Active Events */}
      {liveEvents.length > 0 ? (
        filteredLiveEvents.length === 0 ? (
          <div
            style={{
              background: 'white',
              border: '2px solid #e5e7eb',
              borderRadius: '1rem',
              padding: '2rem',
              textAlign: 'center',
            }}
          >
            <h2 style={{ marginBottom: '0.75rem', color: '#1f2937' }}>No matching events</h2>
            <p style={{ color: '#6b7280', marginBottom: '1rem' }}>
              No class or joined player matches &quot;{searchTrimmed}&quot;. Try another name or clear the search.
            </p>
            <button
              type="button"
              onClick={() => setPlayerSearch('')}
              style={{
                padding: '0.6rem 1.25rem',
                fontWeight: 600,
                color: 'white',
                background: 'linear-gradient(135deg, #8b5cf6 0%, #7c3aed 100%)',
                border: 'none',
                borderRadius: '0.5rem',
                cursor: 'pointer',
              }}
            >
              Clear search
            </button>
          </div>
        ) : (
        <div>
          <h2 style={{ fontSize: '1.5rem', marginBottom: '1rem', color: '#1f2937' }}>
            {userActiveEvent ? 'Other Active Events' : 'Active Events'}
          </h2>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))', gap: '1.5rem' }}>
            {otherEvents.map((event) => {
              const isJoined = isUserInEvent(event);
              const rowMatches = searchTrimmed ? matchingPlayersInEvent(event, searchTrimmed) : [];
              return (
                <div
                  key={event.id}
                  style={{
                    background: 'white',
                    border: `2px solid ${isJoined ? '#8b5cf6' : '#e5e7eb'}`,
                    borderRadius: '1rem',
                    padding: '1.5rem',
                    boxShadow: '0 2px 4px rgba(0, 0, 0, 0.1)'
                  }}
                >
                  <div style={{ marginBottom: '1rem' }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.5rem' }}>
                      <h3 style={{ margin: 0, fontSize: '1.125rem', fontWeight: '600' }}>
                        {event.className}
                      </h3>
                      <span style={{
                        padding: '0.25rem 0.75rem',
                        borderRadius: '0.5rem',
                        fontSize: '0.75rem',
                        fontWeight: '500',
                        backgroundColor: getStatusColor(event.status) + '20',
                        color: getStatusColor(event.status)
                      }}>
                        {getStatusLabel(event.status)}
                      </span>
                    </div>
                    <div style={{ color: '#6b7280', fontSize: '0.875rem' }}>
                      {event.players.length} player{event.players.length !== 1 ? 's' : ''} joined
                    </div>
                    {searchTrimmed ? (
                      <div style={{ marginTop: '0.45rem', fontSize: '0.78rem', color: '#334155' }}>
                        {rowMatches.length > 0 ? (
                          <>
                            <strong style={{ color: '#0f172a' }}>Matches:</strong>{' '}
                            {rowMatches
                              .slice(0, 8)
                              .map((p) => p.displayName || p.userId)
                              .join(', ')}
                            {rowMatches.length > 8 ? ` +${rowMatches.length - 8} more` : ''}
                          </>
                        ) : (
                          <span style={{ color: '#64748b' }}>Matched by class name.</span>
                        )}
                      </div>
                    ) : null}
                    <div style={{ color: '#7c3aed', fontSize: '0.8rem', marginTop: 6 }}>{formatSeason1Mode(event)}</div>
                    <div style={{ color: '#6b7280', fontSize: '0.78rem', marginTop: 4 }}>{formatEventAudience(event)}</div>
                  </div>
                  {isJoined ? (
                    <button
                      onClick={() => navigate(`/live-events/${event.id}`)}
                      disabled={joiningEventId === event.id}
                      style={{
                        background: 'linear-gradient(135deg, #8b5cf6 0%, #7c3aed 100%)',
                        color: 'white',
                        border: 'none',
                        borderRadius: '0.5rem',
                        padding: '0.75rem 1.5rem',
                        fontSize: '0.875rem',
                        fontWeight: 'bold',
                        cursor: 'pointer',
                        width: '100%',
                        opacity: joiningEventId === event.id ? 0.6 : 1
                      }}
                    >
                      {joiningEventId === event.id ? 'Joining...' : '🎮 Rejoin Live Event'}
                    </button>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                      <p style={{ margin: 0, fontSize: '0.75rem', color: '#64748b' }}>
                        Online = enter Live Event. Offline = focus on Work; still present for Siege when enabled.
                        Does not affect grades.
                      </p>
                      <div style={{ display: 'flex', gap: 8 }}>
                        <button
                          onClick={() => handleJoinEvent(event, 'online')}
                          disabled={joiningEventId === event.id}
                          style={{
                            flex: 1,
                            background: 'linear-gradient(135deg, #10b981 0%, #059669 100%)',
                            color: 'white',
                            border: 'none',
                            borderRadius: '0.5rem',
                            padding: '0.75rem 0.5rem',
                            fontSize: '0.8rem',
                            fontWeight: 'bold',
                            cursor: 'pointer',
                            opacity: joiningEventId === event.id ? 0.6 : 1
                          }}
                        >
                          {joiningEventId === event.id ? '…' : 'Join Online'}
                        </button>
                        <button
                          onClick={() => handleJoinEvent(event, 'offline')}
                          disabled={joiningEventId === event.id}
                          style={{
                            flex: 1,
                            background: 'linear-gradient(135deg, #64748b 0%, #475569 100%)',
                            color: 'white',
                            border: 'none',
                            borderRadius: '0.5rem',
                            padding: '0.75rem 0.5rem',
                            fontSize: '0.8rem',
                            fontWeight: 'bold',
                            cursor: 'pointer',
                            opacity: joiningEventId === event.id ? 0.6 : 1
                          }}
                        >
                          {joiningEventId === event.id ? '…' : 'Join Offline'}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
        )
      ) : (
        <div style={{
          background: 'white',
          border: '2px solid #e5e7eb',
          borderRadius: '1rem',
          padding: '2rem',
          textAlign: 'center'
        }}>
          <h2 style={{ marginBottom: '1rem' }}>No Active Events</h2>
          <p style={{ color: '#6b7280' }}>
            There are no active live events for your classrooms right now.
            Check back later or ask your teacher to start an event!
          </p>
        </div>
      )}
    </div>
  );
};

export default LiveEvents;


