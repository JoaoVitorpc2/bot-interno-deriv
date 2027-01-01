# Correção multiativo e limite de histórico — Bot Interno Deriv AI

## O que esta atualização corrige

- O scanner deixa de limitar o universo a 8 símbolos e passa a carregar todos os símbolos não suspensos retornados por `active_symbols`, incluindo o símbolo atualmente selecionado no gráfico.
- Para cada símbolo, consulta `contracts_for` e até 240 ticks históricos com um espaçador global; depois abre uma única assinatura `ticks` para a lista de símbolos, suportada pela API Deriv.
- As métricas prequential exibidas no resumo e na aba Agentes são agregadas entre todos os mercados carregados. O cartão do ativo selecionado no gráfico fica explicitamente identificado como visão individual.
- O coordenador só escolhe um sinal depois que o carregamento do universo termina e a assinatura em lote fica ao vivo. Símbolos com bolsa fechada não viram candidatos.
- O histórico de `profit_table` deixa de paginar repetidamente até milhares de registros: busca uma página de até 500 contratos por ciclo de cache de 10 minutos e mantém um cache local por conta.
- `statement` e `profit_table` passam a compartilhar uma fila de consultas, com intervalo de 6 segundos e recuo de 60 segundos após erro de limite. A consulta de posições fechadas fica limitada a uma chamada por minuto.
- O extrato diário é consultado em uma página de até 999 eventos por atualização de 2 minutos e é combinado com o cache local do dia.

## O que esperar na primeira inicialização

A preparação é progressiva. Para cada ativo elegível, o app precisa consultar o catálogo de contratos e o histórico recente. Com aproximadamente 95 símbolos, a preparação pode levar cerca de 1–3 minutos, dependendo da latência da Deriv e do aparelho. O painel mostra `mercados carregados / mercados monitorados`. Até o carregamento terminar e a assinatura ao vivo ser estabelecida, o coordenador permanece em observação e não passa um sinal parcial ao executor.

A API da Deriv aceita uma lista de símbolos em `ticks` para uma assinatura de dados em lote. As chamadas `portfolio`, `profit_table` e `statement` compartilham uma quota; por isso são espaçadas e não são paginadas agressivamente.

## Limites e honestidade dos dados

- Símbolos suspensos são excluídos do monitoramento. Símbolos cuja bolsa esteja fechada podem ser monitorados, mas o coordenador não os escolhe para sinais executáveis.
- A disponibilidade de uma família de contrato não significa que exista uma entrada.
- O cache de `profit_table` acumula resultados novos ao longo do tempo, mas uma única consulta tem limite de 500 registros. O histórico local não deve ser interpretado como uma extração completa retroativa garantida de todos os 90 dias.
- A assinatura ao vivo pode falhar para algum símbolo individual mesmo quando o pedido em lote é aceito; nesse caso esse símbolo pode não receber ticks e sua contagem de previsões permanecerá menor.
- A conta REAL continua bloqueada no executor; a stake automática fixa existente permanece inalterada.

## Instalação pelo Termux

1. Salve o arquivo patch em `~/storage/downloads/`.
2. Pare o servidor com `CTRL + C`.
3. Execute:

```bash
cd ~
tar -xzf ~/storage/downloads/bot-interno-ai-multi-market-history-fix.tar.gz -C ~
cd ~/bot-interno-deriv
rm -rf .next
npm run build
```

4. Se o build terminar sem erros, execute `npm run dev`.

O pacote não altera `.env.local`, tokens ou dependências.
