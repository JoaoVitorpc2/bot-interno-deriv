# Bot Interno Deriv AI — Reattempt do candidato atual

Esta atualização corrige a trava de candidato no executor DEMO.

## Correção

- Ao rearmar manualmente o executor, uma tentativa anterior que falhou antes de comprar deixa de bloquear permanentemente o mesmo candidato.
- O candidato prequential que já está selecionado é tentado imediatamente, sem esperar uma nova atualização do scanner.
- Um candidato cuja compra foi confirmada permanece bloqueado contra reentrada duplicada até surgir uma nova avaliação/sinal.
- O formato de estado local anterior continua aceito; compras antigas são reconhecidas a partir do último contrato confirmado para evitar duplicidade.
- A resposta ambígua de uma compra continua mantendo a trava pendente; nunca é feito retry automático da compra.

## Limites mantidos

- Somente conta DEMO.
- Continua exigindo candidato do coordenador, contrato suportado, proposta atual, duração aceita pela Deriv e payout compatível.
- A pausa permanece disponível.
- O intervalo técnico entre solicitações continua respeitando a API.

A atualização não força compra quando a Deriv não oferece o contrato, quando a proposta é recusada ou quando a relação probabilidade/payout não passa pela validação. Nesses casos, a mensagem de estado exibe o motivo.

## Instalação

Pare o servidor com `CTRL+C`, extraia o pacote na pasta HOME e rode:

```bash
cd ~
tar -xzf ~/storage/downloads/bot-interno-ai-immediate-entry-fix.tar.gz -C ~
cd ~/bot-interno-deriv
rm -rf .next
npm run build
npm run dev
```
