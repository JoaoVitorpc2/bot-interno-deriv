import { getContractFamilyForType, type ContractFamily } from './market-coordinator';

export interface TradeOutcomeRecord {
  id: string;
  contractId: number;
  symbol: string;
  contractType: string;
  buyPrice: number;
  sellPrice: number;
  profit: number;
  purchaseTime: number;
  sellTime: number;
  durationType: string | null;
}

export interface TradeOutcomeContext {
  symbol: string;
  contractType: string;
  amount: number;
  timestamp: number;
  durationType?: string | null;
}

export interface FamilyHourFeedback {
  symbol: string;
  family: ContractFamily;
  hour: number;
  samples: number;
  wins: number;
  winRate: number;
  averageRoi: number;
}

export interface TradeOutcomeNetworkSnapshot {
  trainedTrades: number;
  correctPredictions: number;
  accuracy: number | null;
  brier: number | null;
  lastTrainedAt: number | null;
  hiddenLayers: [number, number];
  familyHourFeedback: FamilyHourFeedback[];
  settlementHourFeedback: FamilyHourFeedback[];
  status: 'COLLECTING' | 'LEARNING' | 'CALIBRATING';
}

const FAMILY_ORDER: ContractFamily[] = [
  'DIGIT',
  'RISE_FALL',
  'HIGHER_LOWER',
  'TOUCH',
  'MULTIPLIER',
  'ACCUMULATOR',
  'RANGE',
  'OTHER',
];
const CONTRACT_TYPE_ORDER = [
  'CALL', 'PUT', 'HIGHER', 'LOWER',
  'DIGITMATCH', 'DIGITDIFF', 'DIGITOVER', 'DIGITUNDER', 'DIGITEVEN', 'DIGITODD',
  'ONETOUCH', 'NOTOUCH', 'MULTUP', 'MULTDOWN', 'ACCU', 'RANGE',
];
const INPUTS = 36;
const HIDDEN_1 = 12;
const HIDDEN_2 = 8;
const LEARNING_RATE = 0.002;
const MAX_PROCESSED_IDS = 20_000;

