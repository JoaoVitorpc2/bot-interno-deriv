import type { AgentPerformance, ContractSignal, PrequentialSnapshot } from './prequential-engine';

export type ContractFamily =
  | 'DIGIT'
  | 'RISE_FALL'
  | 'HIGHER_LOWER'
  | 'TOUCH'
  | 'MULTIPLIER'
  | 'ACCUMULATOR'
  | 'RANGE'
  | 'OTHER';

export interface MarketScannerRow {
  symbol: string;
  name: string;
  market: string;
  submarket: string;
  pipSize: number;
  exchangeIsOpen: boolean;
  /** True when the Deriv symbol belongs to a continuously traded synthetic family. */
  isContinuousSynthetic?: boolean;
  /** False means the symbol was loaded historically but its live ticks subscription failed. */
  isStreaming?: boolean;
  quote: number | null;
  sampleTicks: number;
  evaluatedTicks: number;
  directionProbabilityUp: number | null;
  directionLabel: PrequentialSnapshot['directionLabel'];
  regime: PrequentialSnapshot['regime'];
  agents: AgentPerformance[];
  signals: ContractSignal[];
  availableContractTypes: string[];
  availableFamilies: ContractFamily[];
  adapters: StrategyAdapterDescriptor[];
}

/**
 * Deriv synthetic indices are designed for continuous 24/7 trading, including
 * weekends and public holidays. `exchange_is_open` can be stale/inconsistent
 * for this market family, so the scanner must not apply ordinary exchange
 * hours to them. The API proposal response remains the final authority for an
 * individual contract, and suspended symbols are filtered before this layer.
 */
export function isContinuousSyntheticMarket(
  market: string,
  submarket = '',
  subgroup = '',
  underlyingSymbol = '',
  underlyingSymbolType = '',
  displayName = ''
): boolean {
  const normalize = (value: string) => value.trim().toLowerCase().replace(/[ -]+/g, '_');
  const labels = [market, submarket, subgroup, underlyingSymbolType, displayName].map(normalize);
  const hasSyntheticCategory = labels.some((value) =>
    value === 'synthetic_index' ||
    value === 'synthetic_indices' ||
    value.includes('synthetic')
  );

  // Explicit Deriv Volatility symbol codes and display names are also a reliable
  // family identifier when category metadata is incomplete or inconsistently cased.
  const symbol = underlyingSymbol.trim().toUpperCase();
  const volatilityCode = /^(?:1HZ)?(?:10|25|50|75|100)V$/.test(symbol) ||
    /^R_(?:10|25|50|75|100)$/.test(symbol);
  const volatilityName = /\bvolatility\s+(?:10|25|50|75|100)\b/i.test(displayName);

  return hasSyntheticCategory || volatilityCode || volatilityName;
}

export interface MarketCoordinatorDecision {
  status: 'CANDIDATE' | 'OBSERVE';
  symbol: string | null;
  marketName: string | null;
  marketCategory?: string | null;
  continuousSynthetic?: boolean;
  strategy: string | null;
  contractType: string | null;
  barrier: number | undefined;
  evaluated: number;
  probability: number | null;
  confidence: number | null;
  reason: string;
  supportingAgents: string[];
}

const FAMILY_TYPES: Record<ContractFamily, string[]> = {
  DIGIT: ['DIGITMATCH', 'DIGITDIFF', 'DIGITOVER', 'DIGITUNDER', 'DIGITEVEN', 'DIGITODD'],
  // The automatic executor currently has validated proposal/buy adapters for
  // CALL and PUT. UPORDOWN is deliberately not presented as auto-executable.
  RISE_FALL: ['CALL', 'PUT'],
  HIGHER_LOWER: ['HIGHER', 'LOWER'],
  TOUCH: ['ONETOUCH', 'NOTOUCH'],
  MULTIPLIER: ['MULTUP', 'MULTDOWN'],
  ACCUMULATOR: ['ACCU'],
  RANGE: ['RANGE', 'EXPIRYRANGE', 'EXPIRYRANGEE', 'EXPIRYMISS', 'EXPIRYMISSE'],
  OTHER: [],
};

export function getContractFamilyForType(contractType: string): ContractFamily {
  for (const [family, types] of Object.entries(FAMILY_TYPES) as Array<[ContractFamily, string[]]>) {
    if (types.includes(contractType)) return family;
  }
  return 'OTHER';
}

