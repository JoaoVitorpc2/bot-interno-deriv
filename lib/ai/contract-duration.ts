/**
 * Resolve a contract's shortest valid duration from the live contracts_for
 * metadata. Never assume that one tick (1t) is valid for every symbol/type.
 */
export type DerivDurationUnit = 't' | 's' | 'm' | 'h' | 'd';

export interface ContractDurationBounds {
  contract_type: string;
  min_contract_duration?: string;
  max_contract_duration?: string;
  expiry_type?: string;
}

export interface ResolvedContractDuration {
  duration: number;
  durationUnit: DerivDurationUnit;
  minLabel: string;
  maxLabel: string;
  source: 'contracts_for';
}

interface ParsedDuration {
  value: number;
  unit: DerivDurationUnit;
  label: string;
}

const UNIT_ALIASES: Record<string, DerivDurationUnit> = {
  t: 't', tick: 't', ticks: 't',
  s: 's', second: 's', seconds: 's',
  m: 'm', minute: 'm', minutes: 'm',
  h: 'h', hour: 'h', hours: 'h',
  d: 'd', day: 'd', days: 'd',
};

const TIME_UNIT_SECONDS: Record<Exclude<DerivDurationUnit, 't'>, number> = {
  s: 1,
  m: 60,
  h: 60 * 60,
  d: 24 * 60 * 60,
};

function parseDuration(value: string | undefined, fieldName: string): ParsedDuration {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`A Deriv não informou ${fieldName} em contracts_for.`);
  }

  const normalized = value.trim().toLowerCase();
  const match = normalized.match(/^(\d+(?:\.\d+)?)\s*(ticks?|seconds?|minutes?|hours?|days?|t|s|m|h|d)$/i);
  if (!match) {
    throw new Error(`Formato de duração não reconhecido pela Deriv: "${value}".`);
  }

  const amount = Number(match[1]);
  const unit = UNIT_ALIASES[match[2].toLowerCase()];
  if (!Number.isFinite(amount) || amount <= 0 || !Number.isInteger(amount) || !unit) {
    throw new Error(`Duração inválida informada pela Deriv: "${value}".`);
  }

  return { value: amount, unit, label: `${amount}${unit}` };
}

function comparableValue(duration: ParsedDuration): number | null {
  if (duration.unit === 't') return null;
  return duration.value * TIME_UNIT_SECONDS[duration.unit];
}

/**
 * Deriv exposes minimum and maximum boundaries separately for each symbol and
 * contract type. Use the exact minimum published by the API as the automatic
 * default, after validating that it is within the returned maximum.
 */
export function resolveContractDuration(
  contract: ContractDurationBounds
): ResolvedContractDuration {
  const min = parseDuration(contract.min_contract_duration, 'min_contract_duration');
  const max = parseDuration(contract.max_contract_duration, 'max_contract_duration');

  let ordered: boolean;
  if (min.unit === max.unit) {
    ordered = min.value <= max.value;
  } else if (min.unit === 't' || max.unit === 't') {
    throw new Error(
      `A Deriv retornou limites incompatíveis (${min.label} a ${max.label}) para ${contract.contract_type}.`
    );
  } else {
    ordered = (comparableValue(min) ?? Infinity) <= (comparableValue(max) ?? -Infinity);
  }

  if (!ordered) {
    throw new Error(
      `A duração mínima ${min.label} excede a máxima ${max.label} para ${contract.contract_type}.`
    );
  }

  return {
    duration: min.value,
    durationUnit: min.unit,
    minLabel: min.label,
    maxLabel: max.label,
    source: 'contracts_for',
  };
}

export function isDurationOfferError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  const normalized = message.toLowerCase();
  return normalized.includes('duration') && (
    normalized.includes('not offered') ||
    normalized.includes('not available') ||
    normalized.includes('invalid') ||
    normalized.includes('not allowed') ||
    normalized.includes('minimum') ||
    normalized.includes('maximum')
  );
}
