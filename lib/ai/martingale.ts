export const MARTINGALE_MAX_RECOVERY_STEPS = 2;
export const MARTINGALE_MAX_STAKE_MULTIPLE = 4;
export const MARTINGALE_MAX_SERIES_STAKE_MULTIPLE = 7;

export interface MartingaleRecoveryInput {
  recoveryDebt: number;
  profitRatio: number;
  baseStake: number;
  accountBalance: number;
  seriesStakeExposure: number;
  recoveryStep: number;
}

export interface MartingaleRecoveryQuote {
  stake: number | null;
  maxStake: number;
  remainingSeriesBudget: number;
  reason: string | null;
}

function floorToCents(value: number): number {
  return Math.floor((value + 1e-9) * 100) / 100;
}

function ceilToCents(value: number): number {
  return Math.ceil((value - 1e-9) * 100) / 100;
}

/**
 * Computes a payout-aware recovery stake under immutable demo-only risk caps.
 * The ratio is expected net profit per unit of stake from a fresh base-stake
 * proposal: (payout - ask_price) / ask_price. A later proposal at the selected
 * stake must still be checked before buying.
 */
export function calculateMartingaleRecoveryStake(
  input: MartingaleRecoveryInput
): MartingaleRecoveryQuote {
  const {
    recoveryDebt,
    profitRatio,
    baseStake,
    accountBalance,
    seriesStakeExposure,
    recoveryStep,
  } = input;

  const invalid = [recoveryDebt, profitRatio, baseStake, accountBalance, seriesStakeExposure]
    .some((value) => !Number.isFinite(value));
  if (
    invalid ||
    recoveryDebt <= 0 ||
    profitRatio <= 0 ||
    baseStake <= 0 ||
    accountBalance <= 0 ||
    seriesStakeExposure < 0 ||
    !Number.isInteger(recoveryStep) ||
    recoveryStep < 1
  ) {
    return {
      stake: null,
      maxStake: 0,
      remainingSeriesBudget: 0,
      reason: 'Dados insuficientes ou inválidos para calcular uma recuperação segura.',
    };
  }

  if (recoveryStep > MARTINGALE_MAX_RECOVERY_STEPS) {
    return {
      stake: null,
      maxStake: 0,
      remainingSeriesBudget: 0,
      reason: `Limite de ${MARTINGALE_MAX_RECOVERY_STEPS} etapas de recuperação atingido.`,
    };
  }

  const maxStake = Math.min(
    floorToCents(baseStake * MARTINGALE_MAX_STAKE_MULTIPLE),
    floorToCents(accountBalance * 0.01)
  );
  const maxSeriesExposure = Math.min(
    floorToCents(baseStake * MARTINGALE_MAX_SERIES_STAKE_MULTIPLE),
    floorToCents(accountBalance * 0.03)
  );
  const remainingSeriesBudget = floorToCents(maxSeriesExposure - seriesStakeExposure);
  const allowedStake = Math.min(maxStake, remainingSeriesBudget);

  if (maxStake < baseStake || remainingSeriesBudget < baseStake) {
    return {
      stake: null,
      maxStake,
      remainingSeriesBudget: Math.max(0, remainingSeriesBudget),
      reason: 'O limite de exposição da conta DEMO não comporta nem a stake-base desta recuperação.',
    };
  }

  const requiredStake = ceilToCents(recoveryDebt / profitRatio);
  const stake = Math.max(baseStake, requiredStake);
  if (stake > allowedStake + 1e-9) {
    return {
      stake: null,
      maxStake,
      remainingSeriesBudget: Math.max(0, remainingSeriesBudget),
      reason: `A recuperação exigiria ${stake.toFixed(2)}, acima do limite permitido de ${Math.max(0, allowedStake).toFixed(2)}. A entrada foi bloqueada.`,
    };
  }

  return {
    stake: Number(stake.toFixed(2)),
    maxStake,
    remainingSeriesBudget,
    reason: null,
  };
}
