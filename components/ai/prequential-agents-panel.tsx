'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Bot,
  BrainCircuit,
  BarChart3,
  ChevronRight,
  CircleDollarSign,
  Cpu,
  Gauge,
  Layers,
  ListChecks,
  CalendarDays,
  Clock,
  Loader2,
  Radar,
  RefreshCw,
  ShieldCheck,
  ShieldAlert,
  Sparkles,
  Target,
  TrendingDown,
  TrendingUp,
  Wallet,
} from 'lucide-react';
import type { ActiveSymbol, DerivAccount, DerivWS, Tick } from '@deriv/core';
import { isDemoAccountType } from '@deriv/core';
import type { ClosedPosition } from '@/hooks/use-closed-positions';
import type { OpenPosition, ContractMonitoringHealth } from '@/hooks/use-open-positions';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { usePrequentialAi } from '@/hooks/use-prequential-ai';
import { useMarketScanner } from '@/hooks/use-market-scanner';
import { useDailyTradingJournal } from '@/hooks/use-daily-trading-journal';
import { useDemoAutoExecution } from '@/hooks/use-demo-auto-execution';
import { useAutoCloseDemoContracts } from '@/hooks/use-auto-close-demo-contracts';
import { evaluateCapitalProgression } from '@/lib/ai/capital-progression-agent';
import { coordinateMarkets } from '@/lib/ai/market-coordinator';
import type { ContractFamily, MarketCoordinatorDecision, MarketScannerRow } from '@/lib/ai/market-coordinator';
import { MARTINGALE_MAX_RECOVERY_STEPS } from '@/lib/ai/martingale';

function percent(value: number | null): string {
  return value === null || !Number.isFinite(value) ? '—' : `${(value * 100).toFixed(1)}%`;
}

function money(value: number | null, currency: string): string {
  if (value === null || !Number.isFinite(value)) return '—';
  try {
    return new Intl.NumberFormat('pt-BR', {
      style: 'currency',
      currency: currency || 'USD',
      maximumFractionDigits: 2,
    }).format(value);
  } catch {
    return `${value.toFixed(2)} ${currency || 'USD'}`;
  }
}

function localDateTime(epoch: number | null): string {
  if (!epoch || !Number.isFinite(epoch)) return '—';
  return new Intl.DateTimeFormat('pt-BR', {
    day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).format(new Date(epoch * 1000));
}

function tradeTypeLabel(contractType: string): string {
  const labels: Record<string, string> = {
    CALL: 'Rise', PUT: 'Fall', HIGHER: 'Higher', LOWER: 'Lower',
    DIGITOVER: 'Digit Over', DIGITUNDER: 'Digit Under', DIGITMATCH: 'Digit Match',
    DIGITDIFF: 'Digit Differs', DIGITEVEN: 'Digit Even', DIGITODD: 'Digit Odd',
    ONETOUCH: 'Touch', NOTOUCH: 'No Touch', MULTUP: 'Multiplier Up', MULTDOWN: 'Multiplier Down',
    ACCU: 'Accumulator', RANGE: 'Range',
  };
  return labels[contractType] ?? contractType;
}

function familyLabel(family: ContractFamily): string {
  const labels: Record<ContractFamily, string> = {
    DIGIT: 'Digits',
    RISE_FALL: 'Rise / Fall',
    HIGHER_LOWER: 'Higher / Lower',
    TOUCH: 'Touch',
    MULTIPLIER: 'Multipliers',
    ACCUMULATOR: 'Accumulators',
    RANGE: 'Ranges',
    OTHER: 'Outros',
  };
  return labels[family];
}

function familyTone(family: ContractFamily): string {
  if (family === 'DIGIT') return 'border-blue-500/30 bg-blue-500/10 text-blue-600 dark:text-blue-300';
  if (family === 'RISE_FALL' || family === 'HIGHER_LOWER') return 'border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-300';
  if (family === 'TOUCH') return 'border-violet-500/30 bg-violet-500/10 text-violet-600 dark:text-violet-300';
  if (family === 'MULTIPLIER' || family === 'ACCUMULATOR') return 'border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-300';
  return 'border-border bg-muted text-muted-foreground';
}

function marketSignal(row: MarketScannerRow) {
  if (row.directionProbabilityUp === null) return { label: 'Aguardando dados', icon: Activity, color: 'text-muted-foreground' };
  if (row.directionProbabilityUp >= 0.56) return { label: 'Viés de alta', icon: TrendingUp, color: 'text-emerald-500' };
  if (row.directionProbabilityUp <= 0.44) return { label: 'Viés de baixa', icon: TrendingDown, color: 'text-rose-500' };
  return { label: 'Neutro', icon: Activity, color: 'text-muted-foreground' };
}

function StatTile({
  label,
  value,
  detail,
  icon,
}: {
  label: string;
  value: string;
  detail: string;
  icon?: typeof Activity;
}) {
  const Icon = icon ?? Activity;
  return (
    <div className="min-w-0 rounded-2xl border border-border/70 bg-background/70 p-3.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-muted-foreground">{label}</span>
        <Icon className="h-4 w-4 text-primary" />
      </div>
      <p className="mt-2 truncate text-xl font-semibold tracking-tight tabular-nums">{value}</p>
      <p className="mt-1 truncate text-[11px] text-muted-foreground">{detail}</p>
    </div>
  );
}

function AgentMetricRow({
  name,
  evaluated,
  accuracy,
  brier,
  isCoordinator,
}: {
  name: string;
  evaluated: number;
  accuracy: number | null;
  brier: number | null;
  isCoordinator?: boolean;
}) {
  return (
    <div className={`flex items-center justify-between gap-3 rounded-xl border px-3.5 py-3 ${isCoordinator ? 'border-primary/30 bg-primary/5' : 'border-border/70 bg-background/60'}`}>
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <p className="truncate text-sm font-semibold">{name}</p>
          {isCoordinator && <Badge variant="outline" className="shrink-0 border-primary/30 text-primary">Meta-agente</Badge>}
        </div>
        <p className="mt-0.5 text-xs text-muted-foreground">{evaluated} avaliações · replay + ao vivo</p>
      </div>
      <div className="shrink-0 text-right">
        <p className="text-sm font-semibold tabular-nums">{percent(accuracy)}</p>
        <p className="text-xs text-muted-foreground">Brier {brier === null ? '—' : brier.toFixed(3)}</p>
      </div>
    </div>
  );
}

function MarketRowCard({ row, selected }: { row: MarketScannerRow; selected: boolean }) {
  const signal = marketSignal(row);
  const SignalIcon = signal.icon;
  const quote = row.quote === null ? '—' : row.quote.toFixed(Math.max(0, Math.min(8, row.pipSize)));
  const digitSignals = row.signals.filter(
    (item) => item.status === 'MONITOR' && row.availableContractTypes.includes(item.contractType)
  );
  const directionalBrier = row.agents
    .filter((agent) => ['momentum', 'mean-reversion', 'breakout', 'coordinator'].some((id) => id === agent.id))
    .map((agent) => agent.brier)
    .filter((value): value is number => value !== null);
  const bestBrier = directionalBrier.length ? Math.min(...directionalBrier) : null;

  return (
    <div className={`rounded-2xl border p-3.5 ${selected ? 'border-primary/40 bg-primary/5' : 'border-border/70 bg-background/60'}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <p className="truncate text-sm font-semibold">{row.name}</p>
            {selected && <Badge className="h-5 px-1.5 text-[10px]">Escolha do coordenador</Badge>}
            <Badge variant="outline" className={`h-5 px-1.5 text-[10px] ${row.isStreaming === false ? 'border-rose-500/30 text-rose-600' : 'border-emerald-500/30 text-emerald-600'}`}>{row.isStreaming === false ? 'Sem fluxo' : 'Ticks ao vivo'}</Badge>
          </div>
          <p className="mt-0.5 truncate text-[11px] text-muted-foreground">{row.symbol} · {row.market} / {row.submarket}</p>
        </div>
        <div className="shrink-0 text-right">
          <p className="font-mono text-sm font-semibold tabular-nums">{quote}</p>
          <p className="text-[10px] text-muted-foreground">cotação</p>
        </div>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
        <span className={`inline-flex items-center gap-1 font-medium ${signal.color}`}>
          <SignalIcon className="h-3.5 w-3.5" /> {signal.label}
        </span>
        <span className="text-muted-foreground">Prob. alta: {percent(row.directionProbabilityUp)}</span>
        <span className="text-muted-foreground">Brier: {bestBrier === null ? '—' : bestBrier.toFixed(3)}</span>
      </div>
      <div className="mt-3 flex flex-wrap gap-1.5">
        {row.availableFamilies.length ? row.availableFamilies.map((family) => (
          <span key={family} className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${familyTone(family)}`}>
            {familyLabel(family)}
          </span>
        )) : <span className="text-[11px] text-muted-foreground">Famílias não identificadas</span>}
      </div>
      <div className={`mt-3 rounded-lg px-2.5 py-2 text-[11px] leading-4 ${digitSignals.length > 0 ? 'border border-emerald-500/25 bg-emerald-500/5 text-emerald-700 dark:text-emerald-300' : 'bg-muted/40 text-muted-foreground'}`}>
        {digitSignals.length > 0
          ? `Sinal(is) Digit em monitoramento: ${digitSignals.map((item) => `${item.label} (${percent(item.probability)})`).join(' · ')}`
          : 'Nenhum sinal Digit acima da linha de base neste instante. A disponibilidade da família não significa entrada acionável.'}
      </div>
      <div className="mt-3 flex items-center justify-between border-t border-border/60 pt-2.5 text-[11px] text-muted-foreground">
        <span>{row.sampleTicks} ticks · {row.evaluatedTicks} avaliações walk-forward</span>
        <span>Volatilidade {row.regime === 'UNKNOWN' ? '—' : row.regime.toLowerCase()}</span>
      </div>
    </div>
  );
}

