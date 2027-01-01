# Correção: disponibilidade por símbolo e estabilidade do scanner

## Causa encontrada no scanner

A implementação anterior enviava `ticks` com arrays de símbolos e depois dividia recursivamente os lotes quando a API rejeitava o formato. Isso criava requisições de validação desnecessárias e fazia erros de um símbolo parecerem falhas gerais.

Além disso:
- `contracts_for` era consultado indiscriminadamente para símbolos de bolsas fechadas;
- o callback da assinatura que deveria injetar o símbolo ausente era passado como função vazia;
- mudar o ativo do gráfico desmontava e reconstruía todas as assinaturas do scanner;
- `use-base-trading` transformava cada `MarketIsClosed` em um toast global.

## Correções

- Uma assinatura `{ ticks: symbol }` por símbolo, com concorrência limitada.
- Cada callback de assinatura carrega o símbolo esperado e encaminha o tick ao motor correto.
- Deduplicação por ID do tick quando disponível.
- `MarketIsClosed` é isolado ao símbolo afetado; a conexão compartilhada não é encerrada.
- `contracts_for` só é consultado para mercados que o scanner classifica como abertos.
- A classificação de sintéticos considera market, submarket, subgroup, tipo do símbolo, código e nome, incluindo Volatility 10/25/50/75/100 e seus códigos usuais.
- O scanner mantém suas assinaturas estáveis quando o usuário troca o símbolo do gráfico; o gerenciador WebSocket compartilha assinaturas idênticas.
- Erros `MarketIsClosed` deixam de gerar alertas globais repetitivos. Eles continuam sendo tratados no contexto do símbolo/operação.

## Validação local (Termux)

```bash
cd ~/bot-interno-deriv
rm -rf .next
npm run build
```

Depois do build:

```bash
npm run dev
```

## Critérios de validação funcional

1. Abrir a aba Mercados e conferir que os índices Volatility identificados como sintéticos entram no conjunto de mercados elegíveis mesmo se `exchange_is_open` vier inconsistente.
2. Confirmar que cada assinatura usa um único símbolo em `ticks`.
3. Confirmar que um símbolo tradicional fechado aparece como indisponível individualmente, sem desconectar o WebSocket.
4. Confirmar que os ticks de um símbolo sem `tick.symbol` continuam alimentando apenas o motor daquele símbolo.
5. Trocar o símbolo do gráfico e verificar que o conjunto de assinaturas do scanner não é reiniciado.
6. Manter compras automáticas desligadas durante a validação do scanner.

A API continua sendo a autoridade final para aceitar uma proposta e uma compra específica. A classificação 24/7 evita aplicar horários de bolsa convencionais a índices sintéticos, mas não força uma operação que a Deriv rejeite.