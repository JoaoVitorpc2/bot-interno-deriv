'use strict';

import type { OpenPosition } from '@/hooks/use-open-positions';
import { formatSignedAmount, isGainPosition } from '@/lib/locale-format';
import { openPositionProfit } from '@/lib/position-amounts';
import { isTerminalContractUpdate } from '@/lib/ai/contract-lifecycle';

/**
 * Contract marker types supported by SmartCharts.
 */
export type ContractMarkerType =
  | 'TickContract'
  | 'NonTickContract'
  | 'AccumulatorContract';

export type MarkerDirection = 'up' | 'down';

/** Individual marker point passed in the `markers` array of a ContractMarker. */
export interface MarkerPoint {
  epoch: number;
  quote?: number | null;
  type: string;
  direction?: MarkerDirection;
  text?: string;
  textType?: string;
  displayOffsetY?: number;
  color?: string;
}

/**
 * A single contract marker entry for the SmartCharts `contracts_array` prop.
 */
export interface ContractMarker {
  type: ContractMarkerType;
  markers: MarkerPoint[];
  props: {
    isProfit: boolean;
    isRunning: boolean;
    contractMarkerLeftPadding: number;
    markerLabel: string | null;
  };
  direction: MarkerDirection;
  profitAndLossText: string | null;
  currentEpoch: number | null;
}

// Contract types supported in this project
const ACCUMULATOR_TYPES = new Set(['ACCU']);

// Rise/Fall UP contracts
const UP_CONTRACTS = new Set(['CALL', 'CALLE']);

// Rise/Fall DOWN contracts
const DOWN_CONTRACTS = new Set(['PUT', 'PUTE']);

/**
 * The New API removed legacy per-tick marker fields.
 * Keep the accumulator-specific marker and use spot/time markers for
 * other contracts without inferring a tick counter from unrelated updates.
 */
function getMarkerContractType(contractType: string): ContractMarkerType {
  return ACCUMULATOR_TYPES.has(contractType)
    ? 'AccumulatorContract'
    : 'NonTickContract';
}

function parseSpot(value: string | number | null | undefined): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Determines the marker direction for supported contract types.
 * CALL / CALLE → 'up', PUT / PUTE → 'down', ACCU → 'up' (neutral default).
 */
function getMarkerDirection(contractType: string): MarkerDirection {
  if (UP_CONTRACTS.has(contractType)) return 'up';
  if (DOWN_CONTRACTS.has(contractType)) return 'down';
  // Default to 'up' for ACCU and any unrecognised contract types
  return 'up';
}

/**
 * Formats profit/loss text for display on the chart marker.
 * Returns null if profit is not a valid number.
 */
function formatProfitLossText(profit: number, currency: string, locale: string): string | null {
  if (isNaN(profit)) return null;
  return `${formatSignedAmount(profit, locale)} ${currency}`;
}

/**
 * Calculates a full contract marker from a live open position.
 *
 * Marker anatomy for an open NonTickContract / TickContract:
 *  - entrySpot      @ entry_spot_time with entry_spot quote
 *  - startTime      @ date_start (expanded line, only for the last contract)
 *  - contractMarker @ date_start (the pill/arrow — tick chart only, granularity=0)
 *  - exitTimeCollapsed @ date_expiry (time-based contracts only)
 *
 * Marker anatomy for AccumulatorContract:
 *  - entrySpot  @ entry_spot_time with entry_spot quote
 *  - startTime  @ date_start (only for the last active contract)
 *
 * @param position       - An open position from useOpenPositions
 * @param isLastContract - Whether this is the most-recently started contract
 *                         (receives the expanded startTime line)
 * @param isMobile       - Adjusts contractMarkerLeftPadding (10 vs 100)
 * @param locale         - BCP-47 locale for the profit/loss text
 */