export function getContractFamilies(contractTypes: string[]): ContractFamily[] {
  const available = new Set(contractTypes);
  return (Object.keys(FAMILY_TYPES) as ContractFamily[]).filter((family) =>
    FAMILY_TYPES[family].some((contractType) => available.has(contractType))
  );
}

export interface StrategyAdapterDescriptor {
  family: ContractFamily;
  status: 'SIGNAL_READY' | 'DISCOVERY_ONLY';
  note: string;
}

const STRATEGY_ADAPTERS: Record<ContractFamily, StrategyAdapterDescriptor> = {
  DIGIT: {
    family: 'DIGIT',
    status: 'SIGNAL_READY',
    note: 'Distribuição e transição de dígitos com avaliação prequential.',
  },
  RISE_FALL: {
    family: 'RISE_FALL',
    status: 'SIGNAL_READY',
    note: 'Ensemble direcional; a proposta e o payout ainda precisam ser validados.',
  },
  HIGHER_LOWER: {
    family: 'HIGHER_LOWER',
    status: 'DISCOVERY_ONLY',
    note: 'A Deriv oferece esta família neste ativo, mas o executor aguarda calibração de barreira, duração e payout para compra automática.',
  },
  TOUCH: {
    family: 'TOUCH',
    status: 'DISCOVERY_ONLY',
    note: 'Contrato detectado; falta modelo prequential de distância à barreira e tempo até toque.',
  },
  MULTIPLIER: {
    family: 'MULTIPLIER',
    status: 'DISCOVERY_ONLY',
    note: 'Contrato detectado; falta calibrar multiplicador, volatilidade e perda máxima.',
  },
  ACCUMULATOR: {
    family: 'ACCUMULATOR',
    status: 'DISCOVERY_ONLY',
    note: 'Contrato detectado; falta modelo de caminho, crescimento e risco de encerramento.',
  },
  RANGE: {
    family: 'RANGE',
    status: 'DISCOVERY_ONLY',
    note: 'Contrato detectado; falta modelo prequential de duas barreiras.',
  },
  OTHER: {
    family: 'OTHER',
    status: 'DISCOVERY_ONLY',
    note: 'Contrato detectado; adaptador específico ainda não cadastrado.',
  },
};

export function getStrategyAdapters(contractTypes: string[]): StrategyAdapterDescriptor[] {
  return getContractFamilies(contractTypes).map((family) => STRATEGY_ADAPTERS[family]);
}

function bestDirectionalAgents(agents: AgentPerformance[]): AgentPerformance[] {
  return agents
    .filter((agent) =>
      ['momentum', 'mean-reversion', 'breakout', 'coordinator'].some((id) => id === agent.id)
    )
    .filter((agent) => agent.brier !== null && agent.evaluated >= 30)
    .sort((left, right) => (left.brier ?? 1) - (right.brier ?? 1));
}

function bestDigitSignal(signals: ContractSignal[], contractTypes: Set<string>) {
  return signals
    .filter((signal) => signal.status === 'MONITOR' && contractTypes.has(signal.contractType))
    .sort(
      (left, right) =>
        (right.probability - right.baseline) - (left.probability - left.baseline)
    )[0];
}

export interface CoordinatorFeedbackPrior {
  currentHour: number;
  familyHourFeedback: Array<{
    symbol: string;
    family: ContractFamily;
    hour: number;
    samples: number;
    averageRoi: number;
    winRate: number;
  }>;
}

/**
 * A transparent meta-agent: it combines prequential tick specialists with
 * out-of-sample, realized trade feedback by contract family and local hour.
 * Historical feedback is only a bounded ranking adjustment, never an order
 * authorization or a claim of positive expected value.
 */
