import type { TrainingAttempt, TrainingQuizSet } from '../../types/trainingGrounds';
import {
  countCompletedSoloAttempts,
  getTrainingQuizMaxAttempts,
  hasReachedTrainingQuizAttemptLimit,
} from '../trainingGroundsService';

const quiz = (maxAttempts?: number | null): TrainingQuizSet =>
  ({
    id: 'q1',
    title: 'Test',
    createdBy: 'a',
    isPublished: true,
    questionCount: 1,
    createdAt: null,
    updatedAt: null,
    maxAttempts,
  }) as TrainingQuizSet;

const attempt = (partial: Partial<TrainingAttempt>): TrainingAttempt =>
  ({
    id: 'a',
    userId: 'u',
    quizSetId: 'q1',
    startedAt: new Date(),
    scoreCorrect: 1,
    scoreTotal: 1,
    percent: 100,
    answers: [],
    rewards: { ppGained: 0, xpGained: 0, bonuses: [] },
    mode: 'solo',
    ...partial,
  }) as TrainingAttempt;

describe('Training Grounds max attempts', () => {
  it('treats missing or non-positive maxAttempts as unlimited', () => {
    expect(getTrainingQuizMaxAttempts(quiz())).toBeNull();
    expect(getTrainingQuizMaxAttempts(quiz(null))).toBeNull();
    expect(getTrainingQuizMaxAttempts(quiz(0))).toBeNull();
    expect(getTrainingQuizMaxAttempts(quiz(-2))).toBeNull();
    expect(getTrainingQuizMaxAttempts(quiz(3))).toBe(3);
  });

  it('counts only completed solo attempts', () => {
    const attempts = [
      attempt({ completedAt: new Date(), mode: 'solo' }),
      attempt({ completedAt: new Date(), mode: 'live' }),
      attempt({ completedAt: new Date(), liveEventSourceSessionId: 's1' }),
      attempt({ mode: 'solo' }), // incomplete
    ];
    expect(countCompletedSoloAttempts(attempts)).toBe(1);
  });

  it('blocks when solo completions reach the limit', () => {
    const attempts = [
      attempt({ completedAt: new Date() }),
      attempt({ completedAt: new Date() }),
    ];
    expect(hasReachedTrainingQuizAttemptLimit(quiz(2), attempts)).toBe(true);
    expect(hasReachedTrainingQuizAttemptLimit(quiz(3), attempts)).toBe(false);
    expect(hasReachedTrainingQuizAttemptLimit(quiz(null), attempts)).toBe(false);
  });
});
