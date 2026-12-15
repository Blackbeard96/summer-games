/**
 * Training Grounds Quiz System Types
 */

/** Missing = 'multiple_choice' (every question created before matching existed). */
export type TrainingQuestionType = 'multiple_choice' | 'matching';

/** One side of a matching pair: text, an image, or both. */
export interface MatchCardContent {
  text?: string | null;
  imageUrl?: string | null;
}

/** A prompt card and the response card players must drag onto it. Each pair is worth 1 point. */
export interface MatchPair {
  id: string;
  prompt: MatchCardContent;
  response: MatchCardContent;
}

export interface TrainingQuestion {
  id: string;
  prompt: string;
  imageUrl?: string | null;
  questionType?: TrainingQuestionType;
  /** Matching questions only (2–8 pairs). `options` / `correctIndices` are empty for matching. */
  matchPairs?: MatchPair[];
  /** Live Event per-question timer override in seconds; blank = quiz default (longer for matching). */
  timeLimitSeconds?: number | null;
  options: string[]; // Non-empty answer texts in display order (typically 2–6 choices)
  correctIndex?: number; // DEPRECATED: Use correctIndices instead (0-based: 0=A, 1=B, 2=C, 3=D)
  correctIndices: number[]; // Array of indices of correct answers (supports multiple correct answers)
  explanation?: string | null;
  difficulty: 'easy' | 'medium' | 'hard';
  category?: string;
  pointsPP: number; // PP reward for fully correct answer (matching: per correct match)
  pointsXP: number; // XP reward for fully correct answer (matching: per correct match)
  artifactRewards?: string[]; // Array of artifact IDs to grant for correct answer
  order: number; // Order within quiz set
  /** Academic skill IDs assessed by this question (Skill Mastery system). */
  skillIds?: string[];
  createdAt?: any;
  updatedAt?: any;
}

export interface TrainingQuizSet {
  id: string;
  title: string;
  description?: string;
  createdBy: string; // Admin UID
  /** Class (classroom) IDs this CFU is for. Students only see published quizzes assigned to a class they are in. */
  classIds?: string[];
  groupIds?: string[]; // Array of group IDs (optional)
  isPublished: boolean;
  /**
   * When true, hidden from student/admin active lists and live pickers.
   * Still available as a question source when importing into new CFUs.
   * Missing/false = active (backward compatible).
   */
  isArchived?: boolean;
  /**
   * When false, students still see this published CFU but cannot start or submit solo attempts.
   * Missing or true = accepting completions (backward compatible).
   */
  playerCompletionsEnabled?: boolean;
  /**
   * Max completed solo Training Grounds attempts per player.
   * Missing, null, or ≤0 = unlimited. Live Event attempts do not count toward this cap.
   */
  maxAttempts?: number | null;
  questionCount: number; // Denormalized count
  tags?: string[];
  /** If true, quiz can be launched in Live Event Quiz Mode. Default true when undefined. */
  isLiveEventCompatible?: boolean;
  /** Per-question time limit in seconds for live mode. Override default (e.g. 20). */
  timeLimitSeconds?: number;
  /** Academic skills this CFU covers (organizational; questions carry scoring tags). */
  skillIds?: string[];
  /** Display order among CFUs (lower = higher in lists). Missing sorts after numbered items by createdAt. */
  sortOrder?: number;
  /** Set when moved to the Archived folder. */
  archivedAt?: any;
  createdAt: any;
  updatedAt: any;
}

export interface TrainingAttempt {
  id: string;
  userId: string;
  quizSetId: string;
  startedAt: any;
  completedAt?: any;
  /** Points earned: fully correct multiple-choice questions + correct matches. */
  scoreCorrect: number;
  /** Points possible: 1 per multiple-choice question + 1 per matching pair. */
  scoreTotal: number;
  percent: number;
  answers: TrainingAnswer[];
  rewards: {
    ppGained: number;
    xpGained: number;
    bonuses: string[]; // e.g., ['streak', 'perfect']
  };
  mode: 'solo' | 'live'; // Phase 2: 'live' for Kahoot-style
  /** Set when this attempt was synced from a completed Live Event quiz (dedupe + provenance). */
  liveEventSourceSessionId?: string;
}

export interface TrainingAnswer {
  questionId: string;
  selectedIndex?: number; // DEPRECATED: Use selectedIndices instead
  selectedIndices: number[]; // Array of selected answer indices (supports multiple selections)
  isCorrect: boolean; // Fully correct (all correct answers selected, no incorrect)
  partialCredit: number; // 0.0 to 1.0 - percentage credit for partial correctness
  /** Matching only: prompt pair id → response pair id the player placed on it. */
  matchSelections?: Record<string, string>;
  /** Score points earned / possible (matching: correct matches / pairs; otherwise partialCredit / 1). */
  pointsEarned?: number;
  pointsPossible?: number;
  timeSpentMs: number; // Time taken to answer (optional, can be 0)
  /** Denormalized skill tags at answer time (Skill Mastery). */
  skillIds?: string[];
  difficulty?: 'easy' | 'medium' | 'hard';
}

export interface TrainingGroundsStats {
  totalAttempts: number;
  avgScore: number; // Average percentage (0-100)
  bestScore: number; // Best percentage (0-100)
  totalPPFromTraining: number;
  totalXPFromTraining: number;
  streakBest: number; // Best streak of correct answers
  lastAttemptAt?: any;
}

export interface QuizRewardConfig {
  basePP: number;
  baseXP: number;
  streakBonusPP?: number; // Bonus PP every N correct in a row
  streakBonusThreshold?: number; // N correct answers for streak bonus
  perfectScoreBonusPP?: number;
  perfectScoreBonusXP?: number;
}

// Default reward values per difficulty
export const DEFAULT_REWARDS: Record<string, QuizRewardConfig> = {
  easy: {
    basePP: 5,
    baseXP: 5,
    streakBonusPP: 5,
    streakBonusThreshold: 3,
    perfectScoreBonusPP: 20,
    perfectScoreBonusXP: 20,
  },
  medium: {
    basePP: 10,
    baseXP: 10,
    streakBonusPP: 5,
    streakBonusThreshold: 3,
    perfectScoreBonusPP: 20,
    perfectScoreBonusXP: 20,
  },
  hard: {
    basePP: 15,
    baseXP: 15,
    streakBonusPP: 5,
    streakBonusThreshold: 3,
    perfectScoreBonusPP: 20,
    perfectScoreBonusXP: 20,
  },
};

