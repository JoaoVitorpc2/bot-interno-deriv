interface ClosedPositionLike {
  buy_price: number;
  sell_price: number;
  sell_time: number;
}

export type CapitalAgentStatus = 'INSUFFICIENT_DATA' | 'LEARNING' | 'NO_EDGE' | 'SHADOW_CANDIDATE';

export interface CapitalAgentSnapshot {
  status: CapitalAgentStatus;
  accountBalance: number;
  evaluatedTrades: number;
  trainingTrades: number;
  validationTrades: number;
  referenceStake: number;
  simulatedStakeCeiling: number;
  selectedMultiplier: number | null;
  selectedRecoveryDepth: number | null;
  baselineValidationPnl: number | null;
  candidateValidationPnl: number | null;
  candidateMaxDrawdown: number | null;
  explanation: string;
}

interface NormalizedTrade {
  timestamp: number;
  roi: number;
  observedStake: number;
}

interface PolicyResult {
  netPnl: number;
  maxDrawdown: number;
  lossStreak: number;
  stopped: boolean;
}

interface Policy {
  multiplier: number;
  recoveryDepth: number;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const ordered = [...values].sort((left, right) => left - right);
  const middle = Math.floor(ordered.length / 2);
  return ordered.length % 2 === 0
    ? (ordered[middle - 1] + ordered[middle]) / 2
    : ordered[middle];
}

function normalizeTrades(positions: ClosedPositionLike[]): NormalizedTrade[] {
  return positions
    .filter(
      (position) =>
        Number.isFinite(position.buy_price) &&
        Number.isFinite(position.sell_price) &&
        position.buy_price > 0 &&
        Number.isFinite(position.sell_time)
    )
    .map((position) => ({
      timestamp: position.sell_time,
      roi: (position.sell_price - position.buy_price) / position.buy_price,
      observedStake: position.buy_price,
    }))
    .filter((trade) => Number.isFinite(trade.roi))
    .sort((left, right) => left.timestamp - right.timestamp);
}

/**
 * Replay a capital policy in chronological order. The stake for each trade is
 * selected before that trade's realized return is read, so every update follows
 * a test-then-train sequence. This is strictly a counterfactual shadow model.
 */
function replayPolicy(
  trades: NormalizedTrade[],
  balance: number,
  referenceStake: number,
  stakeCeiling: number,
  policy: Policy,
  startingLossStreak = 0
): PolicyResult {
  let netPnl = 0;
  let peak = 0;
  let maxDrawdown = 0;
  let lossStreak = startingLossStreak;
  let stopped = false;
  const drawdownStop = balance * 0.05;

  for (const trade of trades) {
    const recoveryStep = Math.min(lossStreak, policy.recoveryDepth);
    const simulatedStake = Math.min(
      referenceStake * Math.pow(policy.multiplier, recoveryStep),
      stakeCeiling
    );
    const tradePnl = simulatedStake * trade.roi;

    // The actual outcome is incorporated only after the simulated stake has
    // been determined for this observation.
    netPnl += tradePnl;
    peak = Math.max(peak, netPnl);
    maxDrawdown = Math.max(maxDrawdown, peak - netPnl);
    lossStreak = tradePnl < 0 ? lossStreak + 1 : 0;

    if (maxDrawdown >= drawdownStop) {
      stopped = true;
      break;
    }
  }

  return { netPnl, maxDrawdown, lossStreak, stopped };
}

/**
 * Prequential research agent for stake progression. It searches a bounded
 * action space, learns from chronological closed-trade outcomes, then tests
 * the selected policy on a later holdout segment. It never changes live stake.
 */
