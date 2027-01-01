# Bot Interno AI — Remoção do filtro break-even (DEMO)

Esta atualização remove somente a comparação entre probabilidade estimada do sinal e o ponto de equilíbrio calculado a partir do payout da proposta.

O executor deixa de bloquear um candidato por mensagens como `Sinal sem margem mínima após o payout`. O payout continua precisando ser numérico, finito e positivo para que a proposta seja estruturalmente válida, mas não é comparado à probabilidade do modelo.

Permanecem ativos: conta exclusivamente DEMO; stake fixa de 0,35; validação de ativo e contrato suportado; duração oferecida pela Deriv; proposta atual; conferência de stake mínima e ask price; trava contra compra duplicada/resposta ambígua; e intervalo técnico entre solicitações.

**Atenção:** remover o break-even não melhora a estratégia. Pode permitir compras com expectativa matemática negativa e perdas mesmo em conta DEMO.

Instalação: extraia o pacote no diretório HOME, entre em `~/bot-interno-deriv`, limpe `.next` e execute `npm run build` seguido de `npm run dev`.
