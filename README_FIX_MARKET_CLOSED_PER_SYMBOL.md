# Correção: disponibilidade por símbolo e estabilidade do scanner

## Causa encontrada no scanner

A implementação inicial criava uma assinatura persistente de ticks por símbolo. A concorrência de abertura era limitada, mas o total continuava crescendo até tentar assinar dezenas de mercados ao mesmo tempo, chegando a `subscription limit exceeded`. A documentação atual da New API permite que `ticks` seja um símbolo ou uma lista de símbolos: https://developers.deriv.com/schemas/ticks_request.schema.json.

Além disso:
- `contracts_for` era consultado indiscriminadamente para símbolos de bolsas fechadas;
- o callback da assinatura que deveria injetar o símbolo ausente era passado como função vazia;
- mudar o ativo do gráfico desmontava e reconstruía todas as assinaturas do scanner;
- `use-base-trading` transformava cada `MarketIsClosed` em um toast global.

## Correções

- Usa uma assinatura agrupada `{ ticks: [symbols...] }` para o universo elegível, reduzindo dezenas de inscrições persistentes a um fluxo agrupado. A solicitação de ticks da New API documenta `ticks` como string ou array de strings.
- Se a Deriv rejeitar um grupo por `MarketIsClosed` ou `AlreadySubscribed`, divide somente esse grupo para isolar os símbolos afetados.
- Se a API informar limite de assinaturas, interrompe novas tentativas; não divide nem amplia a quantidade de inscrições nesse caso.
- Cada tick do grupo é roteado por `tick.symbol`; grupos unitários também usam o símbolo conhecido como fallback quando necessário.
- Deduplicação por ID do tick quando disponível.
- `MarketIsClosed` é isolado ao símbolo afetado; a conexão compartilhada não é encerrada.
- `contracts_for` só é consultado para mercados que o scanner classifica como abertos.
- A classificação de sintéticos considera market, submarket, subgroup, tipo do símbolo, código e nome, incluindo Volatility 10/25/50/75/100 e seus códigos usuais.
- O scanner exclui o símbolo atualmente selecionado no gráfico, pois `useTicks` já mantém esse fluxo na mesma conexão. Ao trocar o ativo do gráfico, o scanner refaz apenas seu grupo e inclui o antigo ativo novamente, evitando inscrição duplicada.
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
2. Confirmar que a assinatura agrupada com a lista de símbolos é aceita pela conta e passa a entregar ticks com `tick.symbol`.
3. Confirmar que um símbolo tradicional fechado aparece como indisponível individualmente, sem desconectar o WebSocket.
4. Confirmar que respostas de grupos chegam com `tick.symbol` para permitir o roteamento; no fallback de assinatura unitária, o símbolo conhecido completa a identificação quando esse campo estiver ausente.
5. Trocar o símbolo do gráfico e verificar que o scanner reagrupa os mercados sem criar inscrições duplicadas.
6. Manter compras automáticas desligadas durante a validação do scanner.

A API continua sendo a autoridade final para aceitar uma proposta e uma compra específica. A classificação 24/7 evita aplicar horários de bolsa convencionais a índices sintéticos, mas não força uma operação que a Deriv rejeite.