export function coordinateMarkets(
  markets: MarketScannerRow[],
  feedback?: CoordinatorFeedbackPrior
): MarketCoordinatorDecision {
  const candidates: Array<{
    market: MarketScannerRow;
    strategy: string;
    contractType: string;
    probability: number;
    score: number;
    supportingAgents: string[];
    reason: string;
    barrier?: number;
    evaluated: number;
  }> = [];

  const diagnostics = {
    maxEvaluated: 0,
    closedMarkets: 0,
    hasRiseFallContracts: false,
    hasHigherLowerContracts: false,
    digitMonitorCount: 0,
    directionRejectedByCalibration: 0,
    notStreaming: 0,
  };

  const applyTradeFeedback = (
    family: ContractFamily,
    symbol: string,
    baseScore: number
  ): { score: number; note: string } => {
    const matching = (feedback?.familyHourFeedback ?? []).filter(
      (item) => item.family === family && item.hour === feedback?.currentHour
    );
    const exact = matching.find((item) => item.symbol === symbol);
    const totalSamples = matching.reduce((sum, item) => sum + item.samples, 0);
    const weightedRoi = totalSamples > 0
      ? matching.reduce((sum, item) => sum + item.averageRoi * item.samples, 0) / totalSamples
      : 0;
    // Prefer this exact market when it has a minimally useful sample. Otherwise
    // use a pooled family/hour prior, including older wildcard data.
    const samples = exact && exact.samples >= 12 ? exact.samples : totalSamples;
    const averageRoi = exact && exact.samples >= 12 ? exact.averageRoi : weightedRoi;
    const source = exact && exact.samples >= 12 ? `ativo ${symbol}` : 'mercados agrupados';
    if (samples < 12) return { score: baseScore, note: '' };
    const shrinkage = samples / (samples + 30);
    const adjustment = Math.max(-0.08, Math.min(0.08, averageRoi * shrinkage * 0.2));
    return {
      score: Math.max(0, baseScore + adjustment),
      note: ` Feedback ${source}, ${feedback?.currentHour}h: ${samples} operações; ROI médio ${(averageRoi * 100).toFixed(2)}%.`,
    };
  };

  for (const market of markets) {
    if (market.isStreaming === false) {
      diagnostics.notStreaming += 1;
      continue;
    }
    // Synthetic indices (Volatility, Boom/Crash, Step, etc.) are 24/7 markets.
    // Do not discard them because an ordinary exchange-hours flag is stale or
    // reports a holiday/weekend closure. The live tick and fresh proposal checks
    // remain mandatory before the executor can buy.
    const continuousSynthetic = market.isContinuousSynthetic === true ||
      isContinuousSyntheticMarket(market.market, market.submarket);
    if (!market.exchangeIsOpen && !continuousSynthetic) {
      diagnostics.closedMarkets += 1;
      continue;
    }
    const available = new Set(market.availableContractTypes);
    diagnostics.maxEvaluated = Math.max(diagnostics.maxEvaluated, market.evaluatedTicks);
    diagnostics.hasRiseFallContracts ||= available.has('CALL') && available.has('PUT');
    diagnostics.hasHigherLowerContracts ||= available.has('HIGHER') && available.has('LOWER');
    const direction = market.directionProbabilityUp;
    const directionalAgents = bestDirectionalAgents(market.agents);
    const bestDirectional = directionalAgents[0];
    const enoughDirectionData = market.evaluatedTicks >= 30 && bestDirectional !== undefined;

    const riseFallType = available.has('CALL') && available.has('PUT')
      ? (direction !== null && direction >= 0.5 ? 'CALL' : 'PUT')
      : null;
    // Higher/Lower requires an explicit barrier and a family-specific payoff
    // model. Do not let it become a candidate for the CALL/PUT auto executor.
    const directionalContractType = riseFallType;

    if (direction !== null && enoughDirectionData && directionalContractType) {
      const confidence = Math.abs(direction - 0.5) * 2;
      const brierAdvantage = Math.max(0, 0.25 - (bestDirectional.brier ?? 0));
      const strategy = riseFallType ? 'Rise / Fall' : 'Higher / Lower';
      const score = confidence * 0.65 + brierAdvantage * 1.4;

      if (confidence >= 0.08 && brierAdvantage > 0) {
        const family = riseFallType ? 'RISE_FALL' : 'HIGHER_LOWER';
        const adjusted = applyTradeFeedback(family, market.symbol, score);
        candidates.push({
          market,
          strategy,
          contractType: directionalContractType,
          probability: direction >= 0.5 ? direction : 1 - direction,
          score: adjusted.score,
          evaluated: market.evaluatedTicks,
          supportingAgents: directionalAgents.slice(0, 3).map((agent) => agent.name),
          reason: `O ensemble aponta ${direction >= 0.5 ? 'alta' : 'baixa'}; melhor Brier direcional ${bestDirectional.brier?.toFixed(3)} e ${market.evaluatedTicks} avaliações.${adjusted.note}`,
        });
      } else {
        diagnostics.directionRejectedByCalibration += 1;
      }
    }

    const digit = bestDigitSignal(market.signals, available);
    if (digit && digit.evaluated >= 100) {
      diagnostics.digitMonitorCount += 1;
      const edge = digit.probability - digit.baseline;
      const frequencyAgent = market.agents.find((agent) => agent.id === 'digit-frequency');
      const transitionAgent = market.agents.find((agent) => agent.id === 'digit-transition');
      const adjusted = applyTradeFeedback('DIGIT', market.symbol, edge);
      candidates.push({
        market,
        strategy: `Digits · ${digit.label}`,
        contractType: digit.contractType,
        probability: digit.probability,
        barrier: digit.barrier,
        score: adjusted.score,
        evaluated: digit.evaluated,
        supportingAgents: [frequencyAgent, transitionAgent]
          .filter((agent): agent is AgentPerformance => !!agent && agent.evaluated >= 30)
          .map((agent) => agent.name),
        reason: `Probabilidade estimada ${Math.round(digit.probability * 1000) / 10}% contra base ${Math.round(digit.baseline * 1000) / 10}%, com ${digit.evaluated} avaliações prequential.${adjusted.note}`,
      });
    }
  }

  candidates.sort((left, right) => right.score - left.score);
  const chosen = candidates[0];
  if (!chosen) {
    let reason: string;
    if (markets.length === 0) {
      reason = 'O scanner ainda não entregou mercados. Aguarde a conexão, a consulta dos símbolos e a assinatura de ticks.';
    } else if (diagnostics.notStreaming === markets.length && markets.length > 0) {
      reason = 'Os mercados foram carregados, mas nenhuma assinatura de ticks ao vivo foi aceita. O scanner está isolando os símbolos e tentando formatos de assinatura compatíveis.';
    } else if (diagnostics.closedMarkets + diagnostics.notStreaming === markets.length && markets.length > 0 && diagnostics.closedMarkets > 0) {
      reason = `As bolsas estão fechadas ou sem fluxo ao vivo em todos os ${markets.length} mercados. O scanner continuará tentando restabelecer as assinaturas.`;
    } else if (diagnostics.closedMarkets === markets.length && markets.length > 0) {
      reason = 'Os símbolos foram encontrados, mas as bolsas correspondentes estão fechadas neste momento. O scanner mantém o histórico e aguardará a reabertura.';
    } else if (diagnostics.maxEvaluated < 30) {
      reason = `O scanner encontrou ${markets.length} mercados e carregou histórico, mas ainda há poucas avaliações walk-forward (${diagnostics.maxEvaluated}/30). O histórico está sendo reprocessado em ordem temporal; aguarde os próximos ticks para confirmar os modelos.`;
    } else if (diagnostics.directionRejectedByCalibration > 0 && diagnostics.digitMonitorCount === 0) {
      reason = `Há ${diagnostics.maxEvaluated} ou mais avaliações prequential, mas o viés direcional ainda não supera o baseline de Brier/convicção e nenhum sinal Digit atingiu a margem estatística mínima. O executor está observando, não comprando por rótulos de disponibilidade.`;
    } else if (diagnostics.hasHigherLowerContracts && !diagnostics.hasRiseFallContracts) {
      reason = 'Os ativos monitorados oferecem Higher/Lower, mas esse adaptador ainda exige barreira e modelo de payout próprios. A compra automática usa apenas Rise/Fall (CALL/PUT) e Digit validados.';
    } else if (diagnostics.digitMonitorCount === 0) {
      reason = `Foram avaliados ${diagnostics.maxEvaluated} ticks por mercado, mas ainda não apareceu um sinal Digit com probabilidade acima da base e amostra suficiente, nem um candidato direcional calibrado. “Família disponível” significa que o contrato existe no ativo, não que exista uma entrada agora.`;
    } else {
      reason = 'Os sinais monitorados ainda não passaram pela combinação de calibração prequential, contrato suportado e margem mínima. O scanner continua acompanhando os próximos ticks.';
    }

    return {
      status: 'OBSERVE',
      symbol: null,
      marketName: null,
      marketCategory: null,
      strategy: null,
      contractType: null,
      barrier: undefined,
      evaluated: 0,
      probability: null,
      confidence: null,
      reason,
      supportingAgents: [],
    };
  }

  return {
    status: 'CANDIDATE',
    symbol: chosen.market.symbol,
    marketName: chosen.market.name,
    marketCategory: chosen.market.market,
    continuousSynthetic: chosen.market.isContinuousSynthetic === true ||
      isContinuousSyntheticMarket(chosen.market.market, chosen.market.submarket),
    strategy: chosen.strategy,
    contractType: chosen.contractType,
    barrier: chosen.barrier,
    evaluated: chosen.evaluated,
    probability: chosen.probability,
    confidence: chosen.score,
    reason: chosen.reason,
    supportingAgents: chosen.supportingAgents,
  };
}
