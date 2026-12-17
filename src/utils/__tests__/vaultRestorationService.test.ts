import {
  VAULT_HEALTH_PP_PER_HP,
  VAULT_SHIELD_PP_PER_SHIELD,
  VAULT_SHIELD_QUICK_ACTIONS,
  calculateBaseMaxVaultHealth,
  computeLowResourceWarnings,
  computePresetTargets,
  computeRestorationPlan,
  formatRestorationNotes,
  snapshotFromVaultDoc,
  type VaultResourceSnapshot,
} from '../vaultRestorationService';
import {
  defaultPreEventPrepConfig,
  normalizePreEventPrepConfig,
  shouldShowPreEventPrepForEvent,
} from '../../types/liveEventPrep';

function makeSnapshot(overrides: Partial<VaultResourceSnapshot> = {}): VaultResourceSnapshot {
  return {
    currentPP: 4900,
    capacity: 4900,
    vaultHealth: 100,
    maxVaultHealth: 490,
    shieldStrength: 950,
    maxShieldStrength: 8093,
    vaultHealthCooldown: null,
    hasActiveCooldown: false,
    ...overrides,
  };
}

describe('vaultRestorationService', () => {
  describe('pricing constants', () => {
    it('matches canonical 1:1 Vault restoration exchange rates', () => {
      expect(VAULT_HEALTH_PP_PER_HP).toBe(1);
      expect(VAULT_SHIELD_PP_PER_SHIELD).toBe(1);
      expect(VAULT_SHIELD_QUICK_ACTIONS).toEqual([
        { amount: 5, cost: 5 },
        { amount: 10, cost: 10 },
        { amount: 25, cost: 25 },
        { amount: 50, cost: 50 },
        { amount: 100, cost: 100 },
        { amount: 1000, cost: 1000 },
      ]);
    });
  });

  describe('snapshotFromVaultDoc', () => {
    it('uses canonical vault PP even when 0 and student PP is higher', () => {
      const snap = snapshotFromVaultDoc(
        { currentPP: 0, capacity: 2000, vaultHealth: 150, shieldStrength: 300, maxShieldStrength: 900 },
        { powerPoints: 500 }
      );
      expect(snap.currentPP).toBe(0);
      expect(snap.maxVaultHealth).toBe(200);
      expect(snap.vaultHealth).toBe(150);
      expect(snap.shieldStrength).toBe(300);
      expect(snap.maxShieldStrength).toBe(900);
    });

    it('falls back to student PP when vault doc is absent', () => {
      const snap = snapshotFromVaultDoc(undefined, { powerPoints: 750 });
      expect(snap.currentPP).toBe(750);
      expect(snap.capacity).toBe(1000);
      expect(snap.maxVaultHealth).toBe(100);
    });

    it('clamps over-max health and shield fields from legacy docs', () => {
      const snap = snapshotFromVaultDoc({
        currentPP: 1000,
        capacity: 1000,
        maxVaultHealth: 100,
        vaultHealth: 250,
        maxShieldStrength: 500,
        shieldStrength: 999,
      });
      expect(snap.vaultHealth).toBe(100);
      expect(snap.shieldStrength).toBe(500);
    });

    it('detects active 4-hour vault health cooldown', () => {
      const now = Date.UTC(2026, 11, 17, 18, 0, 0);
      const activeSnap = snapshotFromVaultDoc(
        { vaultHealthCooldown: new Date(now - 60 * 60 * 1000) },
        undefined,
        now
      );
      expect(activeSnap.hasActiveCooldown).toBe(true);

      const expiredSnap = snapshotFromVaultDoc(
        { vaultHealthCooldown: new Date(now - 5 * 60 * 60 * 1000) },
        undefined,
        now
      );
      expect(expiredSnap.hasActiveCooldown).toBe(false);
    });

    it('computes base max vault health as 10% of capacity', () => {
      expect(calculateBaseMaxVaultHealth(4900)).toBe(490);
      expect(calculateBaseMaxVaultHealth(1005)).toBe(100);
      expect(calculateBaseMaxVaultHealth(0)).toBe(0);
    });
  });

  describe('computeRestorationPlan — health & shields', () => {
    it('computes partial health and shield restoration matching the spec example', () => {
      const snap = makeSnapshot();
      const plan = computeRestorationPlan(snap, { healthAmount: 390, shieldAmount: 1000 });
      expect(plan.missingHealth).toBe(390);
      expect(plan.missingShields).toBe(7143);
      expect(plan.fullTotalCost).toBe(7533);
      expect(plan.shortfallForFull).toBe(2633);
      expect(plan.canAffordFull).toBe(false);
      expect(plan.healthToRestore).toBe(390);
      expect(plan.shieldToRestore).toBe(1000);
      expect(plan.totalCost).toBe(1390);
      expect(plan.canAffordRequested).toBe(true);
      expect(plan.ppAfter).toBe(3510);
      expect(plan.healthAfter).toBe(490);
      expect(plan.shieldAfter).toBe(1950);
    });

    it('clamps requested amounts so maximum capacity is never exceeded', () => {
      const snap = makeSnapshot({ vaultHealth: 470, maxVaultHealth: 490, shieldStrength: 8000, maxShieldStrength: 8093 });
      const plan = computeRestorationPlan(snap, { healthAmount: 500, shieldAmount: 5000 });
      expect(plan.healthToRestore).toBe(20);
      expect(plan.shieldToRestore).toBe(93);
      expect(plan.healthAfter).toBe(490);
      expect(plan.shieldAfter).toBe(8093);
      expect(plan.totalCost).toBe(113);
    });

    it('returns zero cost when resources are already full', () => {
      const snap = makeSnapshot({ vaultHealth: 490, shieldStrength: 8093 });
      const plan = computeRestorationPlan(snap, { healthAmount: 100, shieldAmount: 100 });
      expect(plan.totalCost).toBe(0);
      expect(plan.healthToRestore).toBe(0);
      expect(plan.shieldToRestore).toBe(0);
      expect(plan.canAffordFull).toBe(false);
    });

    it('flags insufficient PP and never yields negative ppAfter', () => {
      const snap = makeSnapshot({ currentPP: 50 });
      const plan = computeRestorationPlan(snap, { healthAmount: 100, shieldAmount: 0 });
      expect(plan.canAffordRequested).toBe(false);
      expect(plan.shortfallForRequested).toBe(50);
      expect(plan.ppAfter).toBe(0);
      expect(plan.maxAffordableHealth).toBe(50);
      expect(plan.maxAffordableShields).toBe(50);
    });

    it('sanitizes negative, NaN, and fractional inputs', () => {
      const snap = makeSnapshot();
      const plan = computeRestorationPlan(snap, { healthAmount: -25, shieldAmount: 12.9 });
      expect(plan.healthToRestore).toBe(0);
      expect(plan.shieldToRestore).toBe(12);
      const nanPlan = computeRestorationPlan(snap, { healthAmount: Number.NaN, shieldAmount: Number.POSITIVE_INFINITY });
      expect(nanPlan.healthToRestore).toBe(0);
      expect(nanPlan.shieldToRestore).toBe(0);
    });

    it('respects allowHealth and allowShields facilitator toggles', () => {
      const snap = makeSnapshot();
      const noHealth = computeRestorationPlan(snap, { healthAmount: 100, shieldAmount: 50, allowHealth: false });
      expect(noHealth.healthToRestore).toBe(0);
      expect(noHealth.shieldToRestore).toBe(50);
      expect(noHealth.missingHealth).toBe(0);

      const noShields = computeRestorationPlan(snap, { healthAmount: 100, shieldAmount: 50, allowShields: false });
      expect(noShields.healthToRestore).toBe(100);
      expect(noShields.shieldToRestore).toBe(0);
      expect(noShields.missingShields).toBe(0);
    });
  });

  describe('computePresetTargets', () => {
    it('Health First fills health then spends remaining PP on shields', () => {
      const snap = makeSnapshot(); // 4900 PP, missing 390 HP, missing 7143 Shields
      expect(computePresetTargets(snap, 'health_first')).toEqual({
        healthAmount: 390,
        shieldAmount: 4510,
      });
    });

    it('Shields First fills shields then spends remaining PP on health', () => {
      const snap = makeSnapshot();
      expect(computePresetTargets(snap, 'shields_first')).toEqual({
        healthAmount: 0,
        shieldAmount: 4900,
      });

      const richSnap = makeSnapshot({ currentPP: 7300 });
      expect(computePresetTargets(richSnap, 'shields_first')).toEqual({
        healthAmount: 157,
        shieldAmount: 7143,
      });
    });

    it('handles zero PP cleanly', () => {
      const snap = makeSnapshot({ currentPP: 0 });
      expect(computePresetTargets(snap, 'health_first')).toEqual({ healthAmount: 0, shieldAmount: 0 });
      expect(computePresetTargets(snap, 'shields_first')).toEqual({ healthAmount: 0, shieldAmount: 0 });
    });

    it('full_all targets all missing resources regardless of current PP', () => {
      const snap = makeSnapshot();
      expect(computePresetTargets(snap, 'full_all')).toEqual({ healthAmount: 390, shieldAmount: 7143 });
    });
  });

  describe('computeLowResourceWarnings', () => {
    it('triggers warnings below configured threshold', () => {
      const cfg = defaultPreEventPrepConfig('class_flow');
      const snap = makeSnapshot(); // 20.4% HP, 11.7% Shields
      const warn = computeLowResourceWarnings(snap, cfg);
      expect(warn.show).toBe(true);
      expect(warn.lowHealth).toBe(true);
      expect(warn.lowShields).toBe(true);
    });

    it('suppresses warnings when showLowResourceWarnings is false or above threshold', () => {
      const cfg = { ...defaultPreEventPrepConfig('class_flow'), showLowResourceWarnings: false };
      expect(computeLowResourceWarnings(makeSnapshot(), cfg).show).toBe(false);

      const healthy = makeSnapshot({ vaultHealth: 400, shieldStrength: 5000 });
      expect(computeLowResourceWarnings(healthy, defaultPreEventPrepConfig('class_flow')).show).toBe(false);
    });

    it('respects custom warning thresholds', () => {
      const cfg = normalizePreEventPrepConfig({ lowHealthWarningPercent: 50, lowShieldWarningPercent: 10 });
      const snap = makeSnapshot({ vaultHealth: 200, maxVaultHealth: 490, shieldStrength: 1000, maxShieldStrength: 8093 });
      const warn = computeLowResourceWarnings(snap, cfg);
      expect(warn.lowHealth).toBe(true);
      expect(warn.lowShields).toBe(false);
    });
  });

  describe('preEventPrepConfig & entry gating', () => {
    it('defaults enabled for Vault-using modes and disabled for exam mode', () => {
      expect(defaultPreEventPrepConfig('class_flow').enabled).toBe(true);
      expect(defaultPreEventPrepConfig('quiz').enabled).toBe(true);
      expect(defaultPreEventPrepConfig('exam').enabled).toBe(false);
    });

    it('only shows prep on first-time non-host entry when enabled', () => {
      const enabledCfg = defaultPreEventPrepConfig('class_flow');
      expect(shouldShowPreEventPrepForEvent(enabledCfg, { isHost: false, isAlreadyInSession: false, hasPreviouslyJoined: false })).toBe(true);
      expect(shouldShowPreEventPrepForEvent(enabledCfg, { isHost: true, isAlreadyInSession: false, hasPreviouslyJoined: false })).toBe(false);
      expect(shouldShowPreEventPrepForEvent(enabledCfg, { isHost: false, isAlreadyInSession: true, hasPreviouslyJoined: true })).toBe(false);
      // Leave and rejoin same event: presence doc persists -> hasPreviouslyJoined is true -> blocked
      expect(shouldShowPreEventPrepForEvent(enabledCfg, { isHost: false, isAlreadyInSession: false, hasPreviouslyJoined: true })).toBe(false);

      const disabledCfg = { ...enabledCfg, enabled: false };
      expect(shouldShowPreEventPrepForEvent(disabledCfg, { isHost: false, isAlreadyInSession: false, hasPreviouslyJoined: false })).toBe(false);
    });
  });

  describe('formatRestorationNotes', () => {
    it('formats clear human-readable transaction descriptions', () => {
      expect(
        formatRestorationNotes({ healthRestored: 390, shieldRestored: 0, totalCost: 390, eventName: 'Battle Sprint' })
      ).toBe('Restored 390 Vault Health before joining Battle Sprint. Cost: 390 PP.');

      expect(
        formatRestorationNotes({ healthRestored: 0, shieldRestored: 1000, totalCost: 1000, eventName: 'Battle Sprint' })
      ).toBe('Recharged 1,000 Shields before joining Battle Sprint. Cost: 1,000 PP.');

      expect(
        formatRestorationNotes({ healthRestored: 100, shieldRestored: 250, totalCost: 350, eventName: 'Period 2' })
      ).toBe('Restored 100 Vault Health and recharged 250 Shields before joining Period 2. Cost: 350 PP.');
    });
  });
});
