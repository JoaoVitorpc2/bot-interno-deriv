# Bot Interno Deriv AI — Fase 1

Esta atualização adiciona uma primeira camada de análise quantitativa multiagente à aplicação existente.

## O que foi adicionado

- `lib/ai/prequential-engine.ts`: motor de previsões e avaliação prequential (test-then-train).
- `hooks/use-prequential-ai.ts`: ligação do motor ao stream de ticks já mantido pelo app.
- `components/ai/prequential-agents-panel.tsx`: painel de acompanhamento dentro da tela principal.
- `hooks/use-digits-trading.ts`, `components/live-digits.tsx` e `components/digits-view.tsx`: passagem do histórico de preços para o painel.

## Agentes da primeira etapa

1. Momentum — estima a direção usando retornos recentes.
2. Reversão à média — estima retorno em relação à média recente.
3. Rompimento — observa máximas, mínimas e deslocamento recente.
4. Frequência dos dígitos — estima a distribuição de dígitos com suavização.
5. Transição de dígitos — estima a distribuição condicional ao último dígito.

Os erros dos agentes são avaliados em cada novo tick. O motor registra Brier score e acurácia e usa uma ponderação exponencial simples para combinar especialistas. O histórico recebido na inicialização apenas prepara os modelos; ele não é contado como avaliação prequential.

## Limites desta etapa

- A primeira cobertura de sinais é para os seis contratos Digit já usados pelo aplicativo.
- O viés direcional é exibido como informação; não representa uma ordem Rise/Fall nem uma recomendação de compra.
- Higher/Lower, Touch/No Touch, Multipliers, Accumulators, Expiry Range, Tick High/Low e outras famílias ainda precisam de adaptadores próprios, parâmetros válidos e avaliação específica.
- Não existe execução autônoma nesta etapa. O painel não compra, não altera stake e não envia ordens.
- As métricas começam a contar após a inicialização do painel e são reiniciadas ao recarregar ou trocar o ativo.
- As probabilidades são estimativas experimentais e não demonstram vantagem econômica. Antes de qualquer execução, será necessário comparar a probabilidade calibrada com o preço/payout da proposta e aplicar limites de risco.
- Os modelos são quantitativos e executados localmente; não há integração com um LLM nem dependência de uma API externa de IA.

## Instalação no Termux

Com a aplicação parada (`CTRL+C`), extraia o patch na pasta HOME para atualizar apenas os arquivos incluídos:

```bash
cd ~
tar -xzf ~/storage/downloads/bot-interno-ai-phase1-patch.tar.gz -C ~
cd ~/bot-interno-deriv
npm run dev -- --webpack
```

Abra `http://localhost:3000` e role a página para baixo até a seção **Central de Inteligência**.
