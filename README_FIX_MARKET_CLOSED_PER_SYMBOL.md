# Correção: disponibilidade por símbolo e estabilidade do scanner

## Causa encontrada no scanner

A implementação inicial criava uma assinatura persistente por símbolo. A concorrência de abertura era limitada, mas o total continuava crescendo até atingir `subscription limit exceeded`. Embora o schema publicado liste `ticks` como string ou array, o WebSocket usado pelo aplicativo rejeitou o array em execução com `Input validation failed: ticks`; por isso a correção não depende desse formato.

Além disso:
- `contracts_for` era consultado indiscriminadamente para símbolos de bolsas fechadas;
- o callback da assinatura que deveria injetar o símbolo ausente era passado como função vazia;
- mudar o ativo do gráfico desmontava e reconstruía todas as assinaturas do scanner;
- `use-base-trading` transformava cada `MarketIsClosed` em um toast global.

## Correções

- Mantém no máximo uma janela de 24 assinaturas individuais do scanner por vez, com concorrência de abertura limitada.
- Alterna a janela a cada 20 segundos, cancelando os fluxos anteriores antes de inscrever os próximos símbolos.
- Exclui o símbolo selecionado no gráfico, porque `useTicks` já mantém esse fluxo na mesma conexão.
- Ao detectar limite de assinaturas, interrompe novas tentativas e reduz a janela para os próximos ciclos.
- Cada callback individual encaminha o tick ao motor do símbolo correto, inclusive quando `tick.symbol` é omitido.
- Deduplicação por ID do tick quando disponível.
- `MarketIsClosed` é isolado ao símbolo afetado; a conexão compartilhada não é encerrada.
- `contracts_for` só é consultado para mercados que o scanner classifica como abertos.
- A classificação de sintéticos considera market, submarket, subgroup, tipo do símbolo, código e nome, incluindo Volatility 10/25/50/75/100 e seus códigos usuais.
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
2. Confirmar que o scanner mantém apenas uma janela limitada de assinaturas individuais e alterna para outros símbolos após 20 segundos.
3. Confirmar que um símbolo tradicional fechado aparece como indisponível individualmente, sem desconectar o WebSocket.
4. Confirmar que os callbacks individuais encaminham os ticks ao motor do símbolo correto, mesmo quando `tick.symbol` estiver ausente.
5. Trocar o símbolo do gráfico e verificar que o scanner exclui o ativo do gráfico da própria janela sem criar inscrições duplicadas.
6. Manter compras automáticas desligadas durante a validação do scanner.

A API continua sendo a autoridade final para aceitar uma proposta e uma compra específica. A classificação 24/7 evita aplicar horários de bolsa convencionais a índices sintéticos, mas não força uma operação que a Deriv rejeite.