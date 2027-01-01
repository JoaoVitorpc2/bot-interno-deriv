# Correção de duração automática por contrato

## Problema corrigido
O executor DEMO enviava `duration: 1` e `duration_unit: 't'` para todos os ativos e contratos. A Deriv não aceita a mesma duração para todas as combinações de ativo e tipo de contrato.

## Comportamento novo
- Antes de cada proposta, consulta `contracts_for` para o ativo escolhido.
- Localiza o tipo de contrato exato (`contract_type`).
- Lê `min_contract_duration` e `max_contract_duration` retornados pela Deriv.
- Seleciona automaticamente a duração mínima publicada, preservando a unidade (`t`, `s`, `m`, `h` ou `d`).
- Valida os limites antes de solicitar a proposta.
- Se a proposta for recusada especificamente por duração, atualiza `contracts_for` uma vez e tenta novamente apenas a proposta, nunca uma compra.
- Registra a duração usada no `passthrough` e informa no status do executor.
- Se a API continuar recusando a duração mesmo após a atualização dos limites, não compra e mostra uma mensagem diagnóstica. Não inventa uma duração alternativa.

## Instalação no Termux
Pare o servidor com `CTRL+C`, baixe o pacote em `~/storage/downloads` e execute:

```bash
cd ~
tar -xzf ~/storage/downloads/bot-interno-ai-duration-auto-fix.tar.gz -C ~
cd ~/bot-interno-deriv
rm -rf .next
npm run build
```

Se o build concluir:

```bash
npm run dev
```

Os scripts do projeto já usam Webpack no Termux. Não é necessário rodar `npm install`.

## Observações
- A adaptação não altera os limites publicados pela Deriv.
- A duração mínima é usada como duração automática padrão; propostas continuam sujeitas às regras de ativo, contrato, conta e jurisdição.
- O segundo pedido, quando necessário, é somente `proposal`. Não há repetição automática de `buy`.
- A compra automática continua restrita à conta DEMO no código atual.
