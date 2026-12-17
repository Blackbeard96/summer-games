import {
  deleteField,
  doc,
  type FieldValue,
  getDoc,
  runTransaction,
  serverTimestamp,
  setDoc,
  Timestamp,
} from 'firebase/firestore';
import { db } from '../firebase';
import { DEFAULT_VAULT_CAPACITY, resolveCanonicalPP } from './playerPowerPoints';
import { getLevelFromXP } from './leveling';
import { parseFirestoreDate, vaultHealthCooldownEnd } from './vaultDisplayNormalize';
import { resolvePlayerClassIdForLiveEvent } from './liveEventEligibility';
import {
  normalizePreEventPrepConfig,
  type PreEventPrepConfig,
} from '../types/liveEventPrep';
import type { SessionPlayer } from './inSessionService';

/**
 * Authoritative Vault restoration exchange rates (shared by VaultStats & Live Event Preparation).
 * Vault Health and Shield recharge are both 1 PP per 1 point restored.
 */
export const VAULT_HEALTH_PP_PER_HP = 1;
export const VAULT_SHIELD_PP_PER_SHIELD = 1;

/** Standard Health restoration increment buttons shown in Pre-Event Preparation. */
export const VAULT_HEALTH_QUICK_INCREMENTS: readonly number[] = [10, 25, 50, 100];

/** Canonical Shield Quick Actions shared between VaultStats and Pre-Event Preparation. */
export const VAULT_SHIELD_QUICK_ACTIONS: ReadonlyArray<{ amount: number; cost: number }> = [
  { amount: 5, cost: 5 * VAULT_SHIELD_PP_PER_SHIELD },
  { amount: 10, cost: 10 * VAULT_SHIELD_PP_PER_SHIELD },
  { amount: 25, cost: 25 * VAULT_SHIELD_PP_PER_SHIELD },
  { amount: 50, cost: 50 * VAULT_SHIELD_PP_PER_SHIELD },
  { amount: 100, cost: 100 * VAULT_SHIELD_PP_PER_SHIELD },
  { amount: 1000, cost: 1000 * VAULT_SHIELD_PP_PER_SHIELD },
];

export interface VaultResourceSnapshot {
  currentPP: number;
  capacity: number;
  vaultHealth: number;
  maxVaultHealth: number;
  shieldStrength: number;
  maxShieldStrength: number;
  vaultHealthCooldown: Date | null;
  hasActiveCooldown: boolean;
}

export function calculateBaseMaxVaultHealth(capacity: number): number {
  return Math.max(0, Math.floor(Math.max(0, Number(capacity) || 0) * 0.1));
}

export function snapshotFromVaultDoc(
  vaultData: Record<string, unknown> | undefined | null,
  studentData?: Record<string, unknown> | undefined | null,
  nowMs: number = Date.now()
): VaultResourceSnapshot {
  const vaultExists = Boolean(vaultData && typeof vaultData === 'object');
  const rawCapacity = vaultExists ? Number(vaultData?.capacity) : NaN;
  const capacity =
    Number.isFinite(rawCapacity) && rawCapacity > 0
      ? Math.floor(rawCapacity)
      : DEFAULT_VAULT_CAPACITY;

  const currentPP = Math.max(
    0,
    Math.floor(
      resolveCanonicalPP({
        vaultExists,
        vaultPP: vaultExists ? (vaultData?.currentPP as number | undefined) : undefined,
        studentPP: studentData?.powerPoints as number | undefined,
      })
    )
  );

  const rawMaxHealth = vaultExists ? Number(vaultData?.maxVaultHealth) : NaN;
  const maxVaultHealth =
    Number.isFinite(rawMaxHealth) && rawMaxHealth > 0
      ? Math.floor(rawMaxHealth)
      : calculateBaseMaxVaultHealth(capacity);

  const rawHealth =
    vaultExists && vaultData?.vaultHealth !== undefined && vaultData?.vaultHealth !== null
      ? Number(vaultData.vaultHealth)
      : maxVaultHealth;
  const vaultHealth = Math.max(
    0,
    Math.min(maxVaultHealth, Number.isFinite(rawHealth) ? Math.floor(rawHealth) : maxVaultHealth)
  );

  const rawMaxShield = vaultExists ? Number(vaultData?.maxShieldStrength) : NaN;
  const maxShieldStrength =
    Number.isFinite(rawMaxShield) && rawMaxShield >= 0 ? Math.floor(rawMaxShield) : 100;

  const rawShield =
    vaultExists && vaultData?.shieldStrength !== undefined && vaultData?.shieldStrength !== null
      ? Number(vaultData.shieldStrength)
      : 0;
  const shieldStrength = Math.max(
    0,
    Math.min(
      maxShieldStrength,
      Number.isFinite(rawShield) ? Math.floor(rawShield) : 0
    )
  );

  const cooldownStart = vaultExists ? parseFirestoreDate(vaultData?.vaultHealthCooldown) : null;
  const hasActiveCooldown = Boolean(
    cooldownStart && vaultHealthCooldownEnd(cooldownStart).getTime() > nowMs
  );

  return {
    currentPP,
    capacity,
    vaultHealth,
    maxVaultHealth,
    shieldStrength,
    maxShieldStrength,
    vaultHealthCooldown: cooldownStart,
    hasActiveCooldown,
  };
}