export function evaluateCapitalProgression(
  positions: ClosedPositionLike[],
  accountBalance: number
): CapitalAgentSnapshot {
  const balance = Number.isFinite(accountBalance) && accountBalance > 0 ? accountBalance : 0;
  const trades = normalizeTrades(positions);
  const simulatedStakeCeiling = balance > 0 ? balance * 0.005 : 0;
  const preliminaryStake = balance > 0
    ? Math.max(0.01, Math.min(median(trades.map((trade) => trade.observedStake)) || balance * 0.001, balance * 0.001))
    : 0;

  const base: CapitalAgentSnapshot = {
    status: 'INSUFFICIENT_DATA',
    accountBalance: balance,
    evaluatedTrades: trades.length,
    trainingTrades: 0,
    validationTrades: 0,
    referenceStake: preliminaryStake,
    simulatedStakeCeiling,
    selectedMultiplier: null,
    selectedRecoveryDepth: null,
    baselineValidationPnl: null,
    candidateValidationPnl: null,
    candidateMaxDrawdown: null,
    explanation: 'O agente aguarda operações encerradas com preço de compra e resultado verificável. Nenhuma progressão será aplicada à stake real.',
  };

  if (balance <= 0 || trades.length < 12) return base;

  // A small sample is useful for observation, not policy selection. Require a
  // meaningfully larger chronological holdout before comparing progressions.
  if (trades.length < 33) {
    const splitIndex = Math.floor(trades.length * 0.7);
    return {
      ...base,
      status: 'LEARNING',
      trainingTrades: splitIndex,
      validationTrades: trades.length - splitIndex,
      explanation: 'O agente está acumulando histórico. São necessárias pelo menos 33 operações encerradas para formar treino e uma validação temporal mínima; até lá, nenhuma progressão é selecionada.',
    };
  }

  const splitIndex = Math.floor(trades.length * 0.7);
  const training = trades.slice(0, splitIndex);
  const validation = trades.slice(splitIndex);
  if (training.length < 20 || validation.length < 10) {
    return {
      ...base,
      status: 'LEARNING',
      trainingTrades: training.length,
      validationTrades: validation.length,
      explanation: 'A amostra ainda não oferece um trecho de validação suficientemente longo. O agente continua observando sem propor aumento de stake.',
    };
  }

  // Avoid leakage: the reference stake is estimated only from the training
  // partition, never from later validation trades.
  const referenceStake = balance > 0
    ? Math.max(0.01, Math.min(median(training.map((trade) => trade.observedStake)) || balance * 0.001, balance * 0.001))
    : 0;

  // The learner searches a bounded action space. Bounds are immutable safety
  // constraints; the selected multiplier/depth are learned from prior trades.
  const policies: Policy[] = [];
  for (let step = 0; step <= 3; step += 1) {
    for (let index = 0; index <= 19; index += 1) {
      policies.push({ multiplier: Number((1.05 + index * 0.05).toFixed(2)), recoveryDepth: step });
    }
  }

  const baselinePolicy: Policy = { multiplier: 1, recoveryDepth: 0 };
  const baselineTraining = replayPolicy(
    training,
    balance,
    referenceStake,
    simulatedStakeCeiling,
    baselinePolicy
  );

  let bestPolicy = baselinePolicy;
  let bestTraining: PolicyResult = baselineTraining;
  let bestScore = baselineTraining.netPnl - baselineTraining.maxDrawdown * 1.5;

  for (const policy of policies) {
    const result = replayPolicy(
      training,
      balance,
      referenceStake,
      simulatedStakeCeiling,
      policy
    );
    const score = result.netPnl - result.maxDrawdown * 1.5;
    if (!result.stopped && score > bestScore) {
      bestScore = score;
      bestPolicy = policy;
      bestTraining = result;
    }
  }

  const baselineValidation = replayPolicy(
    validation,
    balance,
    referenceStake,
    simulatedStakeCeiling,
    baselinePolicy,
    baselineTraining.lossStreak
  );
  const candidateValidation = replayPolicy(
    validation,
    balance,
    referenceStake,
    simulatedStakeCeiling,
    bestPolicy,
    bestTraining.lossStreak
  );

  const candidateWins =
    !candidateValidation.stopped &&
    candidateValidation.netPnl > 0 &&
    candidateValidation.netPnl > baselineValidation.netPnl &&
    candidateValidation.maxDrawdown <= balance * 0.05;

  return {
    ...base,
    referenceStake,
    status: candidateWins ? 'SHADOW_CANDIDATE' : 'NO_EDGE',
    trainingTrades: training.length,
    validationTrades: validation.length,
    selectedMultiplier: candidateWins && bestPolicy.recoveryDepth > 0 ? bestPolicy.multiplier : null,
    selectedRecoveryDepth: candidateWins && bestPolicy.recoveryDepth > 0 ? bestPolicy.recoveryDepth : null,
    baselineValidationPnl: baselineValidation.netPnl,
    candidateValidationPnl: candidateValidation.netPnl,
    candidateMaxDrawdown: candidateValidation.maxDrawdown,
    explanation: candidateWins
      ? 'Uma progressão adaptativa superou a stake-base e foi positiva no trecho temporal reservado. O resultado é uma simulação contrafactual, não uma previsão de lucro; não autoriza uso real.'
      : 'Nenhuma progressão demonstrou lucro positivo e melhora fora da amostra sobre a stake-base. O agente recomenda permanecer em observação, sem aumentar a stake.',
  };
}
