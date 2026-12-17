import { computeClassFlowHistoryMetrics } from '../liveEventClassFlowHistory';

describe('computeClassFlowHistoryMetrics', () => {
  it('counts sprints completed, work assigned, and approved students', () => {
    const metrics = computeClassFlowHistoryMetrics({
      sprints: [
        {
          sprintId: 's1',
          title: 'Holiday Card',
          status: 'closed',
          assignments: [{ assignmentId: 'a1', title: 'Complete Holiday Card' }],
          rewardsGrantedUids: ['u1'],
          markedCompleteUids: ['u1'],
        },
      ],
      submissions: [
        {
          id: '1',
          sprintId: 's1',
          assignmentId: 'a1',
          assignmentTitle: 'Complete Holiday Card',
          playerId: 'u1',
          playerName: 'Jessie',
          status: 'approved',
        },
        {
          id: '2',
          sprintId: 's1',
          assignmentId: 'a1',
          assignmentTitle: 'Complete Holiday Card',
          playerId: 'u2',
          playerName: 'Melanie Lee',
          status: 'approved',
        },
        {
          id: '3',
          sprintId: 's1',
          assignmentId: 'a1',
          assignmentTitle: 'Complete Holiday Card',
          playerId: 'u3',
          playerName: 'Jayah Lee',
          status: 'submitted',
        },
      ],
      nameById: new Map([
        ['u1', 'Jessie'],
        ['u2', 'Melanie Lee'],
        ['u3', 'Jayah Lee'],
      ]),
    });

    expect(metrics.sprintsRun).toBe(1);
    expect(metrics.sprintsCompleted).toBe(1);
    expect(metrics.workAssigned).toBe(1);
    expect(metrics.workApprovals).toBe(2);
    expect(metrics.studentsApproved).toBe(2);
    expect(metrics.approvedPlayerNames).toEqual(['Jessie', 'Melanie Lee']);
    expect(metrics.sprints[0].approvedPlayerNames).toEqual(['Jessie', 'Melanie Lee']);
  });
});
