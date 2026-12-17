import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { doc, getDoc, onSnapshot } from 'firebase/firestore';
import { db } from '../../firebase';
import { useAuth } from '../../context/AuthContext';
import { useBattle } from '../../context/BattleContext';
import { joinSession } from '../../utils/inSessionService';
import { getClassroomIdsForEnrolledStudent } from '../../utils/classroomQueries';
import { canUserJoinLiveEvent } from '../../utils/liveEventEligibility';
import { vaultHealthCooldownEnd } from '../../utils/vaultDisplayNormalize';
import {
  normalizePreEventPrepConfig,
  shouldShowPreEventPrepForEvent,
  type PrepPreset,
} from '../../types/liveEventPrep';
import {
  VAULT_HEALTH_PP_PER_HP,
  VAULT_HEALTH_QUICK_INCREMENTS,
  VAULT_SHIELD_PP_PER_SHIELD,
  VAULT_SHIELD_QUICK_ACTIONS,
  buildAuthoritativeSessionPlayer,
  computeLowResourceWarnings,
  computePresetTargets,
  computeRestorationPlan,
  createRestorationTransactionId,
  executeVaultRestoration,
  hasUserPreviouslyJoinedSession,
  snapshotFromVaultDoc,
  type VaultResourceSnapshot,
} from '../../utils/vaultRestorationService';
import '../../styles/mst-vault.css';
import './liveEventPrep.css';

interface RoomDocShape {
  classId?: string | null;
  classIds?: string[];
  inviteAllClasses?: boolean;
  eventType?: 'live_event' | 'universal_event';
  className?: string;
  status?: string;
  hostUid?: string;
  teacherId?: string;
  liveEventMode?: string;
  preEventPrepConfig?: unknown;
  players?: Array<{ userId: string }>;
}

function formatEventModeLabel(mode?: string): string {
  if (!mode) return 'Live Event';
  return mode
    .split('_')
    .map((part) => (part ? part[0].toUpperCase() + part.slice(1) : ''))
    .join(' ');
}

function formatCooldownRemaining(start: Date | null): string | null {
  if (!start) return null;
  const remainingMs = vaultHealthCooldownEnd(start).getTime() - Date.now();
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return null;
  const h = Math.floor(remainingMs / 3600000);
  const m = Math.floor((remainingMs % 3600000) / 60000);
  const s = Math.floor((remainingMs % 60000) / 1000);
  return `${h}h ${m}m ${s}s`;
}

