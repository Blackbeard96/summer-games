import {
  computeExamScoreMetrics,
  EXAM_MASTERY_PERCENT,
  resolveExamPassThreshold,
} from '../liveEventExamHistoryMetrics';

describe('liveEventExamHistoryMetrics', () => {
  it('computes score range, mastery over 85%, and class pass rate', () => {
    const metrics = computeExamScoreMetrics(
      [
        { userId: '1', playerName: 'A', accuracy: 92 },
        { userId: '2', playerName: 'B', accuracy: 85 },
        { userId: '3', playerName: 'C', accuracy: 70 },
        { userId: '4', playerName: 'D', accuracy: 55 },
      ],
      { passThreshold: 70 }
    );
    expect(metrics).not.toBeNull();
    expect(metrics!.scoreMin).toBe(55);
    expect(metrics!.scoreMax).toBe(92);
    expect(metrics!.scoreRangeLabel).toBe('55% – 92%');
    expect(metrics!.masteryThreshold).toBe(EXAM_MASTERY_PERCENT);
    expect(metrics!.masteryCount).toBe(2);
    expect(metrics!.masteryPlayerNames).toEqual(['A', 'B']);
    expect(metrics!.passCount).toBe(3);
    expect(metrics!.passRate).toBe(75);
  });

  it('reads pass threshold from exam settings when present', () => {
    expect(resolveExamPassThreshold({ passPercent: 65 })).toBe(65);
    expect(resolveExamPassThreshold({})).toBe(70);
  });
});
