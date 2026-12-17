/**
 * Exam Mode metrics for Live Event History / Tracking.
 * Score range, mastery (≥85%), and class pass rate.
 */

import type { LiveEventOverviewMetrics, LiveEventParticipantRecord } from '../types/liveEventHistory';

/** Default mastery bar for Live Event exam reports. */
export const EXAM_MASTERY_PERCENT = 85;

/** Default passing bar when exam settings do not define one. */
export const EXAM_PASS_PERCENT_DEFAULT = 70;

export interface ExamScoreMetrics {
  scoreMin: number;
  scoreMax: number;
  scoreRangeLabel: string;
  masteryThreshold: number;
  masteryCount: number;
  masteryRate: number;
  masteryPlayerNames: string[];
  passThreshold: number;
  passCount: number;
  passRate: number;
  scoredCount: number;
}

function scoreOf(p: Pick<LiveEventParticipantRecord, 'accuracy' | 'score'>): number | null {
  if (typeof p.accuracy === 'number' && Number.isFinite(p.accuracy)) return p.accuracy;
  return null;
}

export function resolveExamPassThreshold(examSettings?: Record<string, unknown> | null): number {
  if (!examSettings || typeof examSettings !== 'object') return EXAM_PASS_PERCENT_DEFAULT;
  for (const key of ['passPercent', 'passingPercent', 'passScore', 'passingScore', 'passThreshold']) {
    const n = Number((examSettings as Record<string, unknown>)[key]);
    if (Number.isFinite(n) && n > 0 && n <= 100) return Math.round(n);
  }
  return EXAM_PASS_PERCENT_DEFAULT;
}

/** Pure helper for archive + unit tests. */
export function computeExamScoreMetrics(
  participants: Array<Pick<LiveEventParticipantRecord, 'playerName' | 'userId' | 'accuracy' | 'score'>>,
  opts?: { passThreshold?: number; masteryThreshold?: number }
): ExamScoreMetrics | null {
  const masteryThreshold = opts?.masteryThreshold ?? EXAM_MASTERY_PERCENT;
  const passThreshold = opts?.passThreshold ?? EXAM_PASS_PERCENT_DEFAULT;
  const scored = participants
    .map((p) => ({
      name: p.playerName || p.userId || 'Player',
      score: scoreOf(p),
    }))
    .filter((p): p is { name: string; score: number } => p.score != null);

  if (scored.length === 0) return null;

  const scores = scored.map((p) => p.score);
  const scoreMin = Math.round(Math.min(...scores) * 10) / 10;
  const scoreMax = Math.round(Math.max(...scores) * 10) / 10;
  const masteryPlayers = scored.filter((p) => p.score >= masteryThreshold).sort((a, b) => b.score - a.score);
  const passCount = scored.filter((p) => p.score >= passThreshold).length;
  const masteryCount = masteryPlayers.length;
  const scoredCount = scored.length;

  return {
    scoreMin,
    scoreMax,
    scoreRangeLabel: scoreMin === scoreMax ? `${scoreMin}%` : `${scoreMin}% – ${scoreMax}%`,
    masteryThreshold,
    masteryCount,
    masteryRate: Math.round((masteryCount / scoredCount) * 1000) / 10,
    masteryPlayerNames: masteryPlayers.map((p) => p.name),
    passThreshold,
    passCount,
    passRate: Math.round((passCount / scoredCount) * 1000) / 10,
    scoredCount,
  };
}

export function applyExamScoreMetricsToOverview(
  overview: LiveEventOverviewMetrics,
  metrics: ExamScoreMetrics
): LiveEventOverviewMetrics {
  return {
    ...overview,
    examScoreMin: metrics.scoreMin,
    examScoreMax: metrics.scoreMax,
    examScoreRangeLabel: metrics.scoreRangeLabel,
    examMasteryThreshold: metrics.masteryThreshold,
    examMasteryCount: metrics.masteryCount,
    examMasteryRate: metrics.masteryRate,
    examMasteryPlayerNames: metrics.masteryPlayerNames,
    examPassThreshold: metrics.passThreshold,
    examPassCount: metrics.passCount,
    examPassRate: metrics.passRate,
  };
}

export function applyExamMasteryFlagToParticipants(
  participants: LiveEventParticipantRecord[],
  masteryThreshold = EXAM_MASTERY_PERCENT
): LiveEventParticipantRecord[] {
  return participants.map((p) => {
    const score = scoreOf(p);
    if (score == null) return p;
    return {
      ...p,
      examReachedMastery: score >= masteryThreshold,
      examScorePercent: score,
    };
  });
}
