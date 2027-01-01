# Bot Interno Deriv AI — Fase 2

Esta atualização adiciona scanner multiativo, coordenação de estratégias e uma área de pesquisa de progressão de capital em modo sombra.

## O que muda

- Scanner consulta `active_symbols`, `contracts_for` e `ticks_history` para um conjunto diversificado de até oito mercados.
- O scanner compartilha uma assinatura de ticks para os símbolos acompanhados, em vez de abrir uma assinatura separada para cada mercado.
- Um coordenador compara os mercados e as famílias de contrato disponíveis, usando métricas prequential anteriores para selecionar um candidato **somente para observação**.
- Famílias Digit, Rise/Fall e Higher/Lower têm sinais estatísticos nesta fase. Touch/No Touch, Multipliers, Accumulators, Range e outras famílias são detectadas e exibidas como descoberta/calibração, sem sinal operacional.
- O estado dos agentes prequential é salvo no `localStorage` por símbolo e restaurado no mesmo navegador. Ao reabrir o app, o histórico recente de ticks semeia o modelo e o score anterior é preservado; previsões pendentes durante o tempo offline são descartadas para evitar pontuar um tick que não foi observado.
- Agente de capital faz replay contrafactual de progressões sobre resultados encerrados, com separação temporal treino/validação. Não altera stake, não compra contratos e exige pelo menos 33 operações encerradas para formar uma validação temporal mínima antes de comparar políticas.

## Limites importantes

- Não há compras automáticas nesta fase.
- Um candidato estatístico não representa vantagem econômica. Antes de qualquer execução seriam necessários proposal/payout válidos por contrato, calibração por barreira e duração, regras de exposição, limites de perda, validação fora da amostra e testes longos em demo.
- O agente de capital reutiliza o ROI percentual histórico como aproximação. Payouts e propostas futuras variam; a simulação não modela esses detalhes e não prova que uma progressão lucrará.
- Martingale não cria vantagem matemática nem garante recuperar perdas. Os limites de exposição e a opção de não operar são salvaguardas fixas e não podem ser aprendidas para fora.
- O aprendizado local fica no navegador/dispositivo em que o app é usado. Ele não é sincronizado entre aparelhos, não é enviado à Deriv e é removido ao limpar os dados do navegador.

## Instalação no Termux

1. Pare o servidor com `CTRL + C`.
2. Extraia o pacote na pasta HOME:

   ```bash
   cd ~
   tar -xzf ~/storage/downloads/bot-interno-ai-phase2-patch.tar.gz -C ~
   cd ~/bot-interno-deriv
   npm run dev
   ```

3. Abra `http://localhost:3000` e entre em **Central de Inteligência**.

Não é necessário executar `npm install`: esta atualização não adiciona dependências.
