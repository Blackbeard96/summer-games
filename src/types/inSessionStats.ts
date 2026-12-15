/**
 * Session statistics types for In-Session Mode
 * Tracks player performance during a session
 */

import type { LiveEventPowerGain } from './playerPowerStats';

export interface SessionStats {
  // Player identification
  playerId: string;
  playerName: string;
  
  // PP tracking
  startingPP: number;
  endingPP: number;
  netPPGained: number; // endingPP - startingPP
  ppSpent: number; // Total PP spent on skills/actions
  ppEarned: number; // PP earned from participation/eliminations
  /** PP already mirrored to vault + students during the session (eliminations, sprint vault bonus) — used at finalize to avoid double credit. */
  vaultPpGrantedMidSession?: number;
  /** Set at session end by host: PP still owed to students/users/vault (participant claims with {@link claimLiveEventSessionEndPendingPp}). */
  sessionEndAccountPpPending?: number;
  sessionEndAccountPpClaimedAt?: unknown;
  /** Set once the session-end transfer has been added to pending, so a repeated finalize cannot add it again. */
  sessionEndTransferRecorded?: boolean;
  /** Set once the eliminated-player halving has been applied, so it is never deducted twice. */
  eliminationPenaltyApplied?: boolean;

  /**
   * Host cannot update other users' `students` docs. Session-end Power stat XP + matching Battle Pass XP
   * are written here; the participant applies them with {@link claimLiveEventSessionEndPowerAndBattlePass}.
   */
  sessionEndBattlePassXpPending?: number;
  sessionEndPowerGainPending?: LiveEventPowerGain;
  sessionEndPowerBpClaimedAt?: unknown;
  /** Host writes final Top 3 placement here; player self-claims daily win challenge credit. */
  sessionEndWinChallengePlacementPending?: number;
  sessionEndWinChallengeClaimedAt?: unknown;
  /** Host queues participate_live_event daily challenge; player self-claims (host cannot write other students' challenges). */
  sessionEndParticipateChallengePending?: boolean;
  sessionEndParticipateChallengeClaimedAt?: unknown;

  // Participation tracking
  participationEarned: number; // Total participation points earned
  movesEarned: number; // Moves earned from participation
  /** Aggregated participation volume by battle energy type (Physical/Mental/Emotional/Spiritual). */
  participationEnergyTotals?: Record<string, number>;
  /** Season 1: consecutive successful participation awards (for battle-log streak). */
  consecutiveParticipationAwards?: number;
  /** Season 1: last displayed streak count (optional, for dedupe). */
  lastLoggedStreakCount?: number;

  // Combat stats
  eliminations: number; // Number of players eliminated by this player
  eliminatedBy?: string; // ID of player who eliminated this player (if eliminated)
  isEliminated: boolean; // Whether this player was eliminated
  damageDealt: number; // Total damage dealt to other players
  damageTaken: number; // Total damage taken from other players
  healingGiven: number; // Total healing given (if applicable)
  healingReceived: number; // Total healing received (if applicable)
  
  // Skill usage
  skillsUsed: Array<{
    skillId: string;
    skillName: string;
    count: number; // How many times this skill was used
    /** Physical / Mental / Emotional / Spiritual */
    energyType?: string;
    totalDamage?: number; // Total damage dealt with this skill
    totalHealing?: number; // Total healing with this skill
  }>;
  totalSkillsUsed: number; // Total number of skill activations
  
  // Session metadata
  sessionId: string;
  sessionStartTime: any; // Firestore Timestamp
  sessionEndTime: any; // Firestore Timestamp
  sessionDuration: number; // Duration in seconds
  
  // Optional: MVP badges
  badges?: Array<{
    type: 'most_pp' | 'most_eliminations' | 'most_participation' | 'most_damage' | 'survivor';
    label: string;
  }>;
}

/** Quiz awards snapshot (stored when a quiz completes, shown in Live Event summary). */
export interface QuizAwardsPlacement {
  place: string;   // e.g. "1st", "2nd", "Top 5"
  pp: number;
  xp: number;
  artifactName?: string;
}

export interface QuizAwardsSnapshot {
  quizTitle?: string;
  placements: QuizAwardsPlacement[];
}