export interface RestorationPlanRequest {
  healthAmount: number;
  shieldAmount: number;
  allowHealth?: boolean;
  allowShields?: boolean;
}

export interface RestorationPlan {
  missingHealth: number;
  missingShields: number;
  fullHealthCost: number;
  fullShieldCost: number;
  fullTotalCost: number;
  shortfallForFull: number;
  canAffordFull: boolean;
  healthToRestore: number;
  shieldToRestore: number;
  healthCost: number;
  shieldCost: number;
  totalCost: number;
  shortfallForRequested: number;
  canAffordRequested: boolean;
  ppAfter: number;
  healthAfter: number;
  shieldAfter: number;
  maxAffordableHealth: number;
  maxAffordableShields: number;
}

function sanitizeNonNegInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

/**
 * Pure calculation for restoring Vault Health and Shields using authoritative 1:1 pricing.
 * Always clamps requested amounts to missing capacity (never exceeds max).
 */
export function computeRestorationPlan(
  snapshot: VaultResourceSnapshot,
  request: RestorationPlanRequest
): RestorationPlan {
  const allowHealth = request.allowHealth !== false;
  const allowShields = request.allowShields !== false;

  const missingHealth = allowHealth
    ? Math.max(0, snapshot.maxVaultHealth - snapshot.vaultHealth)
    : 0;
  const missingShields = allowShields
    ? Math.max(0, snapshot.maxShieldStrength - snapshot.shieldStrength)
    : 0;

  const fullHealthCost = missingHealth * VAULT_HEALTH_PP_PER_HP;
  const fullShieldCost = missingShields * VAULT_SHIELD_PP_PER_SHIELD;
  const fullTotalCost = fullHealthCost + fullShieldCost;
  const shortfallForFull = Math.max(0, fullTotalCost - snapshot.currentPP);

  const healthToRestore = Math.min(missingHealth, sanitizeNonNegInt(request.healthAmount));
  const shieldToRestore = Math.min(missingShields, sanitizeNonNegInt(request.shieldAmount));

  const healthCost = healthToRestore * VAULT_HEALTH_PP_PER_HP;
  const shieldCost = shieldToRestore * VAULT_SHIELD_PP_PER_SHIELD;
  const totalCost = healthCost + shieldCost;
  const shortfallForRequested = Math.max(0, totalCost - snapshot.currentPP);
  const canAffordRequested = totalCost <= snapshot.currentPP;

  const maxAffordableHealth = Math.min(
    missingHealth,
    Math.floor(snapshot.currentPP / VAULT_HEALTH_PP_PER_HP)
  );
  const maxAffordableShields = Math.min(
    missingShields,
    Math.floor(snapshot.currentPP / VAULT_SHIELD_PP_PER_SHIELD)
  );

  return {
    missingHealth,
    missingShields,
    fullHealthCost,
    fullShieldCost,
    fullTotalCost,
    shortfallForFull,
    canAffordFull: shortfallForFull === 0 && fullTotalCost > 0,
    healthToRestore,
    shieldToRestore,
    healthCost,
    shieldCost,
    totalCost,
    shortfallForRequested,
    canAffordRequested,
    ppAfter: Math.max(0, snapshot.currentPP - totalCost),
    healthAfter: snapshot.vaultHealth + healthToRestore,
    shieldAfter: snapshot.shieldStrength + shieldToRestore,
    maxAffordableHealth,
    maxAffordableShields,
  };
}

