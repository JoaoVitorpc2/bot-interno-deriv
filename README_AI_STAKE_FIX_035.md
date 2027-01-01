# Bot Interno Deriv AI — Stake automática fixa de 0,35

## Correção

- O executor automático deixa de calcular a stake como 0,1% do saldo.
- Cada proposta automática envia `amount: 0.35` (duas casas decimais).
- A mesma stake é usada na avaliação neural e no pedido de proposta.
- Se o saldo da conta DEMO for inferior a 0,35 na moeda da conta, a entrada é bloqueada; o executor não aumenta nem reduz a stake.
- Se o contrato exigir uma stake mínima superior a 0,35, a proposta é recusada e nenhuma compra é enviada.
- A interface informa que a stake automática é fixa em 0,35.

## Instalação

Pare o servidor com `CTRL+C`, extraia o pacote na pasta HOME e execute:

```bash
cd ~
tar -xzf ~/storage/downloads/bot-interno-ai-stake-fixed-035.tar.gz -C ~
cd ~/bot-interno-deriv
rm -rf .next
npm run build
npm run dev
```

Não precisa executar `npm install`. O projeto está configurado para usar Webpack no Termux.

## Nota

A correção fixa somente a stake do executor automático DEMO. Ela não ativa compras sozinha, não altera a stake dos controles manuais de Digit e não remove as validações de disponibilidade, payout, duração ou proteção contra compras duplicadas.
