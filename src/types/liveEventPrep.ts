import { isExamLiveEventMode } from './liveEventExam';

export interface PreEventPrepConfig {
  /** When enabled, players see the Pre-Event Preparation screen before their first join. */
  enabled: boolean;
  allowHealthRestoration: boolean;
  allowShieldRecharge: boolean;
  allowCustomRecharge: boolean;
  showLowResourceWarnings: boolean;
  /** Percentage threshold (0-100) below which a non-blocking low-health warning is shown. */
  lowHealthWarningPercent: number;
  /** Percentage threshold (0-100) below which a non-blocking low-shield warning is shown. */
  lowShieldWarningPercent: number;
}

export const DEFAULT_LOW_RESOURCE_WARNING_PERCENT = 25;

export function defaultPreEventPrepConfig(liveEventMode?: string | null): PreEventPrepConfig {
  const usesVault = !isExamLiveEventMode(liveEventMode ?? undefined);
  return {
    enabled: usesVault,
    allowHealthRestoration: true,
    allowShieldRecharge: true,
    allowCustomRecharge: true,
    showLowResourceWarnings: true,
    lowHealthWarningPercent: DEFAULT_LOW_RESOURCE_WARNING_PERCENT,
    lowShieldWarningPercent: DEFAULT_LOW_RESOURCE_WARNING_PERCENT,
  };
}

function clampPercent(value: unknown, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(100, Math.round(n)));
}

export function normalizePreEventPrepConfig(
  raw: unknown,
  liveEventMode?: string | null
): PreEventPrepConfig {
  const defaults = defaultPreEventPrepConfig(liveEventMode);
  if (!raw || typeof raw !== 'object') return defaults;
  const r = raw as Partial<PreEventPrepConfig>;
  return {
    enabled: typeof r.enabled === 'boolean' ? r.enabled : defaults.enabled,
    allowHealthRestoration:
      typeof r.allowHealthRestoration === 'boolean'
        ? r.allowHealthRestoration
        : defaults.allowHealthRestoration,
    allowShieldRecharge:
      typeof r.allowShieldRecharge === 'boolean'
        ? r.allowShieldRecharge
        : defaults.allowShieldRecharge,
    allowCustomRecharge:
      typeof r.allowCustomRecharge === 'boolean'
        ? r.allowCustomRecharge
        : defaults.allowCustomRecharge,
    showLowResourceWarnings:
      typeof r.showLowResourceWarnings === 'boolean'
        ? r.showLowResourceWarnings
        : defaults.showLowResourceWarnings,
    lowHealthWarningPercent: clampPercent(
      r.lowHealthWarningPercent,
      defaults.lowHealthWarningPercent
    ),
    lowShieldWarningPercent: clampPercent(
      r.lowShieldWarningPercent,
      defaults.lowShieldWarningPercent
    ),
  };
}

export function shouldShowPreEventPrepForEvent(
  config: PreEventPrepConfig,
  options: {
    isHost: boolean;
    isAlreadyInSession: boolean;
    hasPreviouslyJoined: boolean;
  }
): boolean {
  if (!config.enabled) return false;
  if (options.isHost) return false;
  if (options.isAlreadyInSession) return false;
  if (options.hasPreviouslyJoined) return false;
  return true;
}

export type PrepPreset = 'custom' | 'health_first' | 'shields_first';