export function calculateMarkerFromPosition(
  position: OpenPosition,
  isLastContract: boolean,
  isMobile: boolean,
  locale: string
): ContractMarker | null {
  if (!position.date_start) return null;

  const contractType = position.contract_type ?? '';
  const type = getMarkerContractType(contractType);
  const direction = getMarkerDirection(contractType);
  // Parsed once, the same way every other profit display parses it, so the
  // marker's text and its colour can never disagree.
  const profit = openPositionProfit(position);
  const profitAndLossText = formatProfitLossText(profit, position.currency, locale);

  const entrySpotTime = position.entry_spot_time ?? position.date_start;
  const entrySpotQuote = parseSpot(position.entry_spot);

  const isProfit = isGainPosition(profit, position.profit_percentage);
  const isRunning = !isTerminalContractUpdate(position);

  const contractMarkerLeftPadding = isMobile ? 10 : 100;
  const isAccumulator = type === 'AccumulatorContract';

  const markers: MarkerPoint[] = [];

  // Entry spot marker — shown for all supported contract types
  if (entrySpotQuote !== null) {
    markers.push({
      epoch: entrySpotTime,
      quote: entrySpotQuote,
      type: 'entrySpot',
      direction,
    });
  }

  const isContractClosed = isTerminalContractUpdate(position);
  const exitSpotTime = position.exit_spot_time ?? null;
  const exitSpotQuote = parseSpot(position.exit_spot);

  if (!isAccumulator) {
    if (isContractClosed) {
      // --- Closed NonTick/Tick contract markers ---

      // exitSpot — filled dot at the exit price
      if (exitSpotTime !== null && exitSpotQuote !== null) {
        markers.push({
          epoch: exitSpotTime,
          quote: exitSpotQuote,
          type: 'exitSpot',
          direction,
        });

        // profitAndLossLabel — the P&L badge shown above/below the exit dot
        if (profitAndLossText !== null) {
          const exitAboveEntry =
            entrySpotQuote !== null ? exitSpotQuote >= entrySpotQuote : true;
          markers.push({
            epoch: exitSpotTime,
            quote: exitSpotQuote,
            type: 'profitAndLossLabel',
            direction,
            displayOffsetY: exitAboveEntry ? -24 : 24,
          });
        }
      }
    } else {
      // --- Running NonTick/Tick contract markers ---

      // startTimeCollapsed — collapsed start marker shown for all running contracts
      // when entry_spot is known. Creates the hollow circle + horizontal dotted line
      // at entry spot price, connecting contractMarker to entrySpot.
      if (entrySpotQuote !== null) {
        markers.push({
          epoch: position.date_start,
          quote: entrySpotQuote,
          type: 'startTimeCollapsed',
          direction,
        });
      }

      // startTime — expanded vertical dashed line, only for the most recently
      // purchased contract.
      if (isLastContract) {
        markers.push({
          epoch: position.date_start,
          ...(entrySpotQuote !== null ? { quote: entrySpotQuote } : {}),
          type: 'startTime',
          direction,
        });
      }

      // contractMarker — the pill/direction-arrow rendered at date_start.
      if (entrySpotQuote !== null) {
        // The New API does not return the legacy per-tick stream. Do not
        // fabricate a counter from unrelated contract status updates.
        markers.push({
          epoch: position.date_start,
          quote: entrySpotQuote,
          type: 'contractMarker',
          direction,
        });
      }

      // exitTimeCollapsed — dashed vertical end-time line at contract end
      if (position.date_expiry) {
        markers.push({
          epoch: position.date_expiry,
          quote: entrySpotQuote ?? 0,
          type: 'exitTimeCollapsed',
          direction,
        });
      }
    }
  } else {
    // Accumulator
    if (isContractClosed) {
      // Closed accumulator: show exit spot and P&L label
      if (exitSpotTime !== null && exitSpotQuote !== null) {
        markers.push({
          epoch: exitSpotTime,
          quote: exitSpotQuote,
          type: 'exitSpot',
          direction,
        });

        if (profitAndLossText !== null) {
          const exitAboveEntry =
            entrySpotQuote !== null ? exitSpotQuote >= entrySpotQuote : true;
          markers.push({
            epoch: exitSpotTime,
            quote: exitSpotQuote,
            type: 'profitAndLossLabel',
            direction,
            displayOffsetY: exitAboveEntry ? -24 : 24,
          });
        }
      }
    } else {
      // Running accumulator: show startTime line for the active (last) contract
      if (isLastContract) {
        markers.push({
          epoch: position.date_start,
          quote: entrySpotQuote ?? 0,
          type: 'startTime',
          direction,
        });
      }
    }
  }

  const currentEpoch = position.current_spot_time ?? Math.floor(Date.now() / 1000);

  return {
    type,
    markers,
    props: {
      isProfit,
      isRunning,
      contractMarkerLeftPadding,
      markerLabel: null,
    },
    direction,
    profitAndLossText,
    currentEpoch,
  };
}

/**
 * Computes the contracts_array for SmartCharts from a list of open positions.
 *
 * - Filters to positions matching the active symbol.
 * - Sorts by date_start descending so the most-recently purchased contract is
 *   index 0 and receives the expanded startTime line.
 */
export function calculateContractMarkers(
  positions: OpenPosition[],
  activeSymbol: string | undefined,
  isMobile: boolean,
  locale: string
): ContractMarker[] {
  if (!activeSymbol || positions.length === 0) return [];

  const filtered = positions.filter(
    (p) => p.underlying_symbol === activeSymbol
  );

  if (filtered.length === 0) return [];

  // Sort newest first so index 0 is the last-purchased contract
  const sorted = [...filtered].sort(
    (a, b) => (b.date_start ?? 0) - (a.date_start ?? 0)
  );

  const markers: ContractMarker[] = [];

  for (let i = 0; i < sorted.length; i++) {
    const marker = calculateMarkerFromPosition(sorted[i], i === 0, isMobile, locale);
    if (marker) markers.push(marker);
  }

  return markers;
}
