# Bot Interno AI — Execução contínua DEMO

## O que muda
- Ao ativar, o executor tenta enviar uma entrada imediatamente se o coordenador já tiver um candidato válido.
- Não há teto de operações por dia.
- Não há pausa estratégica de 5 minutos.
- Não há limite de posições abertas imposto pelo painel.
- Não há teto fixo de US$ 1 por compra; a stake é calculada como 0,1% do saldo atual da conta DEMO.
- O agente neural e o diário continuam recebendo feedback, mas o executor não exige 100 trades neurais ou 12 operações positivas por ativo/hora antes da primeira tentativa.

## Condições que continuam obrigatórias
- Conta autenticada com `account_type === 'demo'`. Conta real é bloqueada.
- O coordenador precisa indicar um candidato atual e o contrato deve pertencer às famílias atualmente implementadas no executor (CALL/PUT e Digit).
- A proposta precisa ser válida, respeitar o mínimo do contrato e apresentar probabilidade estimada acima do break-even com uma margem de 1 ponto percentual.
- Uma tentativa por avaliação/tick; o mesmo snapshot não é comprado novamente.
- Uma resposta de compra ambígua aciona o bloqueio persistente até conferência do extrato, evitando compras duplicadas.
- Há intervalo técnico de 5 segundos entre propostas/compras. Isso não é um limite diário ou estratégico; mantém folga perante o bucket oficial da Deriv que agrega `proposal`, `buy`, `sell` e `proposal_open_contract`.

## Instalação no Termux
Pare o servidor com `CTRL+C`, baixe o patch em `~/storage/downloads`, e execute:

```bash
cd ~
tar -xzf ~/storage/downloads/bot-interno-ai-continuous-demo-patch.tar.gz -C ~
cd ~/bot-interno-deriv
rm -rf .next
npm run build
npm run dev
```

Os scripts `build` e `dev` já usam Webpack no Android/Termux.

## Observação
A execução é contínua enquanto o navegador permanecer aberto, autenticado e conectado. Se não houver candidato válido, o bot não compra aleatoriamente; continua observando. Esta atualização é exclusiva da conta DEMO.