type Matrix = number[][];
interface FamilyAccumulator {
  samples: number;
  wins: number;
  roiSum: number;
}
interface ForwardCache {
  input: number[];
  hidden1: number[];
  hidden2: number[];
  output: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function sigmoid(value: number): number {
  const safe = clamp(value, -30, 30);
  return 1 / (1 + Math.exp(-safe));
}

function symbolFeatures(symbol: string): number[] {
  let hash = 2166136261;
  for (let index = 0; index < symbol.length; index += 1) {
    hash ^= symbol.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  const unsigned = hash >>> 0;
  return [
    (unsigned & 255) / 255,
    ((unsigned >>> 8) & 255) / 255,
    ((unsigned >>> 16) & 255) / 255,
    ((unsigned >>> 24) & 255) / 255,
  ];
}

function buildFeatures(context: TradeOutcomeContext): number[] {
  const date = new Date(context.timestamp * 1000);
  const hour = date.getHours();
  const weekday = date.getDay();
  const hourAngle = (2 * Math.PI * hour) / 24;
  const weekdayAngle = (2 * Math.PI * weekday) / 7;
  const family = getContractFamilyForType(context.contractType);
  const familyFeatures = FAMILY_ORDER.map((value) => (value === family ? 1 : 0));
  const contractTypeFeatures = CONTRACT_TYPE_ORDER.map((value) => (value === context.contractType ? 1 : 0));
  const normalizedAmount = clamp(Math.log1p(Math.max(0, context.amount)) / 12, 0, 1);
  const duration = (context.durationType ?? '').toLowerCase();
  const durationFeatures = [
    duration.includes('tick') ? 1 : 0,
    duration.includes('second') || duration === 's' ? 1 : 0,
    duration.includes('minute') || duration === 'm' ? 1 : 0,
  ];
  return [
    Math.sin(hourAngle),
    Math.cos(hourAngle),
    Math.sin(weekdayAngle),
    Math.cos(weekdayAngle),
    ...familyFeatures,
    ...contractTypeFeatures,
    normalizedAmount,
    ...durationFeatures,
    ...symbolFeatures(context.symbol),
  ];
}

function makeMatrix(rows: number, columns: number, seed: number): Matrix {
  let state = seed >>> 0;
  return Array.from({ length: rows }, () =>
    Array.from({ length: columns }, () => {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0;
      return ((state / 0x1_0000_0000) - 0.5) * 0.24;
    })
  );
}

function zeros(length: number): number[] {
  return new Array<number>(length).fill(0);
}

function dot(weights: number[], inputs: number[], bias: number): number {
  let value = bias;
  for (let index = 0; index < weights.length; index += 1) value += weights[index] * inputs[index];
  return value;
}

function safeNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * Two-hidden-layer online neural network for trade outcome feedback.
 * Every closed trade is scored before its label is used for gradient updates
 * (prequential test-then-train). It learns associations, not guaranteed edges.
 */
export class TradeOutcomeNetwork {
  private w1: Matrix = makeMatrix(HIDDEN_1, INPUTS, 11);
  private b1 = zeros(HIDDEN_1);
  private w2: Matrix = makeMatrix(HIDDEN_2, HIDDEN_1, 29);
  private b2 = zeros(HIDDEN_2);
  private w3: number[] = makeMatrix(1, HIDDEN_2, 47)[0];
  private b3 = 0;
  private processedIds = new Set<string>();
  private processedOrder: string[] = [];
  private trainedTrades = 0;
  private correctPredictions = 0;
  private brierSum = 0;
  private lastTrainedAt: number | null = null;
  private familyHour = new Map<string, FamilyAccumulator>();
  private settlementHour = new Map<string, FamilyAccumulator>();
  private familyOverall = new Map<ContractFamily, FamilyAccumulator>();

  predict(context: TradeOutcomeContext): number | null {
    if (this.trainedTrades < 20) return null;
    return this.forward(buildFeatures(context)).output;
  }

  /** Returns false when the trade was already processed or has invalid data. */
  observeClosedTrade(record: TradeOutcomeRecord): boolean {
    const id = String(record.id || record.contractId);
    if (!id || this.processedIds.has(id)) return false;
    if (
      !Number.isFinite(record.purchaseTime) ||
      !Number.isFinite(record.sellTime) ||
      !Number.isFinite(record.buyPrice) ||
      !Number.isFinite(record.sellPrice) ||
      record.buyPrice <= 0
    ) return false;

    const context: TradeOutcomeContext = {
      symbol: record.symbol,
      contractType: record.contractType,
      amount: record.buyPrice,
      timestamp: record.purchaseTime,
      durationType: record.durationType,
    };
    const features = buildFeatures(context);
    const prediction = this.forward(features).output;
    const roi = record.profit / record.buyPrice;
    const target = record.profit > 0 ? 1 : record.profit < 0 ? 0 : 0.5;

    // Score the untouched example first. Only then update the network.
    this.trainedTrades += 1;
    if ((prediction >= 0.5) === (target >= 0.5)) this.correctPredictions += 1;
    this.brierSum += (prediction - target) ** 2;
    this.train(features, target);
    this.updateFamilyStats(record, roi);
    this.lastTrainedAt = record.sellTime;
    this.rememberId(id);
    return true;
  }

  getFamilyHourFeedback(): FamilyHourFeedback[] {
    return this.toFamilyHourFeedback(this.familyHour);
  }

  getSettlementHourFeedback(): FamilyHourFeedback[] {
    return this.toFamilyHourFeedback(this.settlementHour);
  }

  private toFamilyHourFeedback(source: Map<string, FamilyAccumulator>): FamilyHourFeedback[] {
    const result: FamilyHourFeedback[] = [];
    source.forEach((value, key) => {
      const [symbol, family, rawHour] = key.split('|');
      const samples = value.samples;
      result.push({
        symbol,
        family: family as ContractFamily,
        hour: Number(rawHour),
        samples,
        wins: value.wins,
        winRate: samples > 0 ? value.wins / samples : 0,
        averageRoi: samples > 0 ? value.roiSum / samples : 0,
      });
    });
    return result.sort((left, right) =>
      left.symbol.localeCompare(right.symbol) || left.family.localeCompare(right.family) || left.hour - right.hour
    );
  }

  getSnapshot(): TradeOutcomeNetworkSnapshot {
    return {
      trainedTrades: this.trainedTrades,
      correctPredictions: this.correctPredictions,
      accuracy: this.trainedTrades > 0 ? this.correctPredictions / this.trainedTrades : null,
      brier: this.trainedTrades > 0 ? this.brierSum / this.trainedTrades : null,
      lastTrainedAt: this.lastTrainedAt,
      hiddenLayers: [HIDDEN_1, HIDDEN_2],
      familyHourFeedback: this.getFamilyHourFeedback(),
      settlementHourFeedback: this.getSettlementHourFeedback(),
      status: this.trainedTrades < 20 ? 'COLLECTING' : this.trainedTrades < 100 ? 'LEARNING' : 'CALIBRATING',
    };
  }

  exportState(): string {
    return JSON.stringify({
      version: 3,
      w1: this.w1,
      b1: this.b1,
      w2: this.w2,
      b2: this.b2,
      w3: this.w3,
      b3: this.b3,
      processedIds: this.processedOrder,
      trainedTrades: this.trainedTrades,
      correctPredictions: this.correctPredictions,
      brierSum: this.brierSum,
      lastTrainedAt: this.lastTrainedAt,
      familyHour: Array.from(this.familyHour.entries()),
      settlementHour: Array.from(this.settlementHour.entries()),
      familyOverall: Array.from(this.familyOverall.entries()),
    });
  }

  restoreState(serialized: string): boolean {
    try {
      const parsed = JSON.parse(serialized) as Record<string, unknown>;
      if (parsed.version !== 1 && parsed.version !== 2 && parsed.version !== 3) return false;
      const validMatrix = (value: unknown, rows: number, cols: number): value is Matrix =>
        Array.isArray(value) && value.length === rows && value.every(
          (row) => Array.isArray(row) && row.length === cols && row.every(Number.isFinite)
        );
      const validVector = (value: unknown, length: number): value is number[] =>
        Array.isArray(value) && value.length === length && value.every(Number.isFinite);
      if (!validVector(parsed.b1, HIDDEN_1)) return false;
      let restoredW1: Matrix;
      if (parsed.version === 3) {
        if (!validMatrix(parsed.w1, HIDDEN_1, INPUTS)) return false;
        restoredW1 = parsed.w1;
      } else {
        // Earlier versions used 20 inputs (time, family, stake, duration, symbol).
        // Preserve those learned weights and add 16 zero-start contract-type inputs.
        if (!validMatrix(parsed.w1, HIDDEN_1, 20)) return false;
        restoredW1 = parsed.w1.map((row) => [
          ...row.slice(0, 12),
          ...zeros(16),
          ...row.slice(12, 20),
        ]);
      }
      if (!validMatrix(parsed.w2, HIDDEN_2, HIDDEN_1) || !validVector(parsed.b2, HIDDEN_2)) return false;
      if (!validVector(parsed.w3, HIDDEN_2) || !Number.isFinite(parsed.b3)) return false;
      if (!Array.isArray(parsed.processedIds) || parsed.processedIds.some((id) => typeof id !== 'string')) return false;
      if (!Number.isInteger(parsed.trainedTrades) || !Number.isInteger(parsed.correctPredictions)) return false;
      if ((parsed.trainedTrades as number) < 0 || (parsed.correctPredictions as number) < 0 || (parsed.correctPredictions as number) > (parsed.trainedTrades as number)) return false;
      if (!Number.isFinite(parsed.brierSum) || (parsed.brierSum as number) < 0) return false;

      this.w1 = restoredW1;
      this.b1 = parsed.b1;
      this.w2 = parsed.w2;
      this.b2 = parsed.b2;
      this.w3 = parsed.w3;
      this.b3 = parsed.b3 as number;
      this.processedOrder = (parsed.processedIds as string[]).slice(-MAX_PROCESSED_IDS);
      this.processedIds = new Set(this.processedOrder);
      this.trainedTrades = parsed.trainedTrades as number;
      this.correctPredictions = parsed.correctPredictions as number;
      this.brierSum = parsed.brierSum as number;
      this.lastTrainedAt = parsed.lastTrainedAt === null ? null : safeNumber(parsed.lastTrainedAt, 0) || null;
      this.familyHour = parsed.version === 1
        ? this.migrateLegacyFamilyHour(parsed.familyHour)
        : this.restoreAccumulatorMap(parsed.familyHour);
      this.settlementHour = this.restoreAccumulatorMap(parsed.settlementHour);
      this.familyOverall = this.restoreAccumulatorMap(parsed.familyOverall) as Map<ContractFamily, FamilyAccumulator>;
      return true;
    } catch {
      return false;
    }
  }


  private migrateLegacyFamilyHour(raw: unknown): Map<string, FamilyAccumulator> {
    const legacy = this.restoreAccumulatorMap(raw);
    const migrated = new Map<string, FamilyAccumulator>();
    legacy.forEach((value, key) => {
      const [family, rawHour] = key.split(':');
      const hour = Number(rawHour);
      if (Number.isInteger(hour) && hour >= 0 && hour <= 23) {
        migrated.set(`*|${family}|${hour}`, value);
      }
    });
    return migrated;
  }

  private restoreAccumulatorMap(raw: unknown): Map<string, FamilyAccumulator> {
    const map = new Map<string, FamilyAccumulator>();
    if (!Array.isArray(raw)) return map;
    for (const item of raw) {
      if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== 'string') continue;
      const value = item[1] as Record<string, unknown>;
      if (!value || !Number.isInteger(value.samples) || !Number.isInteger(value.wins)) continue;
      if ((value.samples as number) < 0 || (value.wins as number) < 0 || (value.wins as number) > (value.samples as number) || !Number.isFinite(value.roiSum)) continue;
      map.set(item[0], { samples: value.samples as number, wins: value.wins as number, roiSum: value.roiSum as number });
    }
    return map;
  }

  private forward(input: number[]): ForwardCache {
    const hidden1 = this.w1.map((weights, index) => Math.tanh(dot(weights, input, this.b1[index])));
    const hidden2 = this.w2.map((weights, index) => Math.tanh(dot(weights, hidden1, this.b2[index])));
    const output = sigmoid(dot(this.w3, hidden2, this.b3));
    return { input, hidden1, hidden2, output };
  }

  private train(input: number[], target: number): void {
    const cache = this.forward(input);
    const outputGradient = cache.output - target;
    const oldW3 = [...this.w3];
    for (let index = 0; index < this.w3.length; index += 1) {
      this.w3[index] -= LEARNING_RATE * clamp(outputGradient * cache.hidden2[index], -1, 1);
    }
    this.b3 -= LEARNING_RATE * clamp(outputGradient, -1, 1);

    const hidden2Gradient = cache.hidden2.map((activation, index) =>
      clamp(outputGradient * oldW3[index] * (1 - activation * activation), -1, 1)
    );
    const oldW2 = this.w2.map((row) => [...row]);
    for (let row = 0; row < HIDDEN_2; row += 1) {
      for (let column = 0; column < HIDDEN_1; column += 1) {
        this.w2[row][column] -= LEARNING_RATE * clamp(hidden2Gradient[row] * cache.hidden1[column], -1, 1);
      }
      this.b2[row] -= LEARNING_RATE * hidden2Gradient[row];
    }

    const hidden1Gradient = cache.hidden1.map((activation, column) => {
      let propagated = 0;
      for (let row = 0; row < HIDDEN_2; row += 1) propagated += hidden2Gradient[row] * oldW2[row][column];
      return clamp(propagated * (1 - activation * activation), -1, 1);
    });
    for (let row = 0; row < HIDDEN_1; row += 1) {
      for (let column = 0; column < INPUTS; column += 1) {
        this.w1[row][column] -= LEARNING_RATE * clamp(hidden1Gradient[row] * input[column], -1, 1);
      }
      this.b1[row] -= LEARNING_RATE * hidden1Gradient[row];
    }
  }

  private updateFamilyStats(record: TradeOutcomeRecord, roi: number): void {
    const family = getContractFamilyForType(record.contractType);
    const entryHour = new Date(record.purchaseTime * 1000).getHours();
    const settlementHour = new Date(record.sellTime * 1000).getHours();
    this.updateAccumulator(this.familyHour, `${record.symbol}|${family}|${entryHour}`, record.profit > 0, roi);
    this.updateAccumulator(this.settlementHour, `${record.symbol}|${family}|${settlementHour}`, record.profit > 0, roi);
    this.updateAccumulator(this.familyOverall, family, record.profit > 0, roi);
  }

  private updateAccumulator(
    map: Map<string, FamilyAccumulator>,
    key: string,
    won: boolean,
    roi: number
  ): void {
    const current = map.get(key) ?? { samples: 0, wins: 0, roiSum: 0 };
    current.samples += 1;
    if (won) current.wins += 1;
    current.roiSum += clamp(roi, -10, 10);
    map.set(key, current);
  }

  private rememberId(id: string): void {
    this.processedIds.add(id);
    this.processedOrder.push(id);
    while (this.processedOrder.length > MAX_PROCESSED_IDS) {
      const removed = this.processedOrder.shift();
      if (removed) this.processedIds.delete(removed);
    }
  }
}
