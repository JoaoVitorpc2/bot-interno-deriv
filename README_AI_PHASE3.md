# Bot Interno Deriv AI — Fase 3

Esta atualização adiciona o diário diário de operações, feedback prequential por resultado liquidado, ligação dos resultados ao coordenador de mercado e pesquisa de progressão de capital em modo de simulação.

## Conteúdo e sincronização

- `profit_table` retorna no máximo 500 registros por página. O app consulta uma página recente da janela móvel de até 90 dias no máximo uma vez a cada 10 minutos e combina novos resultados com um cache local por conta. O cache acumula dados ao longo do tempo; não representa uma garantia de extração retroativa completa de todos os 90 dias.
- `statement` retorna até 999 eventos por sincronização do dia local, em intervalo de 2 minutos, e combina o resultado com cache diário.
- `profit_table`, `statement` e `portfolio` compartilham a quota de histórico da Deriv. As consultas do app são serializadas e espaçadas para reduzir erros de limite.
- Exibe compras e liquidações com data/hora no fuso horário do dispositivo, além de contagens, posições em aberto e P&L conhecido do dia.
- O modelo de resultados tem duas camadas ocultas (36 → 12 → 8 → 1). Cada contrato é pontuado antes de seu resultado atualizar os pesos (test-then-train), em ordem de liquidação.
- O feedback é segmentado por ativo, família de contrato e hora local de entrada; a hora de liquidação é mantida em uma estatística separada.
- O coordenador usa o feedback como ajuste limitado de classificação entre mercados. O histórico agrupado não autoriza uma compra.
- O agente de capital reavalia progressões em modo de simulação usando o histórico encerrado. Ele não aumenta a stake nem envia ordens de forma independente.

## Scanner multiativo

O scanner carrega todos os símbolos não suspensos retornados por `active_symbols`, incluindo o ativo selecionado no gráfico. Para cada ativo, consulta contratos e até 240 ticks recentes em ritmo controlado; depois abre uma assinatura `ticks` com a lista completa de símbolos. As métricas prequential do resumo e da aba Agentes são agregadas entre mercados. O quadro do ativo selecionado no gráfico é explicitamente individual.

Na primeira inicialização, a preparação de cerca de 95 símbolos pode levar aproximadamente 1–2 minutos, dependendo da latência. O coordenador não escolhe candidato até terminar a preparação e estabelecer a assinatura ao vivo. Símbolos cuja bolsa está fechada não são elegíveis para compra.

## Limites de cobertura e execução

A execução automática permanece exclusivamente em conta DEMO e usa stake fixa de 0,35 na moeda da conta. A comparação com ponto de equilíbrio do payout foi removida conforme solicitado, mas a proposta ainda precisa ser válida e a duração, stake e contrato precisam ser aceitos pela Deriv. O executor continua protegendo contra duplicidade e resposta ambígua de compra. Não há promessa de lucro; estimativas prequential são estatísticas experimentais, não garantia de desempenho futuro.

Higher/Lower, Touch/No Touch, Multipliers, Accumulators e Range continuam em descoberta/observação até terem adaptadores próprios de payoff e risco. A conta REAL permanece bloqueada.

## Instalação no Termux

1. Faça download do arquivo `bot-interno-ai-phase3-patch.tar.gz` para `~/storage/downloads/`.
2. Pare o servidor atual com `CTRL + C`.
3. Execute:

```bash
cd ~
tar -xzf ~/storage/downloads/bot-interno-ai-phase3-patch.tar.gz -C ~
cd ~/bot-interno-deriv
rm -rf .next
npm run dev
```

Não é necessário executar `npm install`; esta atualização não adiciona dependências. O arquivo `.env.local` não faz parte do pacote e não é alterado.

## Validação

Os módulos de IA passaram por verificação TypeScript estrita; os hooks passaram por verificação de tipos com declarações de API/React isoladas; os arquivos TS/TSX alterados passaram pela verificação de transpilação. Também foi executada uma simulação local de 120 resultados para verificar atualização prequential, deduplicação, restauração de estado e avaliação da progressão.

O build completo do Next.js e a integração autenticada com a Deriv precisam ser confirmados no Termux do usuário, pois dependem das dependências instaladas e da sessão/token locais. Portanto, a execução automática permanece desligada por padrão e não deve ser armada até a aplicação e o diário serem conferidos em conta DEMO.


## Filtro de ponto de equilíbrio (atualização)

No executor DEMO, a comparação entre probabilidade estimada e ponto de equilíbrio do payout foi removida a pedido do usuário. O payout ainda precisa ser um valor positivo retornado pela Deriv, mas não é usado para bloquear a entrada. Isso pode permitir operações com expectativa matemática negativa. Permanecem ativos: conta exclusivamente DEMO, stake fixa de 0,35, validação de contrato e duração, proposta atual, trava de compra pendente/duplicada e intervalo técnico entre solicitações.
