import React, { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { doc, getDoc, collection, addDoc, serverTimestamp, getDocs } from 'firebase/firestore';
import { db } from '../firebase';
import type { LiveEventModeType, EnergyType } from '../types/season1';
import { getEnergyTypeForMode } from '../utils/season1Energy';
import {
  battleEnergyDisplayLabel,
  getBattleEnergyTypeForLiveEventMode,
} from '../constants/energyTypes';
import { buildLiveEventTargeting, type LiveEventType } from '../utils/liveEventEligibility';
import { DEFAULT_LIVE_EVENT_EXAM_SETTINGS } from '../types/liveEventExam';
import {
  defaultPreEventPrepConfig,
  type PreEventPrepConfig,
} from '../types/liveEventPrep';

interface ClassroomOption {
  id: string;
  name: string;
}

const InSessionCreate: React.FC = () => {
  const { currentUser } = useAuth();
  const navigate = useNavigate();
  const [className, setClassName] = useState('');
  const [classId, setClassId] = useState('');
  const [loading, setLoading] = useState(true);
  const [availableClasses, setAvailableClasses] = useState<ClassroomOption[]>([]);
  const [eventType, setEventType] = useState<LiveEventType>('live_event');
  const [selectedClassIds, setSelectedClassIds] = useState<string[]>([]);
  const [inviteAllClasses, setInviteAllClasses] = useState(false);
  const [liveEventMode, setLiveEventMode] = useState<LiveEventModeType>('class_flow');
  const [goalLinkingEnabled, setGoalLinkingEnabled] = useState(true);
  const [neutralEnergyOverride, setNeutralEnergyOverride] = useState<EnergyType>('kinetic');
  const [prepConfig, setPrepConfig] = useState<PreEventPrepConfig>(() =>
    defaultPreEventPrepConfig('class_flow')
  );

  useEffect(() => {
    if (!currentUser) return;

    const fetchUserClass = async () => {
      try {
        const studentRef = doc(db, 'students', currentUser.uid);
        const studentDoc = await getDoc(studentRef);
        
        if (studentDoc.exists()) {
          const studentData = studentDoc.data();
          const userClassId = studentData.classId || studentData.class || '';
          const userClassName = studentData.className || userClassId;
          
          setClassId(userClassId);
          setClassName(userClassName);
          setSelectedClassIds(userClassId ? [userClassId] : []);
        }

        const classesSnap = await getDocs(collection(db, 'classrooms'));
        const classOptions: ClassroomOption[] = classesSnap.docs.map((classDoc) => {
          const data = classDoc.data() as { name?: string; className?: string; title?: string };
          return {
            id: classDoc.id,
            name: data.name || data.className || data.title || classDoc.id,
          };
        });
        classOptions.sort((a, b) => a.name.localeCompare(b.name));
        setAvailableClasses(classOptions);

        setLoading(false);
      } catch (error) {
        console.error('Error fetching user class:', error);
        setLoading(false);
      }
    };

    fetchUserClass();
  }, [currentUser]);

  const handleCreateRoom = async () => {
    if (!currentUser) {
      return;
    }

    const targeting = buildLiveEventTargeting({
      eventType,
      selectedClassId: classId,
      selectedClassIds,
      inviteAllClasses,
    });

    if (targeting.eventType === 'live_event' && !targeting.classId) {
      alert('Class Live Event requires exactly one class.');
      return;
    }

    if (targeting.eventType === 'universal_event' && !targeting.inviteAllClasses && targeting.classIds.length === 0) {
      alert('Universal Event requires at least one invited class or Invite All Classes.');
      return;
    }

    try {
      const energyTypeAwarded =
        liveEventMode === 'neutral_flow'
          ? neutralEnergyOverride
          : getEnergyTypeForMode(liveEventMode);
      const battleEnergyType = getBattleEnergyTypeForLiveEventMode(
        liveEventMode,
        liveEventMode === 'neutral_flow' ? neutralEnergyOverride : undefined
      );

      const roomData = {
        classId: targeting.classId,
        classIds: targeting.classIds,
        inviteAllClasses: targeting.inviteAllClasses,
        eventType: targeting.eventType,
        className:
          targeting.eventType === 'universal_event'
            ? targeting.inviteAllClasses
              ? 'Universal Event (All Classes)'
              : `Universal Event (${targeting.classIds.length} classes)`
            : className,
        teacherId: currentUser.uid,
        hostUid: currentUser.uid,
        status: 'live' as const,
        /** Season 1 — live event taxonomy (defaults safe for older clients). */
        liveEventMode,
        goalLinkingEnabled,
        preEventPrepConfig: prepConfig,
        /** Display + analytics: Physical / Mental / Emotional / Spiritual */
        energyType: battleEnergyType,
        energyTypeAwarded,
        ...(liveEventMode === 'neutral_flow' ? { neutralFlowEnergyType: neutralEnergyOverride } : {}),
        ...(liveEventMode === 'exam'
          ? {
              workType: 'mental',
              examSettings: DEFAULT_LIVE_EVENT_EXAM_SETTINGS,
            }
          : {}),
        players: [{
          userId: currentUser.uid,
          displayName: currentUser.displayName || 'Teacher',
          classId: classId || null,
          photoURL: currentUser.photoURL,
          isReady: true,
          isTeacher: true,
          level: 1,
          powerPoints: 0,
          participationCount: 0,
          movesEarned: 5,
          participationMode: 'online' as const,
          liveEventStartingPP: 0,
          hp: 100,
          maxHp: 100,
          shield: 100,
          maxShield: 100,
        }],
        activeLaws: [],
        battleLog: ['📚 In Session Battle Started!', `🌊 Season 1 mode: ${liveEventMode.replace(/_/g, ' ')}`],
        createdAt: serverTimestamp()
      };

      const docRef = await addDoc(collection(db, 'inSessionRooms'), roomData);
      try {
        const { upsertLiveEventSessionStub } = await import('../utils/liveEventHistoryService');
        await upsertLiveEventSessionStub(docRef.id, roomData as unknown as Record<string, unknown>);
      } catch (stubErr) {
        console.warn('Live Event history stub failed (non-fatal)', stubErr);
      }
      navigate(`/in-session/room/${docRef.id}`);
    } catch (error) {
      console.error('Error creating room:', error);
      alert('Failed to create session room. Please try again.');
    }
  };

  if (loading) {
    return (
      <div style={{ padding: '2rem', textAlign: 'center' }}>
        <div>Loading...</div>
      </div>
    );
  }

  if (!classId && availableClasses.length === 0) {
    return (
      <div style={{ padding: '2rem', maxWidth: '600px', margin: '0 auto', textAlign: 'center' }}>
        <div style={{
          background: 'white',
          border: '2px solid #e5e7eb',
          borderRadius: '1rem',
          padding: '2rem'
        }}>
          <h2 style={{ marginBottom: '1rem' }}>No Class Assigned</h2>
          <p style={{ color: '#6b7280' }}>
            You need at least one class available to create a session room.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div style={{ padding: '2rem', maxWidth: '600px', margin: '0 auto' }}>
      <div style={{
        background: 'white',
        border: '2px solid #e5e7eb',
        borderRadius: '1rem',
        padding: '2rem'
      }}>
        <h2 style={{ marginBottom: '1rem' }}>Create In Session Room</h2>
        <div style={{ marginBottom: '1.5rem' }}>
          <p style={{ color: '#6b7280', marginBottom: '0.5rem' }}>
            Class: <strong>{className}</strong>
          </p>
          <p style={{ color: '#6b7280', fontSize: '0.875rem' }}>
            All students from this class will be able to join and battle each other.
            You can create laws using Power Card moves that all players must follow.
          </p>
        </div>
        <div style={{ marginBottom: '1.25rem', borderTop: '1px solid #e5e7eb', paddingTop: '1rem' }}>
          <label style={{ display: 'block', fontWeight: 600, marginBottom: 8 }}>Event type</label>
          <select
            value={eventType}
            onChange={(e) => {
              const nextType = e.target.value as LiveEventType;
              setEventType(nextType);
              if (nextType === 'live_event') {
                setInviteAllClasses(false);
                if (classId) setSelectedClassIds([classId]);
              }
            }}
            style={{ width: '100%', padding: '0.5rem', borderRadius: 8, border: '1px solid #d1d5db', marginBottom: 10 }}
          >
            <option value="live_event">Class Live Event</option>
            <option value="universal_event">Universal Event</option>
          </select>
          {eventType === 'live_event' ? (
            <>
              <label style={{ display: 'block', fontSize: '0.875rem', fontWeight: 600, marginBottom: 6 }}>
                Class
              </label>
              <select
                value={classId}
                onChange={(e) => {
                  setClassId(e.target.value);
                  const selected = availableClasses.find((cls) => cls.id === e.target.value);
                  setClassName(selected?.name || e.target.value);
                }}
                style={{ width: '100%', padding: '0.5rem', borderRadius: 8, border: '1px solid #d1d5db', marginBottom: 8 }}
              >
                <option value="">Select a class</option>
                {availableClasses.map((cls) => (
                  <option key={cls.id} value={cls.id}>
                    {cls.name}
                  </option>
                ))}
              </select>
              <p style={{ color: '#6b7280', fontSize: '0.875rem', margin: 0 }}>
                Uses one class only. Stored as `classId` + mirrored `classIds` for backward compatibility.
              </p>
            </>
          ) : (
            <div style={{ border: '1px solid #e5e7eb', borderRadius: 8, padding: 10 }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
                <input
                  type="checkbox"
                  checked={inviteAllClasses}
                  onChange={(e) => setInviteAllClasses(e.target.checked)}
                />
                Invite All Classes
              </label>
              {!inviteAllClasses && (
                <div style={{ maxHeight: 160, overflowY: 'auto', border: '1px solid #e5e7eb', borderRadius: 8, padding: 8 }}>
                  {availableClasses.map((cls) => {
                    const checked = selectedClassIds.includes(cls.id);
                    return (
                      <label key={cls.id} style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) => {
                            setSelectedClassIds((prev) =>
                              e.target.checked ? Array.from(new Set([...prev, cls.id])) : prev.filter((id) => id !== cls.id)
                            );
                          }}
                        />
                        <span>{cls.name}</span>
                      </label>
                    );
                  })}
                </div>
              )}
              <p style={{ color: '#6b7280', fontSize: '0.8rem', marginTop: 8, marginBottom: 0 }}>
                Selected classes: {inviteAllClasses ? 'All classes' : selectedClassIds.length}
              </p>
            </div>
          )}
        </div>
        <div style={{ marginBottom: '1.25rem' }}>
          <label style={{ display: 'block', fontWeight: 600, marginBottom: 8 }}>Live event mode (Season 1)</label>
          <select
            value={liveEventMode}
            onChange={(e) => {
              const nextMode = e.target.value as LiveEventModeType;
              setLiveEventMode(nextMode);
              setPrepConfig((prev) => ({
                ...prev,
                enabled: defaultPreEventPrepConfig(nextMode).enabled,
              }));
            }}
            style={{ width: '100%', padding: '0.5rem', borderRadius: 8, border: '1px solid #d1d5db' }}
          >
            <option value="class_flow">Class Flow — {battleEnergyDisplayLabel(getBattleEnergyTypeForLiveEventMode('class_flow'))}</option>
            <option value="battle_royale">Battle Royale — {battleEnergyDisplayLabel(getBattleEnergyTypeForLiveEventMode('battle_royale'))}</option>
            <option value="quiz">Quiz — {battleEnergyDisplayLabel(getBattleEnergyTypeForLiveEventMode('quiz'))}</option>
            <option value="reflection">Reflection — {battleEnergyDisplayLabel(getBattleEnergyTypeForLiveEventMode('reflection'))}</option>
            <option value="goal_setting">Goal Setting — {battleEnergyDisplayLabel(getBattleEnergyTypeForLiveEventMode('goal_setting'))}</option>
            <option value="exam">Exam Mode — {battleEnergyDisplayLabel(getBattleEnergyTypeForLiveEventMode('exam'))}</option>
            <option value="neutral_flow">Neutral Flow — pick track below</option>
          </select>
          <p style={{ margin: '6px 0 0', fontSize: '0.85rem', color: '#4b5563' }}>
            This room awards <strong>{battleEnergyDisplayLabel(getBattleEnergyTypeForLiveEventMode(liveEventMode, liveEventMode === 'neutral_flow' ? neutralEnergyOverride : undefined))}</strong> to Season 1 energy (vault uses legacy kinetic/mental keys under the hood).
          </p>
          {liveEventMode === 'neutral_flow' && (
            <select
              value={neutralEnergyOverride}
              onChange={(e) => setNeutralEnergyOverride(e.target.value as EnergyType)}
              style={{ width: '100%', marginTop: 8, padding: '0.5rem', borderRadius: 8, border: '1px solid #d1d5db' }}
            >
              <option value="kinetic">Physical Energy (kinetic)</option>
              <option value="mental">Mental Energy</option>
              <option value="emotional">Emotional Energy</option>
              <option value="spiritual">Spiritual Energy</option>
            </select>
          )}
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 12, fontSize: '0.9rem' }}>
            <input type="checkbox" checked={goalLinkingEnabled} onChange={(e) => setGoalLinkingEnabled(e.target.checked)} />
            Link player responses to goals (Season 1)
          </label>

          <div
            style={{
              marginTop: 14,
              padding: '0.85rem 1rem',
              borderRadius: 8,
              border: '1px solid #d1d5db',
              background: '#f9fafb',
            }}
          >
            <div style={{ fontWeight: 700, fontSize: '0.9rem', color: '#111827', marginBottom: 6 }}>
              🛡️ Pre-Event Preparation &amp; Vault Restoration
            </div>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: '0.88rem', color: '#1f2937' }}>
              <input
                type="checkbox"
                checked={prepConfig.enabled}
                onChange={(e) => setPrepConfig((prev) => ({ ...prev, enabled: e.target.checked }))}
              />
              Enable Pre-Event Preparation (restore Health &amp; Shields with PP before joining)
            </label>
            {prepConfig.enabled && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8, paddingLeft: 20 }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: '0.84rem', color: '#374151' }}>
                  <input
                    type="checkbox"
                    checked={prepConfig.allowHealthRestoration}
                    onChange={(e) =>
                      setPrepConfig((prev) => ({ ...prev, allowHealthRestoration: e.target.checked }))
                    }
                  />
                  Allow Health Restoration
                </label>
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: '0.84rem', color: '#374151' }}>
                  <input
                    type="checkbox"
                    checked={prepConfig.allowShieldRecharge}
                    onChange={(e) =>
                      setPrepConfig((prev) => ({ ...prev, allowShieldRecharge: e.target.checked }))
                    }
                  />
                  Allow Shield Recharge
                </label>
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: '0.84rem', color: '#374151' }}>
                  <input
                    type="checkbox"
                    checked={prepConfig.allowCustomRecharge}
                    disabled={!prepConfig.allowShieldRecharge}
                    onChange={(e) =>
                      setPrepConfig((prev) => ({ ...prev, allowCustomRecharge: e.target.checked }))
                    }
                  />
                  Allow Custom Recharge Amounts
                </label>
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: '0.84rem', color: '#374151' }}>
                  <input
                    type="checkbox"
                    checked={prepConfig.showLowResourceWarnings}
                    onChange={(e) =>
                      setPrepConfig((prev) => ({ ...prev, showLowResourceWarnings: e.target.checked }))
                    }
                  />
                  Show Low Resource Warnings (below 25%)
                </label>
              </div>
            )}
          </div>
        </div>
        <div style={{ display: 'flex', gap: '1rem' }}>
          <button
            onClick={handleCreateRoom}
            style={{
              background: 'linear-gradient(135deg, #10b981 0%, #059669 100%)',
              color: 'white',
              border: 'none',
              borderRadius: '0.5rem',
              padding: '0.75rem 1.5rem',
              fontSize: '1rem',
              fontWeight: 'bold',
              cursor: 'pointer',
              flex: 1
            }}
          >
            Create Room
          </button>
          <button
            onClick={() => navigate('/live-events')}
            style={{
              background: '#ef4444',
              color: 'white',
              border: 'none',
              borderRadius: '0.5rem',
              padding: '0.75rem 1.5rem',
              fontSize: '1rem',
              fontWeight: 'bold',
              cursor: 'pointer'
            }}
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
};

export default InSessionCreate;







