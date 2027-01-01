/**
 * Lightweight online signal engine.
 *
 * Every forecast is created from prices already observed. On the next tick,
 * the previous forecast is scored first (prequential test-then-train), and only
 * then is the new observation added to the history.
 *
 * This is a collection of transparent statistical agents, not a generative-AI
 * model and not a trading strategy. Signals are informational until they are
 * checked against the live proposal/payout and the account risk rules.
 */

export type AiAgentId =
  | 'momentum'
  | 'mean-reversion'
  | 'breakout'
  | 'digit-frequency'
  | 'digit-transition'
  | 'coordinator';

export interface AgentPerformance {
  id: AiAgentId;
  name: string;
  evaluated: number;
  correct: number;
  accuracy: number | null;
  brier: number | null;
}

export interface ContractSignal {
  contractType: string;
  label: string;
  probability: number;
  baseline: number;
  barrier?: number;
  evaluated: number;
  status: 'MONITOR' | 'NO_EDGE';
}

export interface PrequentialSnapshot {
  quote: number | null;
  lastDigit: number | null;
  sampleTicks: number;
  evaluatedTicks: number;
  directionProbabilityUp: number | null;
  directionLabel: 'RISE' | 'FALL' | 'NEUTRAL';
  digitProbabilities: number[];
  agents: AgentPerformance[];
  signals: ContractSignal[];
  regime: 'LOW' | 'NORMAL' | 'HIGH' | 'UNKNOWN';
}

interface DirectionForecast {
  momentum: number;
  meanReversion: number;
  breakout: number;
  coordinator: number;
}

interface DigitForecast {
  frequency: number[];
  transition: number[];
}

interface PendingForecast {
  previousQuote: number;
  direction: DirectionForecast;
  digits: DigitForecast;
}

interface MutablePerformance {
  evaluated: number;
  correct: number;
  brierEwma: number;
}

const AGENT_NAMES: Record<AiAgentId, string> = {
  momentum: 'Momentum',
  'mean-reversion': 'Reversão à média',
  breakout: 'Rompimento',
  'digit-frequency': 'Frequência dos dígitos',
  'digit-transition': 'Transição de dígitos',
  coordinator: 'Coordenador de estratégias',
};

const MAX_HISTORY = 600;
const MIN_SIGNAL_SAMPLES = 100;
// Historical data is replayed chronologically with test-then-train semantics.
// The first 30 ticks are only a warm-up window; every later tick evaluates a
// forecast produced strictly from earlier ticks.
const REPLAY_WARMUP_TICKS = 30;
const EWMA_ALPHA = 0.08;

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));