const LiveEventPrepScreen: React.FC = () => {
  const { eventId } = useParams<{ eventId: string }>();
  const [searchParams] = useSearchParams();
  const participationMode: 'online' | 'offline' =
    searchParams.get('mode') === 'offline' ? 'offline' : 'online';

  const { currentUser } = useAuth();
  const { refreshVaultData } = useBattle();
  const navigate = useNavigate();

  const [loading, setLoading] = useState(true);
  const [room, setRoom] = useState<RoomDocShape | null>(null);
  const [roomMissing, setRoomMissing] = useState(false);
  const [studentData, setStudentData] = useState<Record<string, unknown> | null>(null);
  const [userData, setUserData] = useState<Record<string, unknown> | null>(null);
  const [vaultDocData, setVaultDocData] = useState<Record<string, unknown> | null>(null);
  const [userClassrooms, setUserClassrooms] = useState<string[]>([]);
  const [gateChecked, setGateChecked] = useState(false);

  // Queued restoration amounts (never auto-spent on open)
  const [queuedHealth, setQueuedHealth] = useState(0);
  const [queuedShields, setQueuedShields] = useState(0);
  const [activePreset, setActivePreset] = useState<PrepPreset>('custom');
  const [customShieldInput, setCustomShieldInput] = useState('');
  const [customHealthInput, setCustomHealthInput] = useState('');

  // Transaction & feedback state
  const [restoring, setRestoring] = useState(false);
  const restoringRef = useRef(false);
  const [joining, setJoining] = useState(false);
  const joiningRef = useRef(false);
  const [hasRestoredAny, setHasRestoredAny] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [pulseState, setPulseState] = useState<{
    power?: string;
    health?: string;
    shield?: string;
  }>({});
  const controlsRef = useRef<HTMLDivElement | null>(null);
  const pulseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Clean up pulse timer on unmount
  useEffect(() => {
    return () => {
      if (pulseTimerRef.current) clearTimeout(pulseTimerRef.current);
    };
  }, []);

  // Load initial profile, classrooms, and check whether prep should even be shown
  useEffect(() => {
    if (!currentUser || !eventId) {
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setGateChecked(false);
    setErrorMsg(null);

    const bootstrap = async () => {
      try {
        const [stSnap, usSnap, classIds, roomSnap] = await Promise.all([
          getDoc(doc(db, 'students', currentUser.uid)),
          getDoc(doc(db, 'users', currentUser.uid)),
          getClassroomIdsForEnrolledStudent(currentUser.uid).catch(() => [] as string[]),
          getDoc(doc(db, 'inSessionRooms', eventId)),
        ]);

        if (cancelled) return;
        setStudentData(stSnap.exists() ? (stSnap.data() as Record<string, unknown>) : {});
        setUserData(usSnap.exists() ? (usSnap.data() as Record<string, unknown>) : {});
        setUserClassrooms(classIds);

        if (!roomSnap.exists()) {
          setRoomMissing(true);
          setLoading(false);
          return;
        }

        const roomData = roomSnap.data() as RoomDocShape;
        setRoom(roomData);

        const isHost =
          roomData.hostUid === currentUser.uid || roomData.teacherId === currentUser.uid;
        const players = Array.isArray(roomData.players) ? roomData.players : [];
        const isAlreadyInSession = players.some((p) => p?.userId === currentUser.uid);
        const hasPreviouslyJoined = isAlreadyInSession
          ? true
          : await hasUserPreviouslyJoinedSession(eventId, currentUser.uid, players);
        if (cancelled) return;

        const prepConfig = normalizePreEventPrepConfig(
          roomData.preEventPrepConfig,
          roomData.liveEventMode
        );
        const status = String(roomData.status || '');
        const isOpen = status === 'live' || status === 'active' || status === 'open';

        if (isOpen && !shouldShowPreEventPrepForEvent(prepConfig, {
          isHost,
          isAlreadyInSession,
          hasPreviouslyJoined,
        })) {
          // If already in session, just resume. If previously joined (left & rejoined) or disabled,
          // join directly without granting a second preparation screen.
          if (isAlreadyInSession || isHost) {
            navigate(`/live-events/${eventId}`, { replace: true });
            return;
          }
          if (!canUserJoinLiveEvent(classIds, {
            classId: roomData.classId ?? null,
            classIds: roomData.classIds,
            inviteAllClasses: roomData.inviteAllClasses,
            eventType: roomData.eventType,
          })) {
            setErrorMsg('You are not invited to this Live Event.');
            setGateChecked(true);
            setLoading(false);
            return;
          }
          const player = await buildAuthoritativeSessionPlayer({
            userId: currentUser.uid,
            session: roomData,
            userClassrooms: classIds,
            fallbackDisplayName: currentUser.displayName,
            fallbackPhotoURL: currentUser.photoURL,
            participationMode,
          });
          const res = await joinSession(eventId, player, { participationMode });
          if (cancelled) return;
          if (res.success) {
            navigate(`/live-events/${eventId}`, { replace: true });
            return;
          }
          setErrorMsg(res.error || 'Unable to join this Live Event.');
        }

        setGateChecked(true);
        setLoading(false);
      } catch (err) {
        if (cancelled) return;
        console.error('[LiveEventPrep] bootstrap failed', err);
        setErrorMsg('Failed to load Live Event preparation data.');
        setGateChecked(true);
        setLoading(false);
      }
    };

    void bootstrap();
    return () => {
      cancelled = true;
    };
  }, [currentUser, eventId, navigate, participationMode]);

  // Real-time subscription to base vaults/{uid} and inSessionRooms/{eventId}
  useEffect(() => {
    if (!currentUser || !eventId) return;

    const unsubVault = onSnapshot(
      doc(db, 'vaults', currentUser.uid),
      (snap) => {
        setVaultDocData(snap.exists() ? (snap.data() as Record<string, unknown>) : null);
      },
      (err) => {
        console.warn('[LiveEventPrep] vault snapshot error', err);
      }
    );

    const unsubRoom = onSnapshot(
      doc(db, 'inSessionRooms', eventId),
      (snap) => {
        if (!snap.exists()) {
          setRoomMissing(true);
          setRoom(null);
          return;
        }
        setRoomMissing(false);
        setRoom(snap.data() as RoomDocShape);
      },
      (err) => {
        console.warn('[LiveEventPrep] room snapshot error', err);
      }
    );

    return () => {
      unsubVault();
      unsubRoom();
    };
  }, [currentUser, eventId]);

  const prepConfig = useMemo(
    () => normalizePreEventPrepConfig(room?.preEventPrepConfig, room?.liveEventMode),
    [room?.preEventPrepConfig, room?.liveEventMode]
  );

  const snapshot: VaultResourceSnapshot = useMemo(
    () => snapshotFromVaultDoc(vaultDocData, studentData),
    [vaultDocData, studentData]
  );

  const eventStatus = String(room?.status || '');
  const isEventClosed =
    roomMissing ||
    (Boolean(room) &&
      eventStatus !== 'live' &&
      eventStatus !== 'active' &&
      eventStatus !== 'open');

  const isAlreadyInRoom = Boolean(
    currentUser &&
      Array.isArray(room?.players) &&
      room!.players!.some((p) => p?.userId === currentUser.uid)
  );

  // If the user joined from another tab while viewing prep, resume the session
  useEffect(() => {
    if (gateChecked && isAlreadyInRoom && !joiningRef.current && eventId && !isEventClosed) {
      navigate(`/live-events/${eventId}`, { replace: true });
    }
  }, [gateChecked, isAlreadyInRoom, eventId, isEventClosed, navigate]);

  const plan = useMemo(
    () =>
      computeRestorationPlan(snapshot, {
        healthAmount: queuedHealth,
        shieldAmount: queuedShields,
        allowHealth: prepConfig.allowHealthRestoration,
        allowShields: prepConfig.allowShieldRecharge,
      }),
    [snapshot, queuedHealth, queuedShields, prepConfig.allowHealthRestoration, prepConfig.allowShieldRecharge]
  );

  const healthFirstPreview = useMemo(() => {
    const t = computePresetTargets(snapshot, 'health_first', {
      allowHealth: prepConfig.allowHealthRestoration,
      allowShields: prepConfig.allowShieldRecharge,
    });
    return computeRestorationPlan(snapshot, {
      healthAmount: t.healthAmount,
      shieldAmount: t.shieldAmount,
      allowHealth: prepConfig.allowHealthRestoration,
      allowShields: prepConfig.allowShieldRecharge,
    });
  }, [snapshot, prepConfig.allowHealthRestoration, prepConfig.allowShieldRecharge]);

  const shieldsFirstPreview = useMemo(() => {
    const t = computePresetTargets(snapshot, 'shields_first', {
      allowHealth: prepConfig.allowHealthRestoration,
      allowShields: prepConfig.allowShieldRecharge,
    });
    return computeRestorationPlan(snapshot, {
      healthAmount: t.healthAmount,
      shieldAmount: t.shieldAmount,
      allowHealth: prepConfig.allowHealthRestoration,
      allowShields: prepConfig.allowShieldRecharge,
    });
  }, [snapshot, prepConfig.allowHealthRestoration, prepConfig.allowShieldRecharge]);

  const warnings = useMemo(
    () => computeLowResourceWarnings(snapshot, prepConfig),
    [snapshot, prepConfig]
  );

  const displayName =
    (typeof userData?.displayName === 'string' && userData.displayName.trim()) ||
    (typeof studentData?.displayName === 'string' && studentData.displayName.trim()) ||
    currentUser?.displayName ||
    'Player';

  const photoURL =
    (typeof userData?.photoURL === 'string' && userData.photoURL) ||
    (typeof studentData?.photoURL === 'string' && studentData.photoURL) ||
    currentUser?.photoURL ||
    undefined;

  const eventName = room?.className || 'Live Event';
  const eventTypeLabel =
    room?.eventType === 'universal_event'
      ? `Universal · ${formatEventModeLabel(room?.liveEventMode)}`
      : formatEventModeLabel(room?.liveEventMode);

  const ppPct =
    snapshot.capacity > 0 ? Math.min(100, (snapshot.currentPP / snapshot.capacity) * 100) : 0;
  const hpPct =
    snapshot.maxVaultHealth > 0
      ? Math.min(100, (snapshot.vaultHealth / snapshot.maxVaultHealth) * 100)
      : 100;
  const hpPreviewPct =
    snapshot.maxVaultHealth > 0
      ? Math.min(100, (plan.healthAfter / snapshot.maxVaultHealth) * 100)
      : 100;
  const shieldPct =
    snapshot.maxShieldStrength > 0
      ? Math.min(100, (snapshot.shieldStrength / snapshot.maxShieldStrength) * 100)
      : 100;
  const shieldPreviewPct =
    snapshot.maxShieldStrength > 0
      ? Math.min(100, (plan.shieldAfter / snapshot.maxShieldStrength) * 100)
      : 100;

  const setHealthQueued = (amount: number, preset: PrepPreset = 'custom') => {
    const clamped = Math.max(0, Math.min(plan.missingHealth, Math.floor(amount || 0)));
    setQueuedHealth(clamped);
    setCustomHealthInput(clamped > 0 ? String(clamped) : '');
    setActivePreset(preset);
    setErrorMsg(null);
  };

  const setShieldsQueued = (amount: number, preset: PrepPreset = 'custom') => {
    const clamped = Math.max(0, Math.min(plan.missingShields, Math.floor(amount || 0)));
    setQueuedShields(clamped);
    setCustomShieldInput(clamped > 0 ? String(clamped) : '');
    setActivePreset(preset);
    setErrorMsg(null);
  };

  const applyPreset = (preset: 'health_first' | 'shields_first' | 'full_all' | 'custom') => {
    setErrorMsg(null);
    if (preset === 'custom') {
      setActivePreset('custom');
      controlsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    const targets = computePresetTargets(snapshot, preset, {
      allowHealth: prepConfig.allowHealthRestoration,
      allowShields: prepConfig.allowShieldRecharge,
    });
    setQueuedHealth(targets.healthAmount);
    setQueuedShields(targets.shieldAmount);
    setCustomHealthInput(targets.healthAmount > 0 ? String(targets.healthAmount) : '');
    setCustomShieldInput(targets.shieldAmount > 0 ? String(targets.shieldAmount) : '');
    setActivePreset(preset === 'full_all' ? 'custom' : preset);
  };

  const handleConfirmRestoration = async () => {
    if (!currentUser || !eventId || restoringRef.current || joiningRef.current || isEventClosed) {
      return;
    }
    if (plan.totalCost <= 0) return;
    if (!plan.canAffordRequested) {
      setErrorMsg(
        `You need ${plan.totalCost.toLocaleString()} PP, but only have ${snapshot.currentPP.toLocaleString()} PP available.`
      );
      return;
    }

    let confirmClearCooldown = false;
    if (plan.healthToRestore > 0 && snapshot.hasActiveCooldown) {
      const remaining = formatCooldownRemaining(snapshot.vaultHealthCooldown);
      const ok = window.confirm(
        `You are currently on Vault cooldown${remaining ? ` (${remaining} remaining)` : ''}.\n\n` +
          `Restoring Vault Health now will remove your cooldown protection and make your Vault vulnerable to attacks again.\n\n` +
          `Continue and spend ${plan.totalCost.toLocaleString()} PP?`
      );
      if (!ok) return;
      confirmClearCooldown = true;
    }

    restoringRef.current = true;
    setRestoring(true);
    setErrorMsg(null);
    setSuccessMsg(null);

    try {
      const txId = createRestorationTransactionId(currentUser.uid, eventId);
      const result = await executeVaultRestoration({
        userId: currentUser.uid,
        healthAmount: plan.healthToRestore,
        shieldAmount: plan.shieldToRestore,
        transactionId: txId,
        eventId,
        eventName,
        confirmClearCooldown,
      });

      if (!result.ok) {
        setErrorMsg(result.error || 'Restoration failed. Please try again.');
        return;
      }

      if (result.noOp) {
        setSuccessMsg('Your selected resources are already at maximum.');
        setQueuedHealth(0);
        setQueuedShields(0);
        setCustomHealthInput('');
        setCustomShieldInput('');
        return;
      }

      setHasRestoredAny(true);
      setQueuedHealth(0);
      setQueuedShields(0);
      setCustomHealthInput('');
      setCustomShieldInput('');
      setActivePreset('custom');
      setSuccessMsg(result.notes || 'Vault resources restored.');

      const nextPulse: { power?: string; health?: string; shield?: string } = {};
      if (result.ppSpent > 0) nextPulse.power = `-${result.ppSpent.toLocaleString()} PP`;
      if (result.healthRestored > 0) nextPulse.health = `+${result.healthRestored.toLocaleString()} HP`;
      if (result.shieldRestored > 0) nextPulse.shield = `+${result.shieldRestored.toLocaleString()} SHD`;
      setPulseState(nextPulse);
      if (pulseTimerRef.current) clearTimeout(pulseTimerRef.current);
      pulseTimerRef.current = setTimeout(() => setPulseState({}), 1900);

      void refreshVaultData().catch(() => undefined);
    } finally {
      restoringRef.current = false;
      setRestoring(false);
    }
  };

  const handleJoinLiveEvent = async (skipQueuedWarning = false) => {
    if (!currentUser || !eventId || !room || joiningRef.current || restoringRef.current || isEventClosed) {
      return;
    }
    if (!skipQueuedWarning && plan.totalCost > 0) {
      const ok = window.confirm(
        `You have an unconfirmed restoration of ${plan.totalCost.toLocaleString()} PP queued.\n\n` +
          `Join the Live Event without spending PP? (Click Cancel to click "Confirm Restoration" first.)`
      );
      if (!ok) return;
    }

    joiningRef.current = true;
    setJoining(true);
    setErrorMsg(null);

    try {
      // Re-verify event status & eligibility from Firestore before joining
      const latestRoomSnap = await getDoc(doc(db, 'inSessionRooms', eventId));
      if (!latestRoomSnap.exists()) {
        setRoomMissing(true);
        setErrorMsg('This Live Event is no longer available.');
        return;
      }
      const latestRoom = latestRoomSnap.data() as RoomDocShape;
      const status = String(latestRoom.status || '');
      if (status !== 'live' && status !== 'active' && status !== 'open') {
        setRoom(latestRoom);
        setErrorMsg(
          'This Live Event has closed. Previously confirmed Vault restorations remain valid.'
        );
        return;
      }

      const isHost =
        latestRoom.hostUid === currentUser.uid || latestRoom.teacherId === currentUser.uid;
      if (
        !isHost &&
        !canUserJoinLiveEvent(userClassrooms, {
          classId: latestRoom.classId ?? null,
          classIds: latestRoom.classIds,
          inviteAllClasses: latestRoom.inviteAllClasses,
          eventType: latestRoom.eventType,
        })
      ) {
        setErrorMsg('You are not invited to this Live Event.');
        return;
      }

      const player = await buildAuthoritativeSessionPlayer({
        userId: currentUser.uid,
        session: latestRoom,
        userClassrooms,
        fallbackDisplayName: currentUser.displayName,
        fallbackPhotoURL: currentUser.photoURL,
        participationMode,
      });

      const result = await joinSession(eventId, player, { participationMode });
      if (result.success) {
        navigate(`/live-events/${eventId}`, { replace: true });
      } else {
        setErrorMsg(result.error || 'Failed to join the Live Event. Please try again.');
      }
    } catch (err) {
      console.error('[LiveEventPrep] join failed', err);
      setErrorMsg(err instanceof Error ? err.message : 'Failed to join the Live Event.');
    } finally {
      joiningRef.current = false;
      setJoining(false);
    }
  };

  if (!currentUser) {
    return (
      <div className="mst-prep-page">
        <div className="mst-prep-container" style={{ textAlign: 'center', paddingTop: '4rem' }}>
          <p>Please sign in to prepare for a Live Event.</p>
        </div>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="mst-prep-page">
        <div className="mst-prep-container" style={{ textAlign: 'center', paddingTop: '4rem' }}>
          <p style={{ color: 'var(--mst-gold-bright, #f3d285)' }}>
            Loading your latest Vault defenses…
          </p>
        </div>
      </div>
    );
  }

  const remainingBudgetForHealth = Math.max(
    0,
    snapshot.currentPP - queuedShields * VAULT_SHIELD_PP_PER_SHIELD
  );
  const remainingBudgetForShields = Math.max(
    0,
    snapshot.currentPP - queuedHealth * VAULT_HEALTH_PP_PER_HP
  );
  const maxAffHealthWithShields = Math.min(
    plan.missingHealth,
    Math.floor(remainingBudgetForHealth / VAULT_HEALTH_PP_PER_HP)
  );
  const maxAffShieldsWithHealth = Math.min(
    plan.missingShields,
    Math.floor(remainingBudgetForShields / VAULT_SHIELD_PP_PER_SHIELD)
  );

  const cooldownText = snapshot.hasActiveCooldown
    ? formatCooldownRemaining(snapshot.vaultHealthCooldown)
    : null;

  return (
    <div className="mst-prep-page">
      <div className="mst-prep-container">
        <div className="mst-prep-topbar">
          <button
            type="button"
            className="mst-prep-back-btn"
            disabled={restoring || joining}
            onClick={() => navigate('/live-events')}
          >
            ← Back to Live Events
          </button>
          <div className="mst-prep-player-pill">
            {photoURL ? (
              <img src={photoURL} alt={displayName} className="mst-prep-avatar" />
            ) : (
              <span className="mst-prep-avatar" aria-hidden>
                {displayName.slice(0, 1).toUpperCase()}
              </span>
            )}
            <span>{displayName}</span>
          </div>
        </div>

        <div className="mst-vault-shell">
          <div className="mst-vault-hero">
            <div>
              <h1 className="mst-vault-hero-title">🛡️ PREPARE FOR THE LIVE EVENT</h1>
              <p className="mst-vault-hero-sub" style={{ textTransform: 'none', letterSpacing: '0.02em' }}>
                Protect your energy. Prepare your defenses. Enter with purpose.
              </p>
              <div className="mst-prep-event-meta">
                <span className="mst-prep-badge">📍 {eventName}</span>
                <span className="mst-prep-badge mst-prep-badge--mode">{eventTypeLabel}</span>
                <span className="mst-prep-badge mst-prep-badge--mode">
                  Entry: {participationMode === 'offline' ? 'Offline' : 'Online'}
                </span>
              </div>
            </div>
            <div style={{ fontSize: '0.8rem', color: 'rgba(203, 213, 225, 0.8)' }}>
              You have not joined yet. Restorations use your permanent Vault PP.
            </div>
          </div>

          {isEventClosed && (
            <div className="mst-prep-banner mst-prep-banner--danger" role="alert">
              <div>
                <h2 className="mst-prep-banner-title">Live Event Unavailable</h2>
                <p className="mst-prep-banner-body">
                  This Live Event has closed or ended and can no longer be joined. Any Vault
                  restorations you already confirmed remain saved to your Vault.
                </p>
              </div>
              <button
                type="button"
                className="mst-prep-back-btn"
                onClick={() => navigate('/live-events')}
              >
                Return to Live Events
              </button>
            </div>
          )}

          {errorMsg && !isEventClosed && (
            <div className="mst-prep-banner mst-prep-banner--danger" role="alert">
              <div>
                <h2 className="mst-prep-banner-title">Notice</h2>
                <p className="mst-prep-banner-body">{errorMsg}</p>
              </div>
              <button type="button" className="mst-prep-btn-ghost" onClick={() => setErrorMsg(null)}>
                Dismiss
              </button>
            </div>
          )}

          {successMsg && (
            <div className="mst-prep-banner mst-prep-banner--success" role="status">
              <div>
                <h2 className="mst-prep-banner-title">Vault Restored</h2>
                <p className="mst-prep-banner-body">{successMsg}</p>
              </div>
              <button
                type="button"
                className="mst-prep-btn-ghost"
                onClick={() => setSuccessMsg(null)}
              >
                Dismiss
              </button>
            </div>
          )}

          {!isEventClosed && warnings.show && (
            <div className="mst-prep-banner mst-prep-banner--warn" role="status">
              <div>
                <h2 className="mst-prep-banner-title">⚠️ Low Vault Defenses</h2>
                <p className="mst-prep-banner-body">
                  {warnings.lowHealth
                    ? `Your Vault Health is below ${warnings.healthThreshold}% (${warnings.healthPercent.toFixed(1)}%). `
                    : ''}
                  {warnings.lowShields
                    ? `Your Shields are below ${warnings.shieldThreshold}% capacity (${warnings.shieldPercent.toFixed(1)}%). `
                    : ''}
                  You can still join, but you may be more vulnerable to attacks during this event.
                </p>
              </div>
              <div className="mst-prep-actions-group">
                {snapshot.currentPP > 0 && (
                  <button
                    type="button"
                    className="mst-prep-btn-primary"
                    disabled={restoring || joining}
                    onClick={() => {
                      applyPreset('health_first');
                      controlsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                    }}
                  >
                    Restore Resources
                  </button>
                )}
                <button
                  type="button"
                  className="mst-prep-btn-ghost"
                  disabled={restoring || joining}
                  onClick={() => void handleJoinLiveEvent(true)}
                >
                  Join Anyway
                </button>
              </div>
            </div>
          )}

          {/* Phase 3 — Three Primary Resource Cards */}
          <div className="mst-prep-cards">
            <div
              className={`mst-prep-card mst-prep-card--power ${
                pulseState.power ? 'mst-prep-card--pulse-power' : ''
              }`}
            >
              {pulseState.power && (
                <span className="mst-prep-delta-toast mst-prep-delta-toast--power">
                  {pulseState.power}
                </span>
              )}
              <div className="mst-prep-card-head">
                <span className="mst-prep-card-label">POWER POINTS</span>
                <span aria-hidden>⚡</span>
              </div>
              <div className="mst-prep-card-value">
                {snapshot.currentPP.toLocaleString()} / {snapshot.capacity.toLocaleString()}
              </div>
              <div className="mst-prep-track">
                <div className="mst-prep-fill mst-prep-fill--power" style={{ width: `${ppPct}%` }} />
              </div>
              <div className="mst-prep-card-meta">
                <span>{ppPct.toFixed(1)}% Capacity</span>
                <span>Permanent PP</span>
              </div>
              <div className="mst-prep-card-foot">
                Available for Preparation: <strong>{snapshot.currentPP.toLocaleString()} PP</strong>
              </div>
            </div>

            <div
              className={`mst-prep-card mst-prep-card--health ${
                pulseState.health ? 'mst-prep-card--pulse-health' : ''
              }`}
            >
              {pulseState.health && (
                <span className="mst-prep-delta-toast mst-prep-delta-toast--health">
                  {pulseState.health}
                </span>
              )}
              <div className="mst-prep-card-head">
                <span className="mst-prep-card-label">VAULT HEALTH</span>
                <span aria-hidden>❤️</span>
              </div>
              <div className="mst-prep-card-value">
                {snapshot.vaultHealth.toLocaleString()} / {snapshot.maxVaultHealth.toLocaleString()}
              </div>
              <div className="mst-prep-track">
                {plan.healthToRestore > 0 && (
                  <div
                    className="mst-prep-fill mst-prep-fill--preview-health"
                    style={{ width: `${hpPreviewPct}%` }}
                  />
                )}
                <div className="mst-prep-fill mst-prep-fill--health" style={{ width: `${hpPct}%` }} />
              </div>
              <div className="mst-prep-card-meta">
                <span>{hpPct.toFixed(1)}% Health</span>
                <span>Missing: {Math.max(0, snapshot.maxVaultHealth - snapshot.vaultHealth).toLocaleString()} HP</span>
              </div>
              <div className="mst-prep-card-foot">
                {snapshot.vaultHealth >= snapshot.maxVaultHealth
                  ? 'Vault Health is full.'
                  : !prepConfig.allowHealthRestoration
                  ? 'Health restoration disabled for this event.'
                  : `Restore Full Health — ${(Math.max(0, snapshot.maxVaultHealth - snapshot.vaultHealth) * VAULT_HEALTH_PP_PER_HP).toLocaleString()} PP`}
                {cooldownText ? ` · Cooldown: ${cooldownText}` : ''}
              </div>
            </div>

            <div
              className={`mst-prep-card mst-prep-card--shield ${
                pulseState.shield ? 'mst-prep-card--pulse-shield' : ''
              }`}
            >
              {pulseState.shield && (
                <span className="mst-prep-delta-toast mst-prep-delta-toast--shield">
                  {pulseState.shield}
                </span>
              )}
              <div className="mst-prep-card-head">
                <span className="mst-prep-card-label">SHIELD STRENGTH</span>
                <span aria-hidden>🛡️</span>
              </div>
              <div className="mst-prep-card-value">
                {snapshot.shieldStrength.toLocaleString()} / {snapshot.maxShieldStrength.toLocaleString()}
              </div>
              <div className="mst-prep-track">
                {plan.shieldToRestore > 0 && (
                  <div
                    className="mst-prep-fill mst-prep-fill--preview-shield"
                    style={{ width: `${shieldPreviewPct}%` }}
                  />
                )}
                <div
                  className="mst-prep-fill mst-prep-fill--shield"
                  style={{ width: `${shieldPct}%` }}
                />
              </div>
              <div className="mst-prep-card-meta">
                <span>{shieldPct.toFixed(1)}% Shield Strength</span>
                <span>
                  Missing: {Math.max(0, snapshot.maxShieldStrength - snapshot.shieldStrength).toLocaleString()} Shields
                </span>
              </div>
              <div className="mst-prep-card-foot">
                {snapshot.shieldStrength >= snapshot.maxShieldStrength
                  ? 'Shields are at maximum capacity.'
                  : !prepConfig.allowShieldRecharge
                  ? 'Shield recharge disabled for this event.'
                  : `Restore Full Shields — ${(Math.max(0, snapshot.maxShieldStrength - snapshot.shieldStrength) * VAULT_SHIELD_PP_PER_SHIELD).toLocaleString()} PP`}
              </div>
            </div>
          </div>

          {/* Phase 6 — Restore All & Presets */}
          {!isEventClosed && (prepConfig.allowHealthRestoration || prepConfig.allowShieldRecharge) && (
            <div className="mst-prep-panel" style={{ marginBottom: '1.25rem' }}>
              <div className="mst-prep-panel-head">
                <h2 className="mst-prep-panel-title">Full Vault Restoration &amp; Presets</h2>
                {plan.canAffordFull ? (
                  <button
                    type="button"
                    className="mst-prep-btn-primary"
                    style={{ padding: '0.45rem 0.9rem', fontSize: '0.8rem' }}
                    disabled={restoring || joining}
                    onClick={() => applyPreset('full_all')}
                  >
                    Queue Restore All ({plan.fullTotalCost.toLocaleString()} PP)
                  </button>
                ) : null}
              </div>
              <p className="mst-prep-panel-sub">
                Choose a preset to preview the expected cost and remaining PP. Nothing is spent until
                you click <strong>Confirm Restoration</strong>.
              </p>

              <div className="mst-prep-presets">
                <button
                  type="button"
                  className={`mst-prep-chip-btn ${
                    activePreset === 'health_first' ? 'mst-prep-chip-btn--active' : ''
                  }`}
                  disabled={restoring || joining || healthFirstPreview.totalCost === 0}
                  onClick={() => applyPreset('health_first')}
                >
                  <span>❤️ Health First</span>
                  <span className="mst-prep-chip-cost">
                    {healthFirstPreview.totalCost.toLocaleString()} PP ·{' '}
                    {healthFirstPreview.ppAfter.toLocaleString()} PP left
                  </span>
                </button>
                <button
                  type="button"
                  className={`mst-prep-chip-btn ${
                    activePreset === 'shields_first' ? 'mst-prep-chip-btn--active' : ''
                  }`}
                  disabled={restoring || joining || shieldsFirstPreview.totalCost === 0}
                  onClick={() => applyPreset('shields_first')}
                >
                  <span>🛡️ Shields First</span>
                  <span className="mst-prep-chip-cost">
                    {shieldsFirstPreview.totalCost.toLocaleString()} PP ·{' '}
                    {shieldsFirstPreview.ppAfter.toLocaleString()} PP left
                  </span>
                </button>
                <button
                  type="button"
                  className={`mst-prep-chip-btn ${
                    activePreset === 'custom' ? 'mst-prep-chip-btn--active' : ''
                  }`}
                  disabled={restoring || joining}
                  onClick={() => applyPreset('custom')}
                >
                  <span>⚙️ Custom Preparation</span>
                  <span className="mst-prep-chip-cost">Pick exact amounts below</span>
                </button>
              </div>

              <div className="mst-prep-breakdown">
                <div className="mst-prep-breakdown-item">
                  <span>Health Restoration</span>
                  <strong>{plan.fullHealthCost.toLocaleString()} PP</strong>
                </div>
                <div className="mst-prep-breakdown-item">
                  <span>Shield Recharge</span>
                  <strong>{plan.fullShieldCost.toLocaleString()} PP</strong>
                </div>
                <div className="mst-prep-breakdown-item">
                  <span>Full Restore Total</span>
                  <strong>{plan.fullTotalCost.toLocaleString()} PP</strong>
                </div>
                <div className="mst-prep-breakdown-item">
                  <span>Available PP</span>
                  <strong style={{ color: '#fde68a' }}>
                    {snapshot.currentPP.toLocaleString()} PP
                  </strong>
                </div>
                {plan.shortfallForFull > 0 && (
                  <div className="mst-prep-breakdown-item">
                    <span>Additional PP Required</span>
                    <strong style={{ color: '#fca5a5' }}>
                      {plan.shortfallForFull.toLocaleString()} PP
                    </strong>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Phases 4 & 5 — Individual Health & Shield Controls */}
          {!isEventClosed && (
            <div className="mst-prep-grid-2" ref={controlsRef}>
              {prepConfig.allowHealthRestoration && (
                <div className="mst-prep-panel">
                  <div className="mst-prep-panel-head">
                    <h2 className="mst-prep-panel-title">❤️ Health Restoration</h2>
                    <span style={{ fontSize: '0.78rem', color: 'rgba(203, 213, 225, 0.8)' }}>
                      Queued: +{plan.healthToRestore.toLocaleString()} HP
                    </span>
                  </div>
                  <p className="mst-prep-panel-sub">
                    1 PP per 1 Vault Health (same rate as your Vault).
                  </p>
                  <div className="mst-prep-btn-grid">
                    {VAULT_HEALTH_QUICK_INCREMENTS.map((inc) => {
                      const remainingMissing = Math.max(0, plan.missingHealth - queuedHealth);
                      const add = Math.min(inc, remainingMissing);
                      const cost = add * VAULT_HEALTH_PP_PER_HP;
                      return (
                        <button
                          key={inc}
                          type="button"
                          className="mst-prep-chip-btn mst-prep-chip-btn--health"
                          disabled={restoring || joining || add <= 0}
                          onClick={() => setHealthQueued(queuedHealth + add)}
                        >
                          <span>+{inc} Health</span>
                          <span className="mst-prep-chip-cost">{cost.toLocaleString()} PP</span>
                        </button>
                      );
                    })}
                    <button
                      type="button"
                      className="mst-prep-chip-btn mst-prep-chip-btn--health"
                      disabled={restoring || joining || plan.missingHealth <= 0}
                      onClick={() => setHealthQueued(plan.missingHealth)}
                    >
                      <span>Restore Full</span>
                      <span className="mst-prep-chip-cost">
                        {plan.fullHealthCost.toLocaleString()} PP
                      </span>
                    </button>
                    {plan.fullHealthCost > remainingBudgetForHealth && (
                      <button
                        type="button"
                        className="mst-prep-chip-btn mst-prep-chip-btn--health"
                        disabled={restoring || joining || maxAffHealthWithShields <= 0}
                        onClick={() => setHealthQueued(maxAffHealthWithShields)}
                      >
                        <span>Max Affordable</span>
                        <span className="mst-prep-chip-cost">
                          +{maxAffHealthWithShields.toLocaleString()} HP
                        </span>
                      </button>
                    )}
                  </div>
                  <div className="mst-prep-input-row">
                    <label style={{ fontSize: '0.8rem', color: 'rgba(203, 213, 225, 0.85)' }}>
                      Custom HP:{' '}
                      <input
                        type="number"
                        min={0}
                        max={plan.missingHealth}
                        value={customHealthInput}
                        disabled={restoring || joining || plan.missingHealth <= 0}
                        placeholder="0"
                        className="mst-prep-input"
                        onChange={(e) => {
                          const raw = e.target.value;
                          setCustomHealthInput(raw);
                          const n = parseInt(raw, 10);
                          setQueuedHealth(
                            Number.isFinite(n) && n > 0 ? Math.min(plan.missingHealth, n) : 0
                          );
                          setActivePreset('custom');
                        }}
                      />
                    </label>
                    <button
                      type="button"
                      className="mst-prep-btn-ghost"
                      disabled={restoring || joining || queuedHealth === 0}
                      onClick={() => setHealthQueued(0)}
                    >
                      Clear
                    </button>
                  </div>
                </div>
              )}

              {prepConfig.allowShieldRecharge && (
                <div className="mst-prep-panel">
                  <div className="mst-prep-panel-head">
                    <h2 className="mst-prep-panel-title">🛡️ Shield Recharge</h2>
                    <span style={{ fontSize: '0.78rem', color: 'rgba(203, 213, 225, 0.8)' }}>
                      Queued: +{plan.shieldToRestore.toLocaleString()} Shields
                    </span>
                  </div>
                  <p className="mst-prep-panel-sub">
                    Existing Vault Quick Actions (1 PP per 1 Shield). Does not raise max capacity.
                  </p>
                  <div className="mst-prep-btn-grid">
                    {VAULT_SHIELD_QUICK_ACTIONS.map(({ amount }) => {
                      const remainingMissing = Math.max(0, plan.missingShields - queuedShields);
                      const add = Math.min(amount, remainingMissing);
                      const cost = add * VAULT_SHIELD_PP_PER_SHIELD;
                      return (
                        <button
                          key={amount}
                          type="button"
                          className="mst-prep-chip-btn mst-prep-chip-btn--shield"
                          disabled={restoring || joining || add <= 0}
                          onClick={() => setShieldsQueued(queuedShields + add)}
                        >
                          <span>+{amount.toLocaleString()} Shields</span>
                          <span className="mst-prep-chip-cost">{cost.toLocaleString()} PP</span>
                        </button>
                      );
                    })}
                    <button
                      type="button"
                      className="mst-prep-chip-btn mst-prep-chip-btn--shield"
                      disabled={restoring || joining || plan.missingShields <= 0}
                      onClick={() => setShieldsQueued(plan.missingShields)}
                    >
                      <span>Restore Full</span>
                      <span className="mst-prep-chip-cost">
                        {plan.fullShieldCost.toLocaleString()} PP
                      </span>
                    </button>
                    {plan.fullShieldCost > remainingBudgetForShields && (
                      <button
                        type="button"
                        className="mst-prep-chip-btn mst-prep-chip-btn--shield"
                        disabled={restoring || joining || maxAffShieldsWithHealth <= 0}
                        onClick={() => setShieldsQueued(maxAffShieldsWithHealth)}
                      >
                        <span>Max Affordable</span>
                        <span className="mst-prep-chip-cost">
                          +{maxAffShieldsWithHealth.toLocaleString()} SHD
                        </span>
                      </button>
                    )}
                  </div>
                  {prepConfig.allowCustomRecharge && (
                    <div className="mst-prep-input-row">
                      <label style={{ fontSize: '0.8rem', color: 'rgba(203, 213, 225, 0.85)' }}>
                        Custom Shields:{' '}
                        <input
                          type="number"
                          min={0}
                          max={plan.missingShields}
                          value={customShieldInput}
                          disabled={restoring || joining || plan.missingShields <= 0}
                          placeholder="0"
                          className="mst-prep-input"
                          onChange={(e) => {
                            const raw = e.target.value;
                            setCustomShieldInput(raw);
                            const n = parseInt(raw, 10);
                            setQueuedShields(
                              Number.isFinite(n) && n > 0 ? Math.min(plan.missingShields, n) : 0
                            );
                            setActivePreset('custom');
                          }}
                        />
                      </label>
                      {plan.shieldToRestore > 0 && (
                        <span style={{ fontSize: '0.78rem', color: '#fde68a' }}>
                          Cost: {plan.shieldCost.toLocaleString()} PP
                        </span>
                      )}
                      <button
                        type="button"
                        className="mst-prep-btn-ghost"
                        disabled={restoring || joining || queuedShields === 0}
                        onClick={() => setShieldsQueued(0)}
                      >
                        Clear
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Phase 7 — Preparation Summary */}
          {!isEventClosed && (
            <div className="mst-prep-panel">
              <h2 className="mst-prep-panel-title" style={{ marginBottom: '0.75rem' }}>
                Preparation Summary
              </h2>
              <table className="mst-prep-summary-table">
                <thead>
                  <tr>
                    <th>Resource</th>
                    <th>Current</th>
                    <th>After Restoration</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>⚡ Power Points</td>
                    <td>{snapshot.currentPP.toLocaleString()}</td>
                    <td
                      style={{
                        color: !plan.canAffordRequested
                          ? '#fca5a5'
                          : plan.totalCost > 0
                          ? '#fde68a'
                          : '#f8fafc',
                        fontWeight: 700,
                      }}
                    >
                      {plan.canAffordRequested
                        ? plan.ppAfter.toLocaleString()
                        : `Insufficient (-${plan.shortfallForRequested.toLocaleString()} PP)`}
                    </td>
                  </tr>
                  <tr>
                    <td>❤️ Vault Health</td>
                    <td>
                      {snapshot.vaultHealth.toLocaleString()} /{' '}
                      {snapshot.maxVaultHealth.toLocaleString()}
                    </td>
                    <td
                      style={{
                        color: plan.healthToRestore > 0 ? '#86efac' : '#f8fafc',
                        fontWeight: 700,
                      }}
                    >
                      {plan.healthAfter.toLocaleString()} /{' '}
                      {snapshot.maxVaultHealth.toLocaleString()}
                      {plan.healthToRestore > 0
                        ? ` (+${plan.healthToRestore.toLocaleString()})`
                        : ''}
                    </td>
                  </tr>
                  <tr>
                    <td>🛡️ Shield Strength</td>
                    <td>
                      {snapshot.shieldStrength.toLocaleString()} /{' '}
                      {snapshot.maxShieldStrength.toLocaleString()}
                    </td>
                    <td
                      style={{
                        color: plan.shieldToRestore > 0 ? '#7dd3fc' : '#f8fafc',
                        fontWeight: 700,
                      }}
                    >
                      {plan.shieldAfter.toLocaleString()} /{' '}
                      {snapshot.maxShieldStrength.toLocaleString()}
                      {plan.shieldToRestore > 0
                        ? ` (+${plan.shieldToRestore.toLocaleString()})`
                        : ''}
                    </td>
                  </tr>
                </tbody>
              </table>

              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: '0.5rem',
                  fontSize: '0.92rem',
                  marginBottom: '0.5rem',
                }}
              >
                <span>
                  Total Preparation Cost:{' '}
                  <strong style={{ color: '#fde68a' }}>
                    {plan.totalCost.toLocaleString()} PP
                  </strong>
                </span>
                {!plan.canAffordRequested && (
                  <span style={{ color: '#fca5a5', fontSize: '0.84rem' }}>
                    Need {plan.shortfallForRequested.toLocaleString()} more PP — lower amounts or
                    pick an affordable preset.
                  </span>
                )}
              </div>

              <div className="mst-prep-actions">
                <div className="mst-prep-actions-group">
                  <button
                    type="button"
                    className="mst-prep-btn-primary"
                    disabled={
                      restoring ||
                      joining ||
                      plan.totalCost <= 0 ||
                      !plan.canAffordRequested
                    }
                    onClick={() => void handleConfirmRestoration()}
                  >
                    {restoring
                      ? 'Restoring Vault…'
                      : `Confirm Restoration${
                          plan.totalCost > 0 ? ` (${plan.totalCost.toLocaleString()} PP)` : ''
                        }`}
                  </button>
                  {plan.totalCost > 0 && (
                    <button
                      type="button"
                      className="mst-prep-btn-ghost"
                      disabled={restoring || joining}
                      onClick={() => {
                        setHealthQueued(0);
                        setShieldsQueued(0);
                      }}
                    >
                      Reset Selection
                    </button>
                  )}
                </div>

                <div className="mst-prep-actions-group">
                  {!hasRestoredAny && (
                    <button
                      type="button"
                      className="mst-prep-link-btn"
                      disabled={restoring || joining}
                      onClick={() => void handleJoinLiveEvent(true)}
                    >
                      Join Without Restoring
                    </button>
                  )}
                  <button
                    type="button"
                    className="mst-prep-btn-join"
                    disabled={restoring || joining}
                    onClick={() => void handleJoinLiveEvent(false)}
                  >
                    {joining
                      ? 'Joining Live Event…'
                      : `Join Live Event${participationMode === 'offline' ? ' (Offline)' : ''}`}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default LiveEventPrepScreen;