export function PrequentialAgentsPanel({
  activeSymbol,
  prices,
  pipSize,
  currentTick,
  ws,
  isConnected,
  activeAccount,
  closedPositions,
  openPositions,
  contractMonitoring,
  refreshClosedPositions,
}: {
  activeSymbol: ActiveSymbol | null;
  prices: number[];
  pipSize: number;
  currentTick: Tick | null;
  ws: DerivWS | null;
  isConnected: boolean;
  activeAccount: DerivAccount | null;
  closedPositions: ClosedPosition[];
  openPositions: OpenPosition[];
  contractMonitoring: ContractMonitoringHealth;
  refreshClosedPositions: (force?: boolean) => Promise<void>;
}) {
  const [activeTab, setActiveTab] = useState<'overview' | 'operations' | 'markets' | 'agents' | 'day' | 'capital'>('overview');
  const [refreshing, setRefreshing] = useState(false);
  const [eventPage, setEventPage] = useState(0);
  const snapshot = usePrequentialAi(
    activeSymbol?.underlying_symbol ?? null,
    prices,
    pipSize,
    currentTick
  );
  const scanner = useMarketScanner(ws, isConnected, activeSymbol?.underlying_symbol ?? null);
  const activeAccountId = activeAccount?.account_id ?? null;
  const journal = useDailyTradingJournal(ws, isConnected, activeAccountId, openPositions);
  const currentHour = new Date().getHours();
  const coordinatorFeedback = useMemo(() => ({
    currentHour,
    familyHourFeedback: journal.familyHourFeedback,
  }), [currentHour, journal.familyHourFeedback]);
  const decision = useMemo<MarketCoordinatorDecision>(() => {
    if (scanner.status !== 'LIVE') {
      return {
        status: 'OBSERVE',
        symbol: null,
        marketName: null,
        strategy: null,
        contractType: null,
        barrier: undefined,
        evaluated: 0,
        probability: null,
        confidence: null,
        supportingAgents: [],
        reason: scanner.status === 'SCANNING'
          ? `Preparando o universo completo: ${scanner.markets.length}/${scanner.watchedCount} mercados carregados. O coordenador só classifica o melhor sinal após o scanner ficar ao vivo.`
          : scanner.error ?? 'Aguardando conexão e inicialização do scanner multiativo.',
      };
    }
    return coordinateMarkets(scanner.markets, coordinatorFeedback);
  }, [scanner.status, scanner.markets, scanner.watchedCount, scanner.error, coordinatorFeedback]);
  const autoClose = useAutoCloseDemoContracts({
    ws,
    isConnected,
    account: activeAccount,
    openPositions,
  });
  const autoExecution = useDemoAutoExecution({
    ws,
    isConnected,
    account: activeAccount,
    decision,
    journal,
    openPositions,
    entryGateOpen: autoClose.entryGateOpen,
  });
  const appliedStartupSettlementsRef = useRef(new Set<number>());
  useEffect(() => {
    for (const settlement of autoClose.settlements) {
      if (appliedStartupSettlementsRef.current.has(settlement.contractId)) continue;
      appliedStartupSettlementsRef.current.add(settlement.contractId);
      autoExecution.recordExternalSettlement(
        settlement.contractId,
        settlement.profit,
        settlement.sellTime,
        settlement.sellPrice
      );
    }
  }, [autoClose.settlements, autoExecution.recordExternalSettlement]);

  useEffect(() => {
    if (autoClose.status !== 'DONE') return;
    void Promise.all([refreshClosedPositions(), journal.refresh()]);
  }, [autoClose.status, refreshClosedPositions, journal.refresh]);
  const balance = Number.parseFloat(activeAccount?.balance ?? '0');
  const currency = activeAccount?.currency ?? 'USD';
  const capitalHistory = useMemo(() => journal.learningTrades
    .filter((trade) => trade.status === 'CLOSED' && trade.sellPrice !== null && trade.sellTime !== null)
    .map((trade) => ({
      buy_price: trade.buyPrice,
      sell_price: trade.sellPrice as number,
      sell_time: trade.sellTime as number,
    })), [journal.learningTrades]);
  const capital = useMemo(
    () => evaluateCapitalProgression(capitalHistory, balance),
    [capitalHistory, balance]
  );

  const tabs = [
    { id: 'overview' as const, label: 'Visão geral', icon: Gauge },
    { id: 'operations' as const, label: 'Operações', icon: ListChecks },
    { id: 'markets' as const, label: 'Mercados', icon: Radar },
    { id: 'agents' as const, label: 'Agentes', icon: BrainCircuit },
    { id: 'day' as const, label: 'Dia', icon: CalendarDays },
    { id: 'capital' as const, label: 'Capital', icon: Wallet },
  ];

  const aggregateAgents = useMemo(() => {
    const totals = new Map<string, { name: string; evaluated: number; correct: number; brierWeighted: number; brierWeight: number }>();
    for (const market of scanner.markets) {
      for (const agent of market.agents) {
        const current = totals.get(agent.id) ?? { name: agent.name, evaluated: 0, correct: 0, brierWeighted: 0, brierWeight: 0 };
        current.evaluated += agent.evaluated;
        current.correct += agent.correct;
        if (agent.brier !== null && Number.isFinite(agent.brier) && agent.evaluated > 0) {
          current.brierWeighted += agent.brier * agent.evaluated;
          current.brierWeight += agent.evaluated;
        }
        totals.set(agent.id, current);
      }
    }
    return Array.from(totals.entries()).map(([id, value]) => ({
      id: id as typeof scanner.markets[number]['agents'][number]['id'],
      name: value.name,
      evaluated: value.evaluated,
      correct: value.correct,
      accuracy: value.evaluated > 0 ? value.correct / value.evaluated : null,
      brier: value.brierWeight > 0 ? value.brierWeighted / value.brierWeight : null,
    }));
  }, [scanner.markets]);
  const scannerEvaluatedTotal = scanner.markets.reduce((sum, market) => sum + market.evaluatedTicks, 0);
  const marketsWithEvaluations = scanner.markets.filter((market) => market.evaluatedTicks > 0).length;
  const marketsComparedLive = scanner.markets.filter((market) => market.isStreaming && market.exchangeIsOpen).length;
  const candidateCount = scanner.markets.length;
  const activeAgentCount = aggregateAgents.length;
  const eventPageSize = 100;
  const eventPageCount = Math.max(1, Math.ceil(journal.eventsToday.length / eventPageSize));
  const safeEventPage = Math.min(eventPage, eventPageCount - 1);
  const visibleEvents = journal.eventsToday.slice(
    safeEventPage * eventPageSize,
    (safeEventPage + 1) * eventPageSize
  );
  const adapterCoverage = scanner.markets.reduce((all, market) => {
    for (const adapter of market.adapters) {
      if (!all.some((item) => item.family === adapter.family)) all.push(adapter);
    }
    return all;
  }, [] as MarketScannerRow['adapters']);
  const topAgent = [...aggregateAgents]
    .filter((agent) => ['momentum', 'mean-reversion', 'breakout', 'coordinator'].some((id) => id === agent.id) && agent.brier !== null)
    .sort((left, right) => (left.brier ?? 1) - (right.brier ?? 1))[0];
  const botOpenOperations = autoExecution.operations.filter((operation) => operation.status === 'OPEN');
  const botClosedOperations = autoExecution.operations.filter((operation) => operation.status !== 'OPEN');
  const botWins = autoExecution.operations.filter((operation) => operation.status === 'WON').length;
  const botLosses = autoExecution.operations.filter((operation) => operation.status === 'LOST').length;
  const botRealizedPnl = botClosedOperations.reduce((sum, operation) => sum + (operation.profit ?? 0), 0);

  useEffect(() => {
    if (activeTab !== 'capital' || !activeAccountId) return;
    const interval = setInterval(() => {
      void refreshClosedPositions();
    }, 30_000);
    return () => clearInterval(interval);
  }, [activeTab, activeAccountId, refreshClosedPositions]);

  async function handleRefreshHistory() {
    setRefreshing(true);
    try {
      await Promise.all([refreshClosedPositions(), journal.refresh()]);
    } finally {
      setRefreshing(false);
    }
  }

  return (
    <section className="mx-auto w-full max-w-6xl px-3 pb-7 sm:px-4">
      <div className="overflow-hidden rounded-[26px] border border-border/80 bg-card shadow-lg">
        <div className="relative overflow-hidden bg-gradient-to-br from-slate-950 via-slate-900 to-blue-950 px-4 py-5 text-white sm:px-6 sm:py-6">
          <div className="pointer-events-none absolute -right-12 -top-16 h-52 w-52 rounded-full bg-blue-500/20 blur-3xl" />
          <div className="pointer-events-none absolute -bottom-24 left-1/3 h-44 w-44 rounded-full bg-cyan-400/10 blur-3xl" />
          <div className="relative">
            <div className="flex items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2.5">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl border border-white/15 bg-white/10">
                  <BrainCircuit className="h-5 w-5 text-cyan-300" />
                </div>
                <div className="min-w-0">
                  <p className="text-[10px] font-semibold uppercase tracking-[0.22em] text-blue-200">Bot Interno · Intelligence Desk</p>
                  <h2 className="mt-0.5 truncate text-xl font-bold tracking-tight sm:text-2xl">Central de Inteligência</h2>
                </div>
              </div>
              <Badge className="shrink-0 border border-emerald-300/25 bg-emerald-400/10 text-emerald-200 hover:bg-emerald-400/10">
                <span className={`mr-1.5 inline-block h-1.5 w-1.5 rounded-full ${isConnected ? 'animate-pulse bg-emerald-300' : 'bg-amber-300'}`} />
                {isConnected ? 'Conectado' : 'Offline'}
              </Badge>
            </div>

            <p className="mt-4 max-w-2xl text-sm leading-6 text-slate-300">
              Scanner multiativo em todos os símbolos retornados pela Deriv, especialistas prequential independentes por mercado e feedback neural por resultados reais. O símbolo na URL pertence apenas ao gráfico; não filtra o scanner nem o coordenador. A execução contínua está disponível somente em conta DEMO.
            </p>

            <div className="mt-4 flex flex-wrap gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-full border border-white/15 bg-white/10 px-3 py-1.5 text-[11px] font-medium text-slate-100">
                <Radar className="h-3.5 w-3.5 text-cyan-300" /> {scanner.markets.length}/{scanner.watchedCount} mercados carregados
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-white/15 bg-white/10 px-3 py-1.5 text-[11px] font-medium text-slate-100">
                <Bot className="h-3.5 w-3.5 text-violet-300" /> {activeAgentCount + 2} agentes / meta-agentes
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-white/15 bg-white/10 px-3 py-1.5 text-[11px] font-medium text-slate-100">
                <ShieldCheck className="h-3.5 w-3.5 text-emerald-300" /> {autoExecution.enabled ? 'DEMO armado' : 'Execução desligada'}
              </span>
            </div>
          </div>
        </div>

        {isDemoAccountType(activeAccount?.account_type) && (
          <div className="border-b border-border/70 px-3 py-3 sm:px-5">
            <div className={`rounded-xl border p-3 ${autoClose.status === 'PARTIAL' || autoClose.status === 'ERROR' ? 'border-amber-500/30 bg-amber-500/5' : 'border-emerald-500/25 bg-emerald-500/5'}`}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm font-semibold">Encerramento automático da conta DEMO</p>
                <Badge variant={autoClose.status === 'DONE' ? 'default' : autoClose.status === 'PARTIAL' || autoClose.status === 'ERROR' ? 'destructive' : 'outline'}>
                  {autoClose.status === 'CHECKING' ? 'Conferindo contratos' : autoClose.status === 'DONE' ? 'Concluído' : autoClose.status === 'PARTIAL' ? 'Parcial' : autoClose.status === 'ERROR' ? 'Falha' : 'Aguardando'}
                </Badge>
              </div>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">{autoClose.message}</p>
              {autoClose.remainingContractIds.length > 0 && (
                <p className="mt-1 break-words text-[11px] font-medium text-amber-700 dark:text-amber-300">
                  Ainda abertos: {autoClose.remainingContractIds.join(', ')}
                </p>
              )}
              <p className="mt-1 text-[10px] leading-4 text-muted-foreground">
                A venda antecipada usa o preço de mercado atual e pode realizar lucro ou prejuízo. Se a Deriv confirmar que uma posição ainda não é vendável, o executor DEMO pode continuar enquanto a monitora. Contas reais não são afetadas.
              </p>
            </div>
          </div>
        )}

        <div className="border-b border-border/70 px-3 py-3 sm:px-5">
          <div className="rounded-xl border border-border/70 bg-background/70 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-sm font-semibold">Monitor de contratos por ID</p>
                <p className="mt-0.5 text-[11px] text-muted-foreground">Uma assinatura proposal_open_contract individual para cada posição aberta da conta.</p>
              </div>
              <Badge variant={contractMonitoring.status === 'HEALTHY' ? 'default' : contractMonitoring.status === 'DEGRADED' ? 'destructive' : 'outline'}>
                {contractMonitoring.status === 'HEALTHY' ? 'Ao vivo' : contractMonitoring.status === 'DEGRADED' ? 'Com falhas' : contractMonitoring.status === 'STARTING' ? 'Conectando' : 'Desconectado'}
              </Badge>
            </div>
            <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3">
              <div className="rounded-lg bg-muted/40 p-2.5">
                <p className="text-[10px] text-muted-foreground">Contratos abertos</p>
                <p className="mt-1 text-lg font-bold tabular-nums">{contractMonitoring.openContractCount}</p>
              </div>
              <div className="rounded-lg bg-muted/40 p-2.5">
                <p className="text-[10px] text-muted-foreground">Assinaturas por contract_id</p>
                <p className="mt-1 text-lg font-bold tabular-nums">{contractMonitoring.activeSubscriptions}</p>
              </div>
              <div className="rounded-lg bg-muted/40 p-2.5">
                <p className="text-[10px] text-muted-foreground">Pendentes / falhas</p>
                <p className="mt-1 text-lg font-bold tabular-nums">{contractMonitoring.pendingSubscriptions} / {contractMonitoring.failedSubscriptions}</p>
              </div>
              <div className="rounded-lg bg-muted/40 p-2.5">
                <p className="text-[10px] text-muted-foreground">Fluxo de transações</p>
                <p className="mt-1 text-sm font-semibold">{contractMonitoring.transactionStreamReady ? 'Conectado' : 'Indisponível'}</p>
                <p className="text-[10px] text-muted-foreground">{contractMonitoring.transactionEvents} eventos recebidos</p>
              </div>
              <div className="rounded-lg bg-muted/40 p-2.5">
                <p className="text-[10px] text-muted-foreground">Histórico de atualizações</p>
                <p className="mt-1 text-lg font-bold tabular-nums">{contractMonitoring.contractUpdateHistoryLoaded}</p>
                <p className="text-[10px] text-muted-foreground">{contractMonitoring.contractUpdateHistoryPending} pendentes · {contractMonitoring.contractUpdateHistoryFailed} falhas</p>
              </div>
              <div className="rounded-lg bg-muted/40 p-2.5">
                <p className="text-[10px] text-muted-foreground">Último update / transação</p>
                <p className="mt-1 text-sm font-semibold tabular-nums">{contractMonitoring.lastUpdateAt ? new Date(contractMonitoring.lastUpdateAt).toLocaleTimeString('pt-BR') : '—'}</p>
                <p className="text-[10px] text-muted-foreground">{contractMonitoring.lastTransactionAt ? new Date(contractMonitoring.lastTransactionAt).toLocaleTimeString('pt-BR') : 'Sem evento'}</p>
              </div>
            </div>
            {contractMonitoring.lastError && (
              <p className="mt-2 break-words text-[11px] text-rose-600 dark:text-rose-300">{contractMonitoring.lastError}</p>
            )}
            <p className="mt-2 text-[10px] leading-4 text-muted-foreground">Vitórias, derrotas e vendas são atualizadas pelo evento final do contrato; o histórico não depende de esperar uma nova consulta periódica.</p>
          </div>
        </div>

        <div className="border-b border-border/70 bg-muted/30 px-3 py-2 sm:px-5">
          <div className="grid grid-cols-3 gap-1 sm:grid-cols-6">
            {tabs.map((tab) => {
              const Icon = tab.icon;
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                  className={`flex min-w-0 flex-col items-center justify-center gap-1 rounded-xl px-1.5 py-2.5 text-[10px] font-semibold transition-colors sm:flex-row sm:gap-2 sm:text-xs ${active ? 'bg-primary text-primary-foreground shadow-sm' : 'text-muted-foreground hover:bg-background hover:text-foreground'}`}
                >
                  <Icon className="h-4 w-4" />
                  <span className="truncate">{tab.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="space-y-4 p-3.5 sm:p-5">
          {activeTab === 'overview' && (
            <>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <StatTile label="Símbolos retornados" value={scanner.universeCount.toString()} detail="universo informado pela Deriv" icon={Layers} />
                <StatTile label="Mercados no scanner" value={scanner.watchedCount.toString()} detail={`${scanner.liveCount}/${scanner.watchedCount} com ticks ao vivo`} icon={Radar} />
                <StatTile label="Previsões avaliadas" value={scannerEvaluatedTotal.toLocaleString('pt-BR')} detail={`${marketsWithEvaluations}/${scanner.watchedCount} ativos · soma multiativo`} icon={BarChart3} />
                <StatTile label="Melhor Brier agregado" value={topAgent?.brier === null || !topAgent ? '—' : topAgent.brier.toFixed(3)} detail={topAgent?.name ?? 'aguardando amostra nos mercados'} icon={Target} />
              </div>

              <div className="grid grid-cols-1 gap-3 lg:grid-cols-[1.15fr_0.85fr]">
                <Card className="rounded-2xl border-border/70 shadow-none">
                  <CardContent className="p-4 sm:p-5">
                    <div className="flex items-center justify-between gap-3">
                      <div>
                        <p className="text-[10px] font-bold uppercase tracking-[0.16em] text-primary">Agente coordenador</p>
                        <h3 className="mt-1 text-base font-bold">Escolha de mercado e estratégia</h3>
                      </div>
                      <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-primary/10 text-primary">
                        <Cpu className="h-5 w-5" />
                      </div>
                    </div>

                    {decision.status === 'CANDIDATE' ? (
                      <div className="mt-4 rounded-2xl border border-emerald-500/25 bg-emerald-500/5 p-3.5">
                        <div className="flex items-center justify-between gap-2">
                          <Badge className="bg-emerald-600 text-white hover:bg-emerald-600">Melhor sinal entre os mercados</Badge>
                          <span className="text-[10px] font-medium text-muted-foreground">não é ordem de compra</span>
                        </div>
                        <div className="mt-3 flex items-end justify-between gap-3">
                          <div className="min-w-0">
                            <p className="truncate text-lg font-bold">{decision.marketName}</p>
                            <p className="text-xs text-muted-foreground">{decision.symbol} · {decision.strategy}</p>
                          </div>
                          <div className="shrink-0 text-right">
                            <p className="text-2xl font-bold tabular-nums">{percent(decision.probability)}</p>
                            <p className="text-[10px] text-muted-foreground">probabilidade estimada</p>
                          </div>
                        </div>
                        <p className="mt-3 text-xs leading-5 text-muted-foreground">{decision.reason}</p>
                        <p className="mt-2 text-[10px] text-muted-foreground">Comparação global: {marketsComparedLive}/{scanner.watchedCount} mercados abertos com ticks ao vivo. O coordenador escolhe um único melhor candidato por ciclo.</p>
                        {decision.supportingAgents.length > 0 && (
                          <div className="mt-3 flex flex-wrap gap-1.5">
                            {decision.supportingAgents.map((agent) => (
                              <span key={agent} className="rounded-full border border-border bg-background px-2 py-1 text-[10px] text-muted-foreground">{agent}</span>
                            ))}
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="mt-4 rounded-2xl border border-dashed border-border bg-muted/30 p-4">
                        <div className="flex items-center gap-2 text-sm font-semibold">
                          <Activity className="h-4 w-4 text-muted-foreground" /> Nenhuma oportunidade validada
                        </div>
                        <p className="mt-2 text-xs leading-5 text-muted-foreground">{scanner.status === 'SCANNING' ? `Carregando cotações e contratos: ${scanner.markets.length}/${scanner.watchedCount} mercados prontos.` : decision.reason}</p>
                        <p className="mt-2 text-[10px] text-muted-foreground">Mercados comparados ao vivo: {marketsComparedLive}/{scanner.watchedCount}. O símbolo da URL é somente o gráfico.</p>
                      </div>
                    )}
                    <button type="button" onClick={() => setActiveTab('markets')} className="mt-3 inline-flex items-center gap-1 text-xs font-semibold text-primary hover:underline">
                      Ver scanner completo <ChevronRight className="h-3.5 w-3.5" />
                    </button>
                  </CardContent>
                </Card>

                <Card className="rounded-2xl border-border/70 shadow-none">
                  <CardContent className="p-4 sm:p-5">
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <p className="text-[10px] font-bold uppercase tracking-[0.16em] text-primary">Ativo selecionado no gráfico</p>
                        <h3 className="mt-1 text-base font-bold">{activeSymbol?.underlying_symbol_name ?? 'Aguardando ativo'}</h3>
                      </div>
                      <Badge variant="outline">Visão individual</Badge>
                    </div>
                    <p className="mt-2 text-[11px] leading-4 text-muted-foreground">Este quadro é apenas a leitura individual do gráfico e do parâmetro ?chartSymbol=. Ele não restringe o scanner: todos os símbolos não suspensos têm seu próprio motor prequential, e o coordenador compara o universo completo.</p>
                    <div className="mt-4 grid grid-cols-2 gap-2">
                      <div className="rounded-xl bg-muted/50 p-3">
                        <p className="text-[11px] text-muted-foreground">Viés direcional</p>
                        <p className="mt-1 text-sm font-bold">{snapshot.directionLabel}</p>
                      </div>
                      <div className="rounded-xl bg-muted/50 p-3">
                        <p className="text-[11px] text-muted-foreground">Regime</p>
                        <p className="mt-1 text-sm font-bold">{snapshot.regime}</p>
                      </div>
                      <div className="rounded-xl bg-muted/50 p-3">
                        <p className="text-[11px] text-muted-foreground">Prob. de alta</p>
                        <p className="mt-1 text-sm font-bold tabular-nums">{percent(snapshot.directionProbabilityUp)}</p>
                      </div>
                      <div className="rounded-xl bg-muted/50 p-3">
                        <p className="text-[11px] text-muted-foreground">Ticks na amostra</p>
                        <p className="mt-1 text-sm font-bold tabular-nums">{snapshot.sampleTicks}</p>
                      </div>
                    </div>
                  </CardContent>
                </Card>
              </div>

              <div className="rounded-2xl border border-border/70 bg-background/70 p-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <Cpu className="h-4 w-4 text-primary" />
                      <h3 className="text-sm font-bold">Execução autônoma protegida</h3>
                      <Badge variant="outline">Somente DEMO</Badge>
                    </div>
                    <p className="mt-1.5 text-xs leading-5 text-muted-foreground">Executor contínuo em DEMO, desligado por padrão. Ao ativar, tenta entrar imediatamente usando o melhor candidato prequential atual; depois avalia novos sinais. A família exibida pelo scanner indica disponibilidade de contrato, não uma ordem. Cada entrada usa stake fixa de 0,35 na moeda da conta, sempre com duas casas decimais. Ainda precisa de candidato do coordenador, contrato com adaptador ativo, proposta atual, stake e duração aceitas pela Deriv. O payout é registrado, mas não bloqueia a entrada por comparação com o ponto de equilíbrio. Conta real é sempre bloqueada. Mantenha esta página aberta e conectada.</p>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant={autoExecution.enabled ? 'destructive' : 'default'}
                    disabled={!isDemoAccountType(activeAccount?.account_type)}
                    onClick={() => autoExecution.setEnabled(!autoExecution.enabled)}
                  >
                    {autoExecution.enabled ? 'Pausar DEMO' : 'Ativar DEMO · entrada imediata'}
                  </Button>
                </div>
                <div className="mt-3 flex items-start gap-2 rounded-xl bg-muted/50 p-3 text-xs leading-5">
                  <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                  <div className="min-w-0">
                    <p className="font-semibold">{autoExecution.status === 'PURCHASED' ? 'Compra DEMO confirmada' : autoExecution.status === 'BUYING' ? 'Solicitando proposta e enviando entrada' : autoExecution.enabled ? 'Modo DEMO armado' : 'Execução desligada'}</p>
                    <p className="text-muted-foreground">{autoExecution.message}</p>
                    {decision.status === 'CANDIDATE' ? (
                      <p className="mt-1 text-emerald-700 dark:text-emerald-300">
                        Melhor sinal no universo: {decision.marketName ?? decision.symbol} · {decision.strategy} · {percent(decision.probability)} · {decision.evaluated} avaliações neste ativo.
                      </p>
                    ) : (
                      <p className="mt-1">Coordenador: {decision.reason}</p>
                    )}
                  </div>
                </div>
              </div>

              <div className="flex items-start gap-2 rounded-2xl border border-amber-500/25 bg-amber-500/5 p-3.5">
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                <p className="text-xs leading-5 text-muted-foreground">O coordenador escolhe o melhor candidato estatístico entre os mercados monitorados. O filtro de ponto de equilíbrio do payout não bloqueia mais as entradas DEMO; isso pode gerar operações com expectativa matemática negativa. Continuam obrigatórios contrato suportado, proposta válida, duração e stake aceitas pela Deriv, além da trava contra compras duplicadas.</p>
              </div>
            </>
          )}

          {activeTab === 'markets' && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-end justify-between gap-2">
                <div>
                  <h3 className="text-base font-bold">Scanner multiativo</h3>
                  <p className="mt-0.5 text-xs text-muted-foreground">Todos os {scanner.watchedCount || scanner.universeCount} símbolos não suspensos retornados pela Deriv, incluindo o ativo do gráfico. Cada um recebe seu próprio motor prequential; a escolha de um símbolo no gráfico não reduz o universo de análise.</p>
                </div>
                <Badge variant={scanner.status === 'LIVE' ? 'default' : 'outline'}>
                  {scanner.status === 'LIVE' ? `Ao vivo · ${scanner.liveCount}/${scanner.watchedCount}` : scanner.status === 'SCANNING' ? 'Analisando' : scanner.status === 'ERROR' ? 'Atenção' : 'Parado'}
                </Badge>
              </div>
              {scanner.status === 'ERROR' && (
                <div className="rounded-xl border border-rose-500/25 bg-rose-500/5 p-3 text-xs text-rose-600">{scanner.error}</div>
              )}
              {scanner.streamWarning && (
                <div className="rounded-xl border border-amber-500/25 bg-amber-500/5 p-3 text-xs leading-5 text-amber-700 dark:text-amber-300">{scanner.streamWarning}</div>
              )}
              {scanner.status === 'SCANNING' && scanner.markets.length === 0 && (
                <div className="flex items-center gap-2 rounded-xl border border-dashed p-4 text-sm text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin" /> Consultando símbolos, contratos e histórico de ticks…
                </div>
              )}
              <div className={`rounded-2xl border p-3.5 ${decision.status === 'CANDIDATE' ? 'border-emerald-500/25 bg-emerald-500/5' : 'border-amber-500/25 bg-amber-500/5'}`}>
                <div className="flex items-center justify-between gap-2">
                  <p className="text-sm font-semibold">Decisão atual do coordenador</p>
                  <Badge variant={decision.status === 'CANDIDATE' ? 'default' : 'outline'}>
                    {decision.status === 'CANDIDATE' ? 'Candidato pré-selecionado' : 'Em observação'}
                  </Badge>
                </div>
                {decision.status === 'CANDIDATE' ? (
                  <p className="mt-1.5 text-xs leading-5">
                    {decision.marketName} · {decision.strategy} · probabilidade estimada {percent(decision.probability)} · {decision.evaluated} avaliações walk-forward neste mercado.
                  </p>
                ) : (
                  <p className="mt-1.5 text-xs leading-5 text-muted-foreground">{decision.reason}</p>
                )}
              </div>
              {scanner.markets.length > 0 ? (
                <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
                  {scanner.markets.map((market) => (
                    <MarketRowCard key={market.symbol} row={market} selected={decision.symbol === market.symbol} />
                  ))}
                </div>
              ) : scanner.status !== 'SCANNING' ? (
                <div className="rounded-xl border border-dashed p-4 text-sm text-muted-foreground">Nenhum mercado disponível para exibir.</div>
              ) : null}
              {adapterCoverage.length > 0 && (
                <div className="rounded-2xl border border-border/70 p-3.5">
                  <h4 className="text-sm font-semibold">Famílias de contrato reconhecidas</h4>
                  <p className="mt-1 text-[11px] leading-4 text-muted-foreground">Este quadro informa quais contratos existem nos ativos monitorados e quais modelos têm adaptador. Não representa sinais de compra em tempo real.</p>
                  <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {adapterCoverage.map((adapter) => (
                      <div key={adapter.family} className="rounded-xl bg-muted/40 p-3">
                        <div className="flex items-center justify-between gap-2">
                          <p className="text-xs font-semibold">{familyLabel(adapter.family)}</p>
                          <Badge variant={adapter.status === 'SIGNAL_READY' ? 'default' : 'outline'}>
                            {adapter.status === 'SIGNAL_READY' ? 'Modelo estatístico mapeado' : 'Somente descoberta / calibração'}
                          </Badge>
                        </div>
                        <p className="mt-1.5 text-[11px] leading-4 text-muted-foreground">{adapter.note}</p>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              <p className="text-[11px] leading-5 text-muted-foreground">O scanner mantém uma avaliação independente por símbolo não suspenso retornado por active_symbols. Se outra parte do app precisar limpar a família de assinaturas de ticks, o scanner reconstrói seus fluxos automaticamente. O parâmetro ?chartSymbol= controla somente o gráfico; a análise e a seleção autônoma usam todos os mercados monitorados.</p>
            </div>
          )}

          {activeTab === 'agents' && (
            <div className="space-y-3">
              <div>
                <h3 className="text-base font-bold">Agentes e avaliação prequential</h3>
                <p className="mt-0.5 text-xs text-muted-foreground">Métricas agregadas dos {scanner.watchedCount} mercados monitorados; {marketsWithEvaluations} já possuem avaliações.</p>
              </div>
              <div className="grid grid-cols-1 gap-2">
                {aggregateAgents.map((agent) => (
                  <AgentMetricRow
                    key={agent.id}
                    name={agent.name}
                    evaluated={agent.evaluated}
                    accuracy={agent.accuracy}
                    brier={agent.brier}
                    isCoordinator={agent.id === 'coordinator'}
                  />
                ))}
              </div>
              <div className="rounded-2xl border border-border/70 bg-background/70 p-4">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <p className="text-sm font-semibold">Rede neural de resultados</p>
                    <p className="mt-0.5 text-[11px] text-muted-foreground">Aprendizado online em duas camadas ocultas</p>
                  </div>
                  <Badge variant="outline">36 → 12 → 8 → 1</Badge>
                </div>
                <div className="mt-3 grid grid-cols-3 gap-2">
                  <div className="rounded-xl bg-muted/50 p-2.5"><p className="text-[10px] text-muted-foreground">Trades</p><p className="mt-1 text-lg font-bold tabular-nums">{journal.network.trainedTrades}</p></div>
                  <div className="rounded-xl bg-muted/50 p-2.5"><p className="text-[10px] text-muted-foreground">Acurácia</p><p className="mt-1 text-lg font-bold tabular-nums">{percent(journal.network.accuracy)}</p></div>
                  <div className="rounded-xl bg-muted/50 p-2.5"><p className="text-[10px] text-muted-foreground">Brier</p><p className="mt-1 text-lg font-bold tabular-nums">{journal.network.brier === null ? '—' : journal.network.brier.toFixed(3)}</p></div>
                </div>
                <p className="mt-3 text-[11px] leading-5 text-muted-foreground">Cada operação encerrada é prevista antes de ser usada para treinar a rede. Trades manuais são atribuídos apenas ao ativo, contrato e horário; não são creditados a um agente específico sem metadados de origem.</p>
              </div>

              <div className="rounded-2xl border border-primary/20 bg-primary/5 p-3.5">
                <div className="flex items-center gap-2 text-sm font-semibold">
                  <Sparkles className="h-4 w-4 text-primary" /> Como os agentes colaboram
                </div>
                <p className="mt-2 text-xs leading-5 text-muted-foreground">Momentum, reversão e rompimento produzem previsões independentes. O Coordenador combina essas previsões usando o desempenho medido antes do próximo tick. Frequência e transição analisam os dígitos separadamente. O scanner compara os resultados entre mercados e só destaca famílias de contrato que a Deriv informa como disponíveis.</p>
              </div>
              <p className="text-[11px] text-muted-foreground">As avaliações incluem replay walk-forward do histórico disponível e ticks ao vivo: cada previsão histórica usa apenas dados anteriores e é pontuada no tick seguinte. Acurácia isolada não mede rentabilidade. Brier menor indica probabilidades mais bem calibradas; nenhum desses números garante retorno financeiro.</p>
            </div>
          )}

          {activeTab === 'operations' && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h3 className="text-base font-bold">Operações do bot</h3>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    Compras confirmadas pelo executor nesta versão, separadas por conta e atualizadas quando o contrato é liquidado.
                  </p>
                </div>
                <Button type="button" size="sm" variant="outline" disabled={refreshing || journal.status === 'LOADING'} onClick={() => void handleRefreshHistory()}>
                  <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${refreshing || journal.status === 'LOADING' ? 'animate-spin' : ''}`} /> Atualizar
                </Button>
              </div>

              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <StatTile label="Operações registradas" value={autoExecution.operations.length.toString()} detail="compras confirmadas pelo bot" icon={Activity} />
                <StatTile label="Em aberto" value={botOpenOperations.length.toString()} detail="aguardando liquidação" icon={Clock} />
                <StatTile label="Vitórias / perdas" value={`${botWins} / ${botLosses}`} detail="contratos encerrados" icon={BarChart3} />
                <StatTile label="Resultado realizado" value={money(botRealizedPnl, currency)} detail={currency} icon={CircleDollarSign} />
              </div>

              <div className="rounded-2xl border border-border/70 bg-background/60 p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <ShieldCheck className="h-4 w-4 text-primary" />
                      <p className="text-sm font-semibold">Martingale protegido</p>
                      <Badge variant={autoExecution.martingaleEnabled ? 'default' : 'outline'}>
                        {autoExecution.martingaleEnabled ? 'Ativo em DEMO' : 'Desligado'}
                      </Badge>
                    </div>
                    <p className="mt-1 text-[11px] leading-5 text-muted-foreground">
                      Stake-base de {money(0.35, currency)}. No máximo {MARTINGALE_MAX_RECOVERY_STEPS} etapas; stake de recuperação limitada a 4× a base e 1% do saldo, com exposição total da sequência limitada a 7× a base e 3% do saldo.
                    </p>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant={autoExecution.martingaleEnabled ? 'destructive' : 'default'}
                    disabled={!isDemoAccountType(activeAccount?.account_type) || (!autoExecution.martingaleEnabled && botOpenOperations.length > 0)}
                    onClick={() => autoExecution.setMartingaleEnabled(!autoExecution.martingaleEnabled)}
                  >
                    {autoExecution.martingaleEnabled ? 'Pausar Martingale' : 'Ativar Martingale DEMO'}
                  </Button>
                </div>
                <p className="mt-2 text-[11px] leading-5 text-muted-foreground">{autoExecution.message}</p>
                <div className="mt-3 grid grid-cols-2 gap-2">
                  <div className="rounded-xl bg-muted/50 p-3">
                    <p className="text-[11px] text-muted-foreground">Valor pendente de recuperação</p>
                    <p className="mt-1 text-base font-bold tabular-nums">{money(autoExecution.recoveryDebt, currency)}</p>
                  </div>
                  <div className="rounded-xl bg-muted/50 p-3">
                    <p className="text-[11px] text-muted-foreground">Próxima etapa</p>
                    <p className="mt-1 text-base font-bold tabular-nums">{autoExecution.recoveryDebt > 0 ? `${autoExecution.recoveryStep}/${MARTINGALE_MAX_RECOVERY_STEPS}` : '0/2'}</p>
                  </div>
                </div>
                {botOpenOperations.length > 0 && (
                  <p className="mt-2 text-[11px] text-muted-foreground">
                    A configuração do Martingale fica bloqueada enquanto uma operação do bot estiver aberta.
                  </p>
                )}
                {autoExecution.recoveryDebt > 0 && !autoExecution.martingaleEnabled && (
                  <p className="mt-2 text-[11px] text-amber-700 dark:text-amber-300">
                    Existe recuperação pendente. Com o Martingale pausado, novas entradas usam apenas a stake-base; o saldo pendente é preservado.
                  </p>
                )}
              </div>

              <div className="flex items-center justify-between gap-2">
                <h4 className="text-sm font-semibold">Histórico de operações</h4>
                <Badge variant="outline">{autoExecution.operations.length} registradas</Badge>
              </div>
              {autoExecution.operations.length === 0 ? (
                <div className="rounded-xl border border-dashed border-border p-6 text-center">
                  <ListChecks className="mx-auto h-6 w-6 text-muted-foreground" />
                  <p className="mt-2 text-sm font-medium">Nenhuma operação do bot registrada nesta versão.</p>
                  <p className="mt-1 text-xs text-muted-foreground">As próximas compras confirmadas aparecerão aqui. O histórico antigo da conta não é classificado automaticamente como operação do bot.</p>
                </div>
              ) : (
                <div className="space-y-2">
                  {autoExecution.operations.map((operation) => {
                    const statusLabel = operation.status === 'OPEN'
                      ? 'Em aberto'
                      : operation.status === 'WON'
                        ? 'Ganho'
                        : operation.status === 'LOST'
                          ? 'Perda'
                          : 'Encerrada';
                    const profitColor = operation.profit === null
                      ? 'text-muted-foreground'
                      : operation.profit >= 0
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : 'text-rose-600 dark:text-rose-400';
                    return (
                      <div key={operation.contractId} className="rounded-xl border border-border/70 bg-background/60 p-3.5">
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="truncate text-sm font-semibold">{operation.symbol} · {tradeTypeLabel(operation.contractType)}</p>
                            <p className="mt-0.5 text-[11px] text-muted-foreground">Contrato {operation.contractId} · {localDateTime(operation.purchaseTime)}</p>
                          </div>
                          <Badge variant={operation.status === 'OPEN' ? 'outline' : operation.status === 'WON' ? 'default' : 'secondary'}>{statusLabel}</Badge>
                        </div>
                        <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
                          <div>
                            <p className="text-[10px] text-muted-foreground">Stake</p>
                            <p className="text-sm font-semibold tabular-nums">{money(operation.stake, operation.currency)}</p>
                          </div>
                          <div>
                            <p className="text-[10px] text-muted-foreground">Resultado</p>
                            <p className={`text-sm font-semibold tabular-nums ${profitColor}`}>{money(operation.profit, operation.currency)}</p>
                          </div>
                          <div>
                            <p className="text-[10px] text-muted-foreground">Martingale</p>
                            <p className="text-sm font-semibold">{operation.martingaleEnabledAtEntry ? `Etapa ${operation.martingaleStep}/${MARTINGALE_MAX_RECOVERY_STEPS}` : 'Desativado'}</p>
                          </div>
                          <div>
                            <p className="text-[10px] text-muted-foreground">Liquidação</p>
                            <p className="text-sm font-semibold">{operation.sellTime ? localDateTime(operation.sellTime) : '—'}</p>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
              <div className="flex items-start gap-2 rounded-xl border border-amber-500/25 bg-amber-500/5 p-3">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                <p className="text-[11px] leading-5 text-muted-foreground">
                  O Martingale apenas tenta compensar perdas com uma próxima proposta cujo lucro potencial cubra o valor pendente. A proposta é recalculada antes da compra; se o payout, o saldo ou os limites de exposição não forem suficientes, a ordem é bloqueada. Isso não garante recuperação nem lucro e pode encerrar a sequência com prejuízo.
                </p>
              </div>
            </div>
          )}

          {activeTab === 'day' && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h3 className="text-base font-bold">Diário de operações</h3>
                  <p className="mt-0.5 text-xs text-muted-foreground">{journal.dayKey} · fuso {journal.timeZone} · atualização {journal.lastUpdated ? localDateTime(Math.floor(journal.lastUpdated / 1000)) : 'pendente'}</p>
                </div>
                <Button type="button" size="sm" variant="outline" disabled={journal.status === 'LOADING'} onClick={() => void journal.refresh()}>
                  <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${journal.status === 'LOADING' ? 'animate-spin' : ''}`} /> Atualizar
                </Button>
              </div>
              {journal.error && <div className="rounded-xl border border-rose-500/25 bg-rose-500/5 p-3 text-xs text-rose-600">{journal.error}</div>}
              {journal.historyWarning && <div className="rounded-xl border border-amber-500/25 bg-amber-500/5 p-3 text-xs text-amber-700 dark:text-amber-300">{journal.historyWarning}</div>}
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <StatTile label="Entradas hoje" value={journal.entriesToday.toString()} detail="compras iniciadas hoje" icon={Activity} />
                <StatTile label="Liquidadas hoje" value={journal.settledToday.toString()} detail={`${journal.winsToday} positivas · ${journal.lossesToday} negativas`} icon={BarChart3} />
                <StatTile label="Em aberto" value={journal.openToday.toString()} detail="posições iniciadas hoje" icon={Clock} />
                <StatTile label="Resultado do dia" value={money(journal.pnlToday, currency)} detail="operações liquidadas hoje" icon={CircleDollarSign} />
              </div>
              <div className="rounded-2xl border border-border/70 bg-background/70 p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h4 className="text-sm font-semibold">Feedback neural por horário</h4>
                    <p className="mt-0.5 text-[11px] text-muted-foreground">Rede 36–12–8–1 · atualização após cada liquidação</p>
                  </div>
                  <Badge variant={journal.network.trainedTrades >= 50 ? 'default' : 'outline'}>{journal.network.trainedTrades >= 50 ? 'Em calibração' : 'Coletando dados'}</Badge>
                </div>
                <p className="mt-2 text-xs text-muted-foreground">{journal.network.trainedTrades} operações avaliadas · acurácia prequential {percent(journal.network.accuracy)} · Brier {journal.network.brier === null ? '—' : journal.network.brier.toFixed(3)}.</p>
                <p className="mt-1 text-[11px] text-muted-foreground">O feedback é separado por ativo, família e hora de entrada; a hora de liquidação é acompanhada separadamente. Os resultados ajustam a classificação do coordenador de forma limitada, sem garantir retorno.</p>
                <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="rounded-xl bg-muted/50 p-3">
                    <p className="text-[11px] font-semibold">Melhores grupos por hora de entrada</p>
                    {(journal.network.familyHourFeedback.slice().sort((a, b) => b.samples - a.samples).slice(0, 4)).map((item) => (
                      <div key={`entry:${item.symbol}:${item.family}:${item.hour}`} className="mt-2 flex items-center justify-between gap-2 text-[10px]">
                        <span className="truncate text-muted-foreground">{item.symbol} · {item.family} · {String(item.hour).padStart(2, '0')}h</span>
                        <span className="shrink-0 font-semibold tabular-nums">{item.samples} · {(item.averageRoi * 100).toFixed(1)}%</span>
                      </div>
                    ))}
                    {journal.network.familyHourFeedback.length === 0 && <p className="mt-2 text-[10px] text-muted-foreground">Aguardando resultados liquidados.</p>}
                  </div>
                  <div className="rounded-xl bg-muted/50 p-3">
                    <p className="text-[11px] font-semibold">Horário de liquidação</p>
                    {(journal.network.settlementHourFeedback.slice().sort((a, b) => b.samples - a.samples).slice(0, 4)).map((item) => (
                      <div key={`settle:${item.symbol}:${item.family}:${item.hour}`} className="mt-2 flex items-center justify-between gap-2 text-[10px]">
                        <span className="truncate text-muted-foreground">{item.symbol} · {item.family} · {String(item.hour).padStart(2, '0')}h</span>
                        <span className="shrink-0 font-semibold tabular-nums">{item.samples} · {(item.averageRoi * 100).toFixed(1)}%</span>
                      </div>
                    ))}
                    {journal.network.settlementHourFeedback.length === 0 && <p className="mt-2 text-[10px] text-muted-foreground">Aguardando liquidações.</p>}
                  </div>
                </div>
              </div>
              {(journal.historyTruncated || journal.statementTruncated || journal.unresolvedSettlements > 0) && (
                <div className="rounded-xl border border-amber-500/25 bg-amber-500/5 p-3 text-xs leading-5 text-muted-foreground">
                  Sincronização parcial: {journal.historyTruncated ? 'a Deriv retornou mais de 500 contratos na última consulta; o histórico local foi preservado e será atualizado em intervalos; ' : ''}{journal.statementTruncated ? 'o extrato diário excedeu 999 eventos em uma consulta; eventos já vistos permanecem no cache local; ' : ''}{journal.unresolvedSettlements > 0 ? `${journal.unresolvedSettlements} liquidações do extrato ainda não têm resultado consolidado; ` : ''}o diário continuará sincronizando sem repetir paginação em sequência.
                </div>
              )}
              <div className="space-y-2">
                <div className="flex items-center justify-between"><h4 className="text-sm font-semibold">Entradas e resultados</h4><span className="text-[11px] text-muted-foreground">{journal.records.length} contratos · {journal.eventsToday.length} eventos</span></div>
                {journal.records.length === 0 && journal.eventsToday.length === 0 ? (
                  <div className="rounded-xl border border-dashed p-4 text-sm text-muted-foreground">Nenhuma compra ou liquidação foi registrada hoje pela Deriv.</div>
                ) : (
                  <>
                    {journal.records.map((trade) => (
                      <div key={trade.contractId} className="rounded-xl border border-border/70 bg-background/60 p-3">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="truncate text-sm font-semibold">{tradeTypeLabel(trade.contractType)} · {trade.symbol}</p>
                            <p className="mt-0.5 text-[11px] text-muted-foreground">Entrada {localDateTime(trade.purchaseTime)}</p>
                            {trade.sellTime && <p className="text-[11px] text-muted-foreground">Liquidação {localDateTime(trade.sellTime)}</p>}
                          </div>
                          <div className="shrink-0 text-right">
                            <Badge variant={trade.status === 'OPEN' ? 'outline' : (trade.profit ?? 0) >= 0 ? 'default' : 'destructive'}>{trade.status === 'OPEN' ? 'Aberta' : 'Encerrada'}</Badge>
                            <p className={`mt-1 text-sm font-bold tabular-nums ${trade.profit === null ? 'text-muted-foreground' : trade.profit >= 0 ? 'text-emerald-500' : 'text-rose-500'}`}>{trade.profit === null ? '—' : money(trade.profit, currency)}</p>
                          </div>
                        </div>
                        <div className="mt-2 flex items-center justify-between border-t border-border/60 pt-2 text-[10px] text-muted-foreground">
                          <span>Contrato #{trade.contractId}</span>
                          <span>Stake {money(trade.buyPrice, currency)}</span>
                        </div>
                      </div>
                    ))}
                    <div className="rounded-2xl border border-border/70 bg-background/70 p-3">
                      <div className="mb-2 flex items-center justify-between gap-2">
                        <p className="text-sm font-semibold">Extrato de compras e liquidações</p>
                        <Badge variant="outline">{journal.eventsToday.length} eventos</Badge>
                      </div>
                      <div className="max-h-80 space-y-1 overflow-y-auto">
                        {visibleEvents.map((event) => (
                          <div key={event.id} className="flex items-center justify-between gap-2 border-b border-border/50 py-2 last:border-0">
                            <div className="min-w-0">
                              <p className="text-xs font-semibold">{event.actionType === 'buy' ? 'Compra' : 'Liquidação'} · {event.contractId ? `#${event.contractId}` : `transação ${event.transactionId}`}</p>
                              <p className="text-[10px] text-muted-foreground">{localDateTime(event.transactionTime)}{event.description ? ` · ${event.description}` : ''}</p>
                            </div>
                            <p className="shrink-0 text-xs font-semibold tabular-nums">{money(event.amount, currency)}</p>
                          </div>
                        ))}
                      </div>
                      {journal.eventsToday.length > eventPageSize && (
                        <div className="mt-3 flex items-center justify-between gap-2">
                          <Button type="button" size="sm" variant="outline" disabled={safeEventPage === 0} onClick={() => setEventPage((page) => Math.max(0, page - 1))}>Anterior</Button>
                          <span className="text-[10px] text-muted-foreground">Página {safeEventPage + 1} de {eventPageCount} · {journal.eventsToday.length} eventos</span>
                          <Button type="button" size="sm" variant="outline" disabled={safeEventPage >= eventPageCount - 1} onClick={() => setEventPage((page) => Math.min(eventPageCount - 1, page + 1))}>Próxima</Button>
                        </div>
                      )}
                      {journal.unresolvedSettlements > 0 && <p className="mt-2 text-[10px] text-amber-600">{journal.unresolvedSettlements} liquidações ainda aguardam o resultado detalhado da tabela de lucros.</p>}
                    </div>
                  </>
                )}
              </div>
            </div>
          )}

          {activeTab === 'capital' && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h3 className="text-base font-bold">Agente de capital e progressão</h3>
                  <p className="mt-0.5 text-xs text-muted-foreground">Pesquisa prequential de progressões tipo martingale em modo sombra, usando até 90 dias de contratos encerrados e o saldo observado.</p>
                </div>
                <Badge variant={capital.status === 'SHADOW_CANDIDATE' ? 'default' : 'outline'}>
                  {capital.status === 'SHADOW_CANDIDATE' ? 'Candidato em simulação' : capital.status === 'NO_EDGE' ? 'Sem vantagem' : 'Aprendendo'}
                </Badge>
              </div>

              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <StatTile label="Saldo observado" value={activeAccount ? money(balance, currency) : '—'} detail={!activeAccount ? 'sem conta conectada' : activeAccount.account_type === 'real' ? 'conta real conectada' : 'conta demo conectada'} icon={Wallet} />
                <StatTile label="Trades avaliados" value={capital.evaluatedTrades.toString()} detail="histórico encerrado disponível" icon={BarChart3} />
                <StatTile label="Stake-base simulada" value={money(capital.referenceStake, currency)} detail="referência derivada do capital" icon={CircleDollarSign} />
                <StatTile label="Teto de simulação" value={money(capital.simulatedStakeCeiling, currency)} detail="limite do laboratório, não de compra" icon={ShieldCheck} />
              </div>

              <div className="rounded-2xl border border-border/70 bg-background/60 p-4">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <p className="text-sm font-semibold">Resultado fora da amostra</p>
                    <p className="mt-0.5 text-[11px] text-muted-foreground">Treino cronológico: {capital.trainingTrades} · validação posterior: {capital.validationTrades}</p>
                  </div>
                  <Button size="sm" variant="outline" onClick={handleRefreshHistory} disabled={refreshing}>
                    <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} /> Atualizar
                  </Button>
                </div>
                <div className="mt-4 grid grid-cols-2 gap-2">
                  <div className="rounded-xl bg-muted/50 p-3">
                    <p className="text-[11px] text-muted-foreground">Stake-base</p>
                    <p className="mt-1 text-base font-bold tabular-nums">{money(capital.baselineValidationPnl, currency)}</p>
                  </div>
                  <div className="rounded-xl bg-muted/50 p-3">
                    <p className="text-[11px] text-muted-foreground">Progressão testada</p>
                    <p className="mt-1 text-base font-bold tabular-nums">{money(capital.candidateValidationPnl, currency)}</p>
                  </div>
                  <div className="rounded-xl bg-muted/50 p-3">
                    <p className="text-[11px] text-muted-foreground">Multiplicador aprendido</p>
                    <p className="mt-1 text-base font-bold tabular-nums">{capital.selectedMultiplier === null ? '—' : `${capital.selectedMultiplier.toFixed(2)}×`}</p>
                  </div>
                  <div className="rounded-xl bg-muted/50 p-3">
                    <p className="text-[11px] text-muted-foreground">Profundidade de recuperação</p>
                    <p className="mt-1 text-base font-bold tabular-nums">{capital.selectedRecoveryDepth === null ? '—' : `${capital.selectedRecoveryDepth} perdas`}</p>
                  </div>
                </div>
                <p className="mt-3 text-xs leading-5 text-muted-foreground">{capital.explanation}</p>
                <p className="mt-2 text-[11px] leading-5 text-muted-foreground">A simulação reutiliza o retorno percentual observado de cada contrato como aproximação. Ela não reproduz mudanças de payout, preço de proposta, limites da Deriv ou execução real; por isso não pode ser liberada como estratégia automática.</p>
              </div>

              <div className="flex items-start gap-2 rounded-2xl border border-amber-500/25 bg-amber-500/5 p-3.5">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                <p className="text-xs leading-5 text-muted-foreground">Martingale não cria vantagem matemática nem garante recuperação. Esta aba avalia progressões apenas em simulação e não controla a execução. A progressão opcional restrita à DEMO fica separada na aba Operações, com limites rígidos de etapas e exposição. Mesmo um resultado positivo no histórico pode falhar no futuro.</p>
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