/**
 * Compute Health and Shield targets for the built-in preparation presets.
 */
export function computePresetTargets(
  snapshot: VaultResourceSnapshot,
  preset: 'health_first' | 'shields_first' | 'full_all',
  options?: { allowHealth?: boolean; allowShields?: boolean }
): { healthAmount: number; shieldAmount: number } {
  const allowHealth = options?.allowHealth !== false;
  const allowShields = options?.allowShields !== false;
  const missingHealth = allowHealth
    ? Math.max(0, snapshot.maxVaultHealth - snapshot.vaultHealth)
    : 0;
  const missingShields = allowShields
    ? Math.max(0, snapshot.maxShieldStrength - snapshot.shieldStrength)
    : 0;

  if (preset === 'full_all') {
    return { healthAmount: missingHealth, shieldAmount: missingShields };
  }

  let budget = Math.max(0, snapshot.currentPP);
  if (preset === 'health_first') {
    const healthAmount = Math.min(missingHealth, Math.floor(budget / VAULT_HEALTH_PP_PER_HP));
    budget -= healthAmount * VAULT_HEALTH_PP_PER_HP;
    const shieldAmount = Math.min(
      missingShields,
      Math.floor(budget / VAULT_SHIELD_PP_PER_SHIELD)
    );
    return { healthAmount, shieldAmount };
  }

  const shieldAmount = Math.min(
    missingShields,
    Math.floor(budget / VAULT_SHIELD_PP_PER_SHIELD)
  );
  budget -= shieldAmount * VAULT_SHIELD_PP_PER_SHIELD;
  const healthAmount = Math.min(missingHealth, Math.floor(budget / VAULT_HEALTH_PP_PER_HP));
  return { healthAmount, shieldAmount };
}

export interface LowResourceWarnings {
  show: boolean;
  lowHealth: boolean;
  lowShields: boolean;
  healthPercent: number;
  shieldPercent: number;
  healthThreshold: number;
  shieldThreshold: number;
}

export function computeLowResourceWarnings(
  snapshot: VaultResourceSnapshot,
  config: PreEventPrepConfig
): LowResourceWarnings {
  const healthPercent =
    snapshot.maxVaultHealth > 0
      ? (snapshot.vaultHealth / snapshot.maxVaultHealth) * 100
      : 100;
  const shieldPercent =
    snapshot.maxShieldStrength > 0
      ? (snapshot.shieldStrength / snapshot.maxShieldStrength) * 100
      : 100;
  const lowHealth =
    snapshot.maxVaultHealth > 0 && healthPercent < config.lowHealthWarningPercent;
  const lowShields =
    snapshot.maxShieldStrength > 0 && shieldPercent < config.lowShieldWarningPercent;
  return {
    show: config.showLowResourceWarnings && (lowHealth || lowShields),
    lowHealth,
    lowShields,
    healthPercent,
    shieldPercent,
    healthThreshold: config.lowHealthWarningPercent,
    shieldThreshold: config.lowShieldWarningPercent,
  };
}

export function createRestorationTransactionId(userId: string, eventId?: string): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  const prefix = eventId ? `prep_${eventId.slice(0, 12)}` : 'vault_restore';
  return `${prefix}_${userId.slice(0, 8)}_${rand}`;
}

export function formatRestorationNotes(params: {
  healthRestored: number;
  shieldRestored: number;
  totalCost: number;
  eventName?: string;
}): string {
  const parts: string[] = [];
  if (params.healthRestored > 0) {
    parts.push(`Restored ${params.healthRestored.toLocaleString()} Vault Health`);
  }
  if (params.shieldRestored > 0) {
    const verb = parts.length === 0 ? 'Recharged' : 'recharged';
    parts.push(`${verb} ${params.shieldRestored.toLocaleString()} Shields`);
  }
  const action = parts.join(' and ');
  const context = params.eventName ? ` before joining ${params.eventName}` : '';
  return `${action}${context}. Cost: ${params.totalCost.toLocaleString()} PP.`;
}

export type VaultRestorationErrorCode =
  | 'INVALID_AUTH'
  | 'INVALID_REQUEST'
  | 'VAULT_NOT_FOUND'
  | 'EVENT_NOT_FOUND'
  | 'EVENT_CLOSED'
  | 'PREP_DISABLED'
  | 'RESOURCE_DISABLED'
  | 'ALREADY_JOINED'
  | 'INSUFFICIENT_PP'
  | 'COOLDOWN_CONFIRM_REQUIRED'
  | 'TRANSACTION_FAILED';