/** One Class Flow sprint inferred from battle log (+ optional room snapshot at end). */
export interface SessionSprintActivitySummary {
  title: string;
  /** Players who earned sprint rewards (names from battle log lines). */
  completedPlayerNames: string[];
  /** When the host used bulk grant, the announced count (names may be absent from the log). */
  bulkCompletionsAnnounced?: number;
  /** From incomplete sprint penalty log line. */
  incompletePenaltyPlayerCount?: number;
  /** Sprint window was closed before clearing. */
  sprintWindowClosed?: boolean;
}

export interface SessionQuizPlayerResultSummary {
  playerId: string;
  playerName: string;
  leaderboardScore: number;
  correctAnswers: number;
  rankByScore?: number;
  quizPp: number;
}

export interface SessionQuizActivitySummary {
  quizTitle?: string;
  gameMode?: string;
  gameModeLabel?: string;
  maxLeaderboardScore?: number;
  players: SessionQuizPlayerResultSummary[];
}

/** Timeline-style recap: room mode, sprints, quiz — for Live Event Summary modal. */
export interface SessionActivitySummary {
  sessionModeLabel: string;
  sessionMode?: string;
  sprints: SessionSprintActivitySummary[];
  quiz: SessionQuizActivitySummary | null;
  /** Sprint still present on the room document when the session ended. */
  pendingSprintAtEnd?: {
    title: string;
    status: 'live' | 'closed';
    markedCompleteCount: number;
    rewardsGrantedCount?: number;
    sessionPlayerCount: number;
  };
}

export interface SessionSummary {
  sessionId: string;
  classId: string;
  className: string;
  startedAt: any; // Firestore Timestamp
  endedAt: any; // Firestore Timestamp
  duration: number; // Duration in seconds
  totalPlayers: number;
  stats: { [playerId: string]: SessionStats };
  mvpPlayerId?: string; // Player with most eliminations or most PP
  /** Quiz rewards by placement (if a quiz was run during the event). */
  quizAwardsSnapshot?: QuizAwardsSnapshot;
  /** PP earned from quiz placement per player (uid -> PP), when a quiz was completed. */
  quizPpByPlayer?: Record<string, number>;
  /** Power stat XP granted at session end (per player); shown in summary. */
  liveEventPowerGains?: Record<string, LiveEventPowerGain>;
  /**
   * When there was no session-end Power/BP to grant, this is true (nothing to apply).
   * When rewards were queued on `stats/*` for students to claim, this is false until each player opens the
   * summary / ended room (then claim runs client-side).
   */
  liveEventPowerApplied?: boolean;
  /**
   * Final quiz leaderboard rank (1 = highest score) per player uid, only when the session had
   * a scored live quiz (max leaderboard score > 0). Used for school-wide placement stats.
   */
  liveEventQuizRankByPlayer?: Record<string, number>;
  /** Sprints + quiz recap built at finalize (see `liveEventSessionActivitySummary.ts`). */
  sessionActivity?: SessionActivitySummary;
  /**
   * Work Board progress for the session’s class/period (Expected / available W vs completed).
   * Built at finalize so summaries show Classroom OS work outcomes.
   */
  workSummary?: LiveEventWorkSummary;
  hostUid?: string;
  /** All classes invited to the event (room classId first). */
  classIds?: string[];
  /** Class each student represented, resolved from class rosters at finalize. */
  playerClassIds?: Record<string, string>;
  classNames?: Record<string, string>;
}

/** Work done inside the Live Event itself (Class Flow, exams, live quizzes). */
export interface LiveEventActivityWork {
  id: string;
  kind: 'class_flow' | 'exam' | 'quiz';
  title: string;
  completedPlayerIds: string[];
}

/** Aggregated Work Board outcome for a Live Event summary. */
export interface LiveEventWorkSummary {
  /**
   * Live Event activities students were given. Missing on summaries built before activities were
   * tracked; those summaries only reflect Work Board items.
   */
  activities?: LiveEventActivityWork[];
  /** Students the activities were assigned to (host excluded). */
  activityRosterIds?: string[];
  periodId: string | null;
  periodTitle: string | null;
  /** Sum of available W across roster (what could be completed). */
  availableW: number;
  /** Sum of completed W across roster. */
  completedW: number;
  /** 0–100; completedW / availableW. */
  completionPct: number;
  requiredAvailableW: number;
  requiredCompletedW: number;
  requiredCompletionPct: number;
  byPlayer: Array<{
    playerId: string;
    playerName: string;
    availableW: number;
    completedW: number;
    declaredW: number;
    completionPct: number;
  }>;
}