function mean(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function standardDeviation(values: number[]): number {
  if (values.length < 2) return 0;
  const average = mean(values);
  const variance = mean(values.map((value) => (value - average) ** 2));
  return Math.sqrt(variance);
}

function sigmoid(value: number): number {
  return 1 / (1 + Math.exp(-value));
}

function lastDigit(price: number, pipSize: number): number {
  const fixed = price.toFixed(clamp(Math.trunc(pipSize), 0, 10));
  const digit = Number.parseInt(fixed.charAt(fixed.length - 1), 10);
  return Number.isFinite(digit) ? digit : 0;
}

function normalisedWeights(
  ids: AiAgentId[],
  performance: Map<AiAgentId, MutablePerformance>
): number[] {
  const raw = ids.map((id) => {
    const state = performance.get(id);
    // Until enough out-of-sample observations exist, all experts start equally.
    if (!state || state.evaluated < 25) return 1;
    return Math.exp(-3 * Math.max(0, state.brierEwma - 0.05));
  });
  const total = raw.reduce((sum, weight) => sum + weight, 0) || 1;
  return raw.map((weight) => weight / total);
}

export class PrequentialEngine {
  private history: number[] = [];
  private pending: PendingForecast | null = null;
  private performance = new Map<AiAgentId, MutablePerformance>();
  private pipSize = 2;
  private latest: PrequentialSnapshot = this.emptySnapshot();

  constructor(pipSize = 2) {
    this.pipSize = pipSize;
    this.resetPerformance();
  }

  reset(pipSize = 2): void {
    this.history = [];
    this.pending = null;
    this.pipSize = pipSize;
    this.resetPerformance();
    this.latest = this.emptySnapshot();
  }

  /**
   * Walk-forward replay of historical prices.
   *
   * Each historical forecast is created only from prices earlier in the input,
   * scored against the next price, and then the model advances. This makes the
   * historical score a genuine sequential backtest rather than an in-sample
   * fit. Live ticks continue the same test-then-train sequence after prime().
   */
  prime(prices: number[], pipSize: number): PrequentialSnapshot {
    this.pipSize = pipSize;
    this.history = [];
    this.pending = null;
    this.resetPerformance();

    const cleanPrices = prices.filter(Number.isFinite).slice(-MAX_HISTORY);
    for (const price of cleanPrices) {
      // Score the forecast made before this price became observable.
      if (this.pending) this.scorePending(price);

      this.history.push(price);
      if (this.history.length > MAX_HISTORY) this.history.shift();

      // Avoid scoring forecasts from an extremely short warm-up window.
      if (this.history.length >= REPLAY_WARMUP_TICKS) {
        this.pending = this.createForecast();
      }
    }

    this.latest = this.buildSnapshot();
    return this.latest;
  }

  /** Score the forecast made on the previous tick, then learn from this tick. */
  observe(price: number, pipSize = this.pipSize): PrequentialSnapshot {
    if (!Number.isFinite(price)) return this.latest;
    this.pipSize = pipSize;

    if (this.pending) this.scorePending(price);

    this.history.push(price);
    if (this.history.length > MAX_HISTORY) this.history.shift();

    this.pending = this.createForecast();
    this.latest = this.buildSnapshot();
    return this.latest;
  }

  getSnapshot(): PrequentialSnapshot {
    return this.latest;
  }

  /** Serialize only market observations and online scores; no account data. */
  exportState(): string {
    const performance: Record<string, MutablePerformance> = {};
    this.performance.forEach((value, key) => {
      performance[key] = value;
    });
    return JSON.stringify({
      version: 1,
      pipSize: this.pipSize,
      history: this.history,
      pending: this.pending,
      performance,
    });
  }

  /**
   * Restore a versioned state saved by this engine. Validation is strict so a
   * malformed or old browser-storage value cannot poison the online learner.
   */
  restoreState(serialized: string): boolean {
    try {
      const parsed = JSON.parse(serialized) as Record<string, unknown>;
      if (parsed.version !== 1 || !Number.isFinite(parsed.pipSize)) return false;
      if (!Array.isArray(parsed.history) || parsed.history.some((value) => !Number.isFinite(value))) return false;
      if (parsed.history.length > MAX_HISTORY) return false;

      const rawPending = parsed.pending;
      let pending: PendingForecast | null = null;
      if (rawPending !== null) {
        if (!rawPending || typeof rawPending !== 'object') return false;
        const candidate = rawPending as Record<string, unknown>;
        const direction = candidate.direction as Record<string, unknown> | undefined;
        const digits = candidate.digits as Record<string, unknown> | undefined;
        if (!Number.isFinite(candidate.previousQuote) || !direction || !digits) return false;
        const directionValues = ['momentum', 'meanReversion', 'breakout', 'coordinator'];
        if (directionValues.some((key) => !Number.isFinite(direction[key]) || (direction[key] as number) < 0 || (direction[key] as number) > 1)) return false;
        const frequency = digits.frequency;
        const transition = digits.transition;
        if (!Array.isArray(frequency) || !Array.isArray(transition) || frequency.length !== 10 || transition.length !== 10) return false;
        if ([...frequency, ...transition].some((value) => !Number.isFinite(value) || value < 0 || value > 1)) return false;
        pending = rawPending as PendingForecast;
      }

      const rawPerformance = parsed.performance as Record<string, unknown> | undefined;
      if (!rawPerformance) return false;
      const ids = Object.keys(AGENT_NAMES) as AiAgentId[];
      const restoredPerformance = new Map<AiAgentId, MutablePerformance>();
      for (const id of ids) {
        const raw = rawPerformance[id] as Record<string, unknown> | undefined;
        if (!raw || !Number.isInteger(raw.evaluated) || !Number.isInteger(raw.correct)) return false;
        if ((raw.evaluated as number) < 0 || (raw.correct as number) < 0 || (raw.correct as number) > (raw.evaluated as number)) return false;
        if (!Number.isFinite(raw.brierEwma) || (raw.brierEwma as number) < 0 || (raw.brierEwma as number) > 1) return false;
        restoredPerformance.set(id, {
          evaluated: raw.evaluated as number,
          correct: raw.correct as number,
          brierEwma: raw.brierEwma as number,
        });
      }

      this.pipSize = clamp(Math.trunc(parsed.pipSize as number), 0, 10);
      this.history = (parsed.history as number[]).slice(-MAX_HISTORY);
      this.pending = pending;
      this.performance = restoredPerformance;
      this.latest = this.buildSnapshot();
      return true;
    } catch {
      return false;
    }
  }

  private resetPerformance(): void {
    const ids: AiAgentId[] = [
      'momentum',
      'mean-reversion',
      'breakout',
      'digit-frequency',
      'digit-transition',
      'coordinator',
    ];
    this.performance = new Map(
      ids.map((id) => [
        id,
        { evaluated: 0, correct: 0, brierEwma: id.includes('digit') ? 0.9 : 0.25 },
      ])
    );
  }

  private getRecentReturns(windowSize: number): number[] {
    const values = this.history.slice(-(windowSize + 1));
    const returns: number[] = [];
    for (let index = 1; index < values.length; index += 1) {
      const previous = values[index - 1];
      const current = values[index];
      if (previous !== 0) returns.push((current - previous) / Math.abs(previous));
    }
    return returns;
  }

  private predictMomentum(): number {
    const returns = this.getRecentReturns(12);
    if (returns.length < 5) return 0.5;
    const average = mean(returns);
    const deviation = standardDeviation(returns);
    if (deviation === 0) return 0.5;
    const signal = (average / deviation) * Math.sqrt(returns.length);
    return clamp(sigmoid(signal * 0.55), 0.2, 0.8);
  }

  private predictMeanReversion(): number {
    const values = this.history.slice(-40);
    if (values.length < 12) return 0.5;
    const average = mean(values);
    const deviation = standardDeviation(values);
    if (deviation === 0) return 0.5;
    const zScore = (values[values.length - 1] - average) / deviation;
    return clamp(0.5 - Math.tanh(zScore) * 0.2, 0.2, 0.8);
  }

  private predictBreakout(): number {
    const values = this.history.slice(-24);
    if (values.length < 12) return 0.5;
    const current = values[values.length - 1];
    const prior = values.slice(0, -1);
    const high = Math.max(...prior);
    const low = Math.min(...prior);
    if (current > high) return 0.64;
    if (current < low) return 0.36;

    const shortAverage = mean(values.slice(-5));
    const longAverage = mean(values.slice(-18));
    const deviation = standardDeviation(this.getRecentReturns(18));
    if (deviation === 0 || longAverage === 0) return 0.5;
    const relativeGap = (shortAverage - longAverage) / Math.abs(longAverage);
    return clamp(0.5 + Math.tanh(relativeGap / deviation) * 0.1, 0.35, 0.65);
  }

  private predictDigitFrequency(): number[] {
    const digits = this.history.slice(-240).map((price) => lastDigit(price, this.pipSize));
    const counts = new Array<number>(10).fill(0.5); // Laplace smoothing
    for (const digit of digits) counts[digit] += 1;
    const total = counts.reduce((sum, count) => sum + count, 0);
    return counts.map((count) => count / total);
  }

  private predictDigitTransition(): number[] {
    const digits = this.history.slice(-400).map((price) => lastDigit(price, this.pipSize));
    const current = digits[digits.length - 1];
    const counts = new Array<number>(10).fill(0.5);
    let transitions = 0;

    for (let index = 1; index < digits.length; index += 1) {
      if (digits[index - 1] === current) {
        counts[digits[index]] += 1;
        transitions += 1;
      }
    }

    const total = counts.reduce((sum, count) => sum + count, 0);
    const conditional = counts.map((count) => count / total);
    const global = this.predictDigitFrequency();
    const conditionalWeight = transitions >= 8 ? 0.65 : transitions / 8 * 0.65;
    return conditional.map(
      (probability, index) =>
        probability * conditionalWeight + global[index] * (1 - conditionalWeight)
    );
  }

  private createForecast(): PendingForecast | null {
    if (this.history.length === 0) return null;

    // The coordinator combines the directional specialists using only their
    // performance observed before this forecast. Its result is then scored on
    // the next tick like every other agent (prequential test-then-train).
    const momentum = this.predictMomentum();
    const meanReversion = this.predictMeanReversion();
    const breakout = this.predictBreakout();
    const directionIds: AiAgentId[] = ['momentum', 'mean-reversion', 'breakout'];
    const weights = normalisedWeights(directionIds, this.performance);
    const coordinator =
      momentum * weights[0] + meanReversion * weights[1] + breakout * weights[2];

    return {
      previousQuote: this.history[this.history.length - 1],
      direction: { momentum, meanReversion, breakout, coordinator },
      digits: {
        frequency: this.predictDigitFrequency(),
        transition: this.predictDigitTransition(),
      },
    };
  }

  private updatePerformance(
    id: AiAgentId,
    brier: number,
    isCorrect: boolean
  ): void {
    const state = this.performance.get(id);
    if (!state) return;
    state.evaluated += 1;
    if (isCorrect) state.correct += 1;
    state.brierEwma =
      state.evaluated === 1
        ? brier
        : EWMA_ALPHA * brier + (1 - EWMA_ALPHA) * state.brierEwma;
  }

  private scorePending(actualPrice: number): void {
    if (!this.pending) return;
    const actualUp = actualPrice > this.pending.previousQuote ? 1 : actualPrice < this.pending.previousQuote ? 0 : null;

    if (actualUp !== null) {
      const directionPredictions: Array<{ id: AiAgentId; probability: number }> = [
        { id: 'momentum', probability: this.pending.direction.momentum },
        { id: 'mean-reversion', probability: this.pending.direction.meanReversion },
        { id: 'breakout', probability: this.pending.direction.breakout },
        { id: 'coordinator', probability: this.pending.direction.coordinator },
      ];
      for (const prediction of directionPredictions) {
        const brier = (prediction.probability - actualUp) ** 2;
        this.updatePerformance(
          prediction.id,
          brier,
          (prediction.probability >= 0.5) === (actualUp === 1)
        );
      }
    }

    const actualDigit = lastDigit(actualPrice, this.pipSize);
    for (const id of ['digit-frequency', 'digit-transition'] as const) {
      const probabilities = this.pending.digits[id === 'digit-frequency' ? 'frequency' : 'transition'];
      let brier = 0;
      for (let digit = 0; digit < 10; digit += 1) {
        const target = digit === actualDigit ? 1 : 0;
        brier += (probabilities[digit] - target) ** 2;
      }
      brier /= 2;
      const predictedDigit = probabilities.indexOf(Math.max(...probabilities));
      this.updatePerformance(id, brier, predictedDigit === actualDigit);
    }
  }

  private performanceFor(id: AiAgentId): AgentPerformance {
    const state = this.performance.get(id);
    if (!state) {
      return { id, name: AGENT_NAMES[id], evaluated: 0, correct: 0, accuracy: null, brier: null };
    }
    return {
      id,
      name: AGENT_NAMES[id],
      evaluated: state.evaluated,
      correct: state.correct,
      accuracy: state.evaluated > 0 ? state.correct / state.evaluated : null,
      brier: state.evaluated > 0 ? state.brierEwma : null,
    };
  }

  private getRegime(): PrequentialSnapshot['regime'] {
    const recent = standardDeviation(this.getRecentReturns(20));
    const baseline = standardDeviation(this.getRecentReturns(120));
    if (this.history.length < 30 || baseline === 0) return 'UNKNOWN';
    if (recent > baseline * 1.5) return 'HIGH';
    if (recent < baseline * 0.65) return 'LOW';
    return 'NORMAL';
  }

  private buildSnapshot(): PrequentialSnapshot {
    if (!this.pending) return this.emptySnapshot();

    // This probability was frozen when the pending forecast was created; the
    // next tick is used only to score it, never to rewrite the forecast.
    const weightedUp = this.pending.direction.coordinator;
    const digitWeights = normalisedWeights(
      ['digit-frequency', 'digit-transition'] as AiAgentId[],
      this.performance
    );
    const digitProbabilities = this.pending.digits.frequency.map(
      (probability, index) =>
        probability * digitWeights[0] + this.pending!.digits.transition[index] * digitWeights[1]
    );

    const directionPerformance = this.performance.get('momentum');
    const digitPerformance = this.performance.get('digit-frequency');
    const directionEvaluated = directionPerformance?.evaluated ?? 0;
    const digitEvaluated = digitPerformance?.evaluated ?? 0;
    const bestDigit = digitProbabilities.indexOf(Math.max(...digitProbabilities));
    const evenProbability = digitProbabilities.reduce(
      (sum, probability, digit) => sum + (digit % 2 === 0 ? probability : 0),
      0
    );
    const overProbability = digitProbabilities.reduce(
      (sum, probability, digit) => sum + (digit > 4 ? probability : 0),
      0
    );
    const underProbability = digitProbabilities.reduce(
      (sum, probability, digit) => sum + (digit < 5 ? probability : 0),
      0
    );
    const makeSignal = (
      contractType: string,
      label: string,
      probability: number,
      baseline: number,
      evaluated: number,
      barrier?: number
    ): ContractSignal => ({
      contractType,
      label,
      probability,
      baseline,
      evaluated,
      ...(barrier === undefined ? {} : { barrier }),
      status:
        evaluated >= MIN_SIGNAL_SAMPLES && probability >= baseline + 0.04
          ? 'MONITOR'
          : 'NO_EDGE',
    });

    return {
      quote: this.history[this.history.length - 1] ?? null,
      lastDigit:
        this.history.length > 0
          ? lastDigit(this.history[this.history.length - 1], this.pipSize)
          : null,
      sampleTicks: this.history.length,
      evaluatedTicks: Math.min(directionEvaluated, digitEvaluated),
      directionProbabilityUp: weightedUp,
      directionLabel:
        weightedUp >= 0.56 ? 'RISE' : weightedUp <= 0.44 ? 'FALL' : 'NEUTRAL',
      digitProbabilities,
      agents: [
        this.performanceFor('momentum'),
        this.performanceFor('mean-reversion'),
        this.performanceFor('breakout'),
        this.performanceFor('coordinator'),
        this.performanceFor('digit-frequency'),
        this.performanceFor('digit-transition'),
      ],
      signals: [
        makeSignal('DIGITEVEN', 'Digit Even', evenProbability, 0.5, digitEvaluated),
        makeSignal('DIGITODD', 'Digit Odd', 1 - evenProbability, 0.5, digitEvaluated),
        makeSignal('DIGITOVER', 'Digit Over 4', overProbability, 0.5, digitEvaluated, 4),
        makeSignal('DIGITUNDER', 'Digit Under 5', underProbability, 0.5, digitEvaluated, 5),
        makeSignal('DIGITMATCH', `Digit Match ${bestDigit}`, digitProbabilities[bestDigit], 0.1, digitEvaluated, bestDigit),
        makeSignal('DIGITDIFF', `Digit Differs ${bestDigit}`, 1 - digitProbabilities[bestDigit], 0.9, digitEvaluated, bestDigit),
      ],
      regime: this.getRegime(),
    };
  }

  private emptySnapshot(): PrequentialSnapshot {
    return {
      quote: null,
      lastDigit: null,
      sampleTicks: 0,
      evaluatedTicks: 0,
      directionProbabilityUp: null,
      directionLabel: 'NEUTRAL',
      digitProbabilities: new Array<number>(10).fill(0.1),
      agents: (Object.keys(AGENT_NAMES) as AiAgentId[]).map((id) => ({
        id,
        name: AGENT_NAMES[id],
        evaluated: 0,
        correct: 0,
        accuracy: null,
        brier: null,
      })),
      signals: [],
      regime: 'UNKNOWN',
    };
  }
}
