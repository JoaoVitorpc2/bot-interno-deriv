# Bot Interno AI — Proteção do Executor DEMO

Esta atualização endurece o executor já existente. Ela não liga compras automaticamente ao carregar a página: a ativação continua sendo uma ação explícita no botão **Ativar DEMO**.

## Proteções adicionadas

- Grava por conta e dia local o último candidato e horário da tentativa.
- Restaura a trava ao reabrir a página, evitando repetir o mesmo sinal depois de um reload.
- Grava um estado de compra pendente antes de enviar `buy`.
- Se a resposta da compra ficar ambígua (por exemplo, queda de conexão), bloqueia novas compras até o próximo dia local para evitar duplicidade; confira o extrato da Deriv.
- Só limpa o estado pendente quando a API confirma a compra ou retorna um erro explícito de `buy`.
- Desarma quando a conta ativa muda e continua recusando qualquer conta que não seja DEMO.
- Recusa execução se o navegador não conseguir gravar a trava de segurança no armazenamento local.
- O script `build` passa a usar Webpack por padrão, necessário no Termux/Android.

## Limites mantidos

- Conta DEMO em USD; conta REAL bloqueada.
- `CALL`, `PUT` e contratos Digit. Outros contratos permanecem fora do executor.
- Máximo de 3 entradas por dia, uma posição aberta, intervalo de 5 minutos, stake máxima de USD 1 e trava de perda diária configurada no executor.
- O agente de progressão/Martingale continua apenas em simulação; não muda a stake real.

## Operação no Android

O executor roda no navegador (lado do cliente). Mantenha a página da Central de Inteligência aberta, em primeiro plano e conectada. Fechar a aba, encerrar o navegador ou suspender a sessão interrompe a automação. Isto não é uma execução 24/7 em servidor.

## Validação

Execute `npm run build` no Termux. Depois inicie com `npm run dev`. Confirme que a conta selecionada é DEMO, que o diário está `LIVE` e que o scanner está ao vivo. Só então, caso decida testar, use **Ativar DEMO**. O botão não habilita conta real.

A automação é experimental e pode perder saldo virtual. Nenhum resultado do modelo garante lucro.
