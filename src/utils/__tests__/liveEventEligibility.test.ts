import { canUserJoinLiveEvent, resolvePlayerClassIdForLiveEvent, buildLiveEventTargeting } from '../liveEventEligibility';

describe('liveEventEligibility', () => {
  it('allows invite-all Universal Events for any student', () => {
    expect(canUserJoinLiveEvent([], { inviteAllClasses: true, eventType: 'universal_event' })).toBe(true);
  });

  it('requires enrollment (or profile class) for class-scoped events', () => {
    expect(canUserJoinLiveEvent([], { classId: 'c1' })).toBe(false);
    expect(canUserJoinLiveEvent(['c1'], { classId: 'c1' })).toBe(true);
    expect(canUserJoinLiveEvent(['c2'], { classId: 'c1', classIds: ['c1'] })).toBe(false);
    expect(canUserJoinLiveEvent(['c1'], { classId: null, classIds: ['c1', 'c2'] })).toBe(true);
  });

  it('resolves the invited class the student is enrolled in first', () => {
    expect(resolvePlayerClassIdForLiveEvent(['c2', 'c1'], { classId: 'c1', classIds: ['c1', 'c2'] })).toBe('c1');
    expect(resolvePlayerClassIdForLiveEvent(['c9'], { classId: 'c1' }, 'c9')).toBe('c9');
  });

  it('mirrors single-class Live Events into classIds', () => {
    expect(buildLiveEventTargeting({ eventType: 'live_event', selectedClassId: 'abc' })).toEqual({
      eventType: 'live_event',
      classId: 'abc',
      classIds: ['abc'],
      inviteAllClasses: false,
    });
  });
});