export interface ExecuteVaultRestorationParams {
  userId: string;
  healthAmount: number;
  shieldAmount: number;
  transactionId: string;
  /** Optional Live Event context for validation and transaction logging. */
  eventId?: string;
  eventName?: string;
  /** Must be true when restoring health while vaultHealthCooldown is active. */
  confirmClearCooldown?: boolean;
}

export interface ExecuteVaultRestorationResult {
  ok: boolean;
  skipped?: boolean;
  noOp?: boolean;
  transactionId: string;
  healthRestored: number;
  shieldRestored: number;
  ppSpent: number;
  previous?: VaultResourceSnapshot;
  next?: VaultResourceSnapshot;
  notes?: string;
  errorCode?: VaultRestorationErrorCode;
  error?: string;
}

class RestorationError extends Error {
  code: VaultRestorationErrorCode;
  constructor(code: VaultRestorationErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * Atomically restore Vault Health and/or recharge Shields from permanent PP.
 * - Reads authoritative vault, student, optional event room, and idempotency receipt inside one transaction.
 * - Recomputes cost server-side from authoritative 1:1 rates (never trusts client cost or stale perk-inflated UI state).
 * - Updates vaults/{uid}, students/{uid}, and appends students/{uid}/ppHistory/{transactionId} atomically.
 * - Best-effort mirrors users/{uid}.powerPoints, ppLedger/{transactionId}, and inSessionRooms/{eventId}/prepLogs/{transactionId}.
 */
export async function executeVaultRestoration(
  params: ExecuteVaultRestorationParams
): Promise<ExecuteVaultRestorationResult> {
  const { userId, transactionId, eventId, eventName, confirmClearCooldown } = params;

  if (!userId || typeof userId !== 'string') {
    return {
      ok: false,
      transactionId,
      healthRestored: 0,
      shieldRestored: 0,
      ppSpent: 0,
      errorCode: 'INVALID_AUTH',
      error: 'You must be signed in to restore Vault resources.',
    };
  }
  if (!transactionId || typeof transactionId !== 'string') {
    return {
      ok: false,
      transactionId: '',
      healthRestored: 0,
      shieldRestored: 0,
      ppSpent: 0,
      errorCode: 'INVALID_REQUEST',
      error: 'Missing transaction identifier.',
    };
  }

  const requestedHealth = sanitizeNonNegInt(params.healthAmount);
  const requestedShields = sanitizeNonNegInt(params.shieldAmount);
  if (requestedHealth === 0 && requestedShields === 0) {
    return {
      ok: true,
      noOp: true,
      transactionId,
      healthRestored: 0,
      shieldRestored: 0,
      ppSpent: 0,
    };
  }

  const vaultRef = doc(db, 'vaults', userId);
  const studentRef = doc(db, 'students', userId);
  const userRef = doc(db, 'users', userId);
  const receiptRef = doc(db, 'students', userId, 'ppHistory', transactionId);
  const roomRef = eventId ? doc(db, 'inSessionRooms', eventId) : null;
  const presenceRef = eventId
    ? doc(db, 'inSessionRooms', eventId, 'players', userId)
    : null;

  try {
    const txOutcome = await runTransaction(db, async (tx) => {
      // PHASE 1: ALL READS FIRST
      const [receiptSnap, vaultSnap, studentSnap, roomSnap, presenceSnap] = await Promise.all([
        tx.get(receiptRef),
        tx.get(vaultRef),
        tx.get(studentRef),
        roomRef ? tx.get(roomRef) : Promise.resolve(null),
        presenceRef ? tx.get(presenceRef) : Promise.resolve(null),
      ]);

      // Idempotency guard: already applied
      if (receiptSnap.exists()) {
        const existing = receiptSnap.data() as Record<string, unknown>;
        return {
          skipped: true as const,
          healthRestored:
            Math.max(0, Number(existing.newHealth || 0) - Number(existing.previousHealth || 0)) || 0,
          shieldRestored:
            Math.max(0, Number(existing.newShield || 0) - Number(existing.previousShield || 0)) || 0,
          ppSpent: Math.abs(Number(existing.amount || 0)),
          notes: typeof existing.notes === 'string' ? existing.notes : undefined,
        };
      }

      if (!vaultSnap.exists()) {
        throw new RestorationError('VAULT_NOT_FOUND', 'Vault record not found.');
      }

      let allowHealth = true;
      let allowShields = true;
      let resolvedEventName = eventName;

      if (eventId) {
        if (!roomSnap || !roomSnap.exists()) {
          throw new RestorationError(
            'EVENT_NOT_FOUND',
            'This Live Event is no longer available.'
          );
        }
        const roomData = roomSnap.data() as Record<string, unknown>;
        const status = String(roomData.status || '');
        if (status !== 'live' && status !== 'active' && status !== 'open') {
          throw new RestorationError(
            'EVENT_CLOSED',
            'This Live Event has closed. Previously confirmed Vault restorations remain saved.'
          );
        }
        const players = Array.isArray(roomData.players)
          ? (roomData.players as Array<{ userId?: string }>)
          : [];
        const isInPlayers = players.some((p) => p?.userId === userId);
        if (isInPlayers || (presenceSnap && presenceSnap.exists())) {
          throw new RestorationError(
            'ALREADY_JOINED',
            'You have already joined this Live Event. Pre-Event Preparation is only available before initial entry.'
          );
        }
        const prepConfig = normalizePreEventPrepConfig(
          roomData.preEventPrepConfig,
          typeof roomData.liveEventMode === 'string' ? roomData.liveEventMode : undefined
        );
        if (!prepConfig.enabled) {
          throw new RestorationError(
            'PREP_DISABLED',
            'Pre-Event Preparation is disabled for this Live Event.'
          );
        }
        allowHealth = prepConfig.allowHealthRestoration;
        allowShields = prepConfig.allowShieldRecharge;
        if (requestedHealth > 0 && !allowHealth) {
          throw new RestorationError(
            'RESOURCE_DISABLED',
            'Health restoration is disabled for this Live Event.'
          );
        }
        if (requestedShields > 0 && !allowShields) {
          throw new RestorationError(
            'RESOURCE_DISABLED',
            'Shield recharge is disabled for this Live Event.'
          );
        }
        if (!resolvedEventName && typeof roomData.className === 'string') {
          resolvedEventName = roomData.className;
        }
      }

      const previous = snapshotFromVaultDoc(
        vaultSnap.data() as Record<string, unknown>,
        studentSnap.exists() ? (studentSnap.data() as Record<string, unknown>) : undefined
      );

      const plan = computeRestorationPlan(previous, {
        healthAmount: requestedHealth,
        shieldAmount: requestedShields,
        allowHealth,
        allowShields,
      });

      if (plan.totalCost === 0) {
        return {
          noOp: true as const,
          previous,
          next: previous,
          healthRestored: 0,
          shieldRestored: 0,
          ppSpent: 0,
        };
      }

      if (!plan.canAffordRequested) {
        throw new RestorationError(
          'INSUFFICIENT_PP',
          `Insufficient PP. Needed ${plan.totalCost.toLocaleString()} PP, but you currently have ${previous.currentPP.toLocaleString()} PP.`
        );
      }

      if (plan.healthToRestore > 0 && previous.hasActiveCooldown && !confirmClearCooldown) {
        throw new RestorationError(
          'COOLDOWN_CONFIRM_REQUIRED',
          'Restoring Vault Health while on cooldown will remove your cooldown protection.'
        );
      }

      const resourceRestored =
        plan.healthToRestore > 0 && plan.shieldToRestore > 0
          ? 'both'
          : plan.healthToRestore > 0
          ? 'health'
          : 'shields';

      const notes = formatRestorationNotes({
        healthRestored: plan.healthToRestore,
        shieldRestored: plan.shieldToRestore,
        totalCost: plan.totalCost,
        eventName: resolvedEventName,
      });

      const createdAt = Timestamp.now();
      const historyEntry = {
        id: transactionId,
        studentId: userId,
        sourceType: 'vaultRestoration' as const,
        sourceId: eventId || 'vault',
        amount: -plan.totalCost,
        createdAt,
        notes,
        transactionId,
        transactionSource: eventId ? 'Live Event Preparation' : 'Vault',
        ...(eventId ? { liveEventId: eventId } : {}),
        ...(resolvedEventName ? { liveEventName: resolvedEventName } : {}),
        resourceRestored,
        previousHealth: previous.vaultHealth,
        newHealth: plan.healthAfter,
        previousShield: previous.shieldStrength,
        newShield: plan.shieldAfter,
        previousPP: previous.currentPP,
        newPP: plan.ppAfter,
        ppSpent: plan.totalCost,
        status: 'completed' as const,
      };

      // PHASE 2: ALL WRITES AFTER READS
      const vaultUpdate: Record<string, FieldValue | number> = {
        currentPP: plan.ppAfter,
      };
      if (plan.healthToRestore > 0) {
        vaultUpdate.vaultHealth = plan.healthAfter;
        vaultUpdate.healthRestoredAt = serverTimestamp();
        if (previous.vaultHealthCooldown) {
          vaultUpdate.vaultHealthCooldown = deleteField();
        }
      }
      if (plan.shieldToRestore > 0) {
        vaultUpdate.shieldStrength = plan.shieldAfter;
      }

      tx.update(vaultRef, vaultUpdate);
      if (studentSnap.exists()) {
        tx.update(studentRef, { powerPoints: plan.ppAfter });
      }
      tx.set(receiptRef, historyEntry);

      const next: VaultResourceSnapshot = {
        ...previous,
        currentPP: plan.ppAfter,
        vaultHealth: plan.healthAfter,
        shieldStrength: plan.shieldAfter,
        vaultHealthCooldown:
          plan.healthToRestore > 0 ? null : previous.vaultHealthCooldown,
        hasActiveCooldown:
          plan.healthToRestore > 0 ? false : previous.hasActiveCooldown,
      };

      return {
        skipped: false as const,
        noOp: false as const,
        previous,
        next,
        healthRestored: plan.healthToRestore,
        shieldRestored: plan.shieldToRestore,
        ppSpent: plan.totalCost,
        notes,
        historyEntry,
      };
    });

    if ('skipped' in txOutcome && txOutcome.skipped) {
      return {
        ok: true,
        skipped: true,
        transactionId,
        healthRestored: txOutcome.healthRestored,
        shieldRestored: txOutcome.shieldRestored,
        ppSpent: txOutcome.ppSpent,
        notes: txOutcome.notes,
      };
    }

    if ('noOp' in txOutcome && txOutcome.noOp) {
      return {
        ok: true,
        noOp: true,
        transactionId,
        healthRestored: 0,
        shieldRestored: 0,
        ppSpent: 0,
        previous: txOutcome.previous,
        next: txOutcome.next,
      };
    }

    // Best-effort mirrors (never fail a committed restoration over secondary display mirrors)
    const mirrorPromises: Promise<unknown>[] = [
      setDoc(userRef, { powerPoints: txOutcome.next.currentPP }, { merge: true }).catch(
        (err) => console.warn('[vaultRestoration] users mirror failed', err)
      ),
      setDoc(doc(db, 'ppLedger', transactionId), txOutcome.historyEntry).catch((err) =>
        console.warn('[vaultRestoration] ppLedger mirror failed (non-fatal)', err)
      ),
    ];

    if (eventId) {
      mirrorPromises.push(
        setDoc(
          doc(db, 'inSessionRooms', eventId, 'prepLogs', transactionId),
          txOutcome.historyEntry
        ).catch((err) =>
          console.warn('[vaultRestoration] event prepLogs mirror failed (non-fatal)', err)
        )
      );
    }

    await Promise.all(mirrorPromises);

    return {
      ok: true,
      transactionId,
      healthRestored: txOutcome.healthRestored,
      shieldRestored: txOutcome.shieldRestored,
      ppSpent: txOutcome.ppSpent,
      previous: txOutcome.previous,
      next: txOutcome.next,
      notes: txOutcome.notes,
    };
  } catch (err) {
    if (err instanceof RestorationError) {
      return {
        ok: false,
        transactionId,
        healthRestored: 0,
        shieldRestored: 0,
        ppSpent: 0,
        errorCode: err.code,
        error: err.message,
      };
    }
    console.error('[vaultRestoration] transaction failed', err);
    return {
      ok: false,
      transactionId,
      healthRestored: 0,
      shieldRestored: 0,
      ppSpent: 0,
      errorCode: 'TRANSACTION_FAILED',
      error:
        err instanceof Error
          ? err.message
          : 'Failed to complete restoration. Please try again.',
    };
  }
}

/**
 * Check whether a user is currently in or has ever previously joined a Live Event session.
 * `leaveSession` removes the user from `inSessionRooms.players` but keeps the presence doc
 * `inSessionRooms/{sessionId}/players/{userId}`, so checking it blocks leave-and-rejoin prep bypasses.
 */
export async function hasUserPreviouslyJoinedSession(
  sessionId: string,
  userId: string,
  sessionPlayers?: Array<{ userId?: string }> | null
): Promise<boolean> {
  if (!sessionId || !userId) return false;
  if (Array.isArray(sessionPlayers) && sessionPlayers.some((p) => p?.userId === userId)) {
    return true;
  }
  try {
    const presenceSnap = await getDoc(doc(db, 'inSessionRooms', sessionId, 'players', userId));
    return presenceSnap.exists();
  } catch (err) {
    console.warn('[vaultRestoration] presence check failed; falling back to players array', err);
    return false;
  }
}

/**
 * Build a `SessionPlayer` payload using the latest authoritative Vault, Student, and User documents.
 * Matches `InSessionBattle.tsx` resource initialization so restored HP, Shields, and PP carry into the room.
 */
export async function buildAuthoritativeSessionPlayer(params: {
  userId: string;
  session: {
    classId?: string | null;
    classIds?: string[];
    inviteAllClasses?: boolean;
    eventType?: 'live_event' | 'universal_event';
    hostUid?: string;
    teacherId?: string;
  };
  userClassrooms: string[];
  fallbackDisplayName?: string | null;
  fallbackPhotoURL?: string | null;
  participationMode?: 'online' | 'offline';
}): Promise<SessionPlayer> {
  const { userId, session, userClassrooms } = params;
  const [studentDoc, userDoc, vaultDoc] = await Promise.all([
    getDoc(doc(db, 'students', userId)),
    getDoc(doc(db, 'users', userId)),
    getDoc(doc(db, 'vaults', userId)),
  ]);

  const studentData = studentDoc.exists() ? (studentDoc.data() as Record<string, unknown>) : {};
  const userData = userDoc.exists() ? (userDoc.data() as Record<string, unknown>) : {};
  const vaultData = vaultDoc.exists() ? (vaultDoc.data() as Record<string, unknown>) : undefined;

  const displayName =
    (typeof userData.displayName === 'string' && userData.displayName.trim()) ||
    (typeof studentData.displayName === 'string' && studentData.displayName.trim()) ||
    (typeof params.fallbackDisplayName === 'string' && params.fallbackDisplayName.trim()) ||
    'Unknown Player';

  const photoURL =
    (typeof userData.photoURL === 'string' && userData.photoURL) ||
    (typeof studentData.photoURL === 'string' && studentData.photoURL) ||
    (typeof params.fallbackPhotoURL === 'string' && params.fallbackPhotoURL) ||
    undefined;

  const playerLevel =
    Number(studentData.level) || getLevelFromXP(Number(studentData.xp) || 0) || 1;
  const plRaw = studentData.powerLevel;
  const powerLevel =
    typeof plRaw === 'number' && Number.isFinite(plRaw) ? Math.floor(plRaw) : null;

  const isHostOfEvent = session.hostUid === userId || session.teacherId === userId;

  const snap = snapshotFromVaultDoc(vaultData, studentData);
  const maxHp = Math.max(100, snap.maxVaultHealth, playerLevel * 10);
  const hp = vaultData
    ? Math.min(snap.vaultHealth, maxHp)
    : maxHp;
  const maxShield = Math.max(100, snap.maxShieldStrength);
  const shield = vaultData ? Math.min(snap.shieldStrength, maxShield) : maxShield;
  const powerPoints = snap.currentPP;

  return {
    userId,
    displayName,
    classId: isHostOfEvent
      ? null
      : resolvePlayerClassIdForLiveEvent(
          userClassrooms,
          session,
          (studentData.classId as string | null) || (studentData.class as string | null) || null
        ),
    ...(photoURL ? { photoURL } : {}),
    level: playerLevel,
    powerLevel,
    powerPoints,
    liveEventStartingPP: powerPoints,
    participationCount: 0,
    movesEarned: isHostOfEvent ? 5 : 0,
    hp,
    maxHp,
    shield,
    maxShield,
    participationPassiveStartedAtMs: Date.now(),
    participationMode: params.participationMode || 'online',
    ...(isHostOfEvent ? { isTeacher: true } : {}),
  };
}
