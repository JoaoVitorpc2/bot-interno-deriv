# Correção da assinatura de ticks do scanner multiativo

## Problema

O scanner conseguia carregar os históricos e calcular previsões, mas a assinatura em lote de 95 símbolos falhava com `Input validation failed: ticks`. Como essa assinatura é a etapa que coloca os mercados em tempo real, o coordenador permanecia em observação com o erro bruto.

## Correção

- O scanner tenta assinar mercados em lotes pequenos de até 8 símbolos.
- Quando a API rejeita o campo `ticks` em um lote, o lote é dividido recursivamente até localizar o símbolo ou formato que causou a rejeição.
- Lotes válidos permanecem agrupados; apenas os rejeitados são reduzidos a assinaturas individuais.
- Erros de conexão ou outros erros não relacionados à validação não são mascarados. Assinaturas parciais são liberadas antes de propagar uma falha inesperada.
- O scanner compartilha a assinatura do ativo selecionado no gráfico via `DerivWS.onMessage`, sem solicitar uma assinatura duplicada para esse mesmo símbolo.
- Os demais mercados são agrupados em lotes de até 8; se o array falhar na validação, o grupo é dividido recursivamente até assinaturas individuais.
- O scanner informa quantos mercados realmente possuem ticks ao vivo e quais foram rejeitados.
- O coordenador só considera mercados com assinatura em tempo real; mercados com histórico, mas sem stream, não podem virar candidatos automáticos.
- As assinaturas aceitas são encerradas na desmontagem do scanner.

A documentação oficial descreve `ticks` como um símbolo ou uma lista de símbolos, e cada símbolo deve obedecer ao padrão `^\w{2,30}$`. O fallback por lotes protege contra diferenças de validação do endpoint e isola entradas inválidas sem derrubar todo o universo.

## Instalação

Pare o servidor com `CTRL + C` e aplique o pacote do patch. Depois, rode `npm run build` e, se passar, `npm run dev`.
