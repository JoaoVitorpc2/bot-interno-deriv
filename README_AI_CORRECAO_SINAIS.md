# Correção de sinais e seleção do coordenador

## O que mudou

- O rótulo anterior `Sinais disponíveis` foi corrigido: ele representava apenas a disponibilidade de uma família de contrato em `contracts_for`, não um sinal acionável.
- O painel agora separa disponibilidade de contrato de sinais Digit efetivamente qualificados e da decisão atual do coordenador.
- `PrequentialEngine.prime()` faz replay walk-forward dos ticks históricos: cada previsão usa apenas observações anteriores e é pontuada no tick seguinte. Os primeiros 30 ticks são aquecimento.
- Os hooks do scanner e do ativo principal preservam um estado salvo válido. Estados antigos com ticks carregados, mas zero avaliações, são reprocessados pelo replay histórico.
- O coordenador só gera candidatos automáticos para contratos com adaptadores de compra existentes: `CALL`, `PUT` e os contratos Digit suportados.
- `HIGHER/LOWER` permanece em descoberta/calibração até ter barreira e proposta específicas, evitando enviar um contrato sem os parâmetros exigidos.
- Quando não existe candidato, a interface mostra o motivo estatístico/operacional em vez de uma mensagem genérica.

## Validação executada

- Transpilação sintática dos seis arquivos alterados: sem erros.
- Teste simulado com 240 preços: 208 avaliações direcionais e 210 avaliações de dígitos após o replay.
- Restauração do estado serializado preserva as avaliações.
- Mercado sintético com evidência direcional positiva gera candidato `CALL`.
- Mercado com somente `HIGHER/LOWER` não gera candidato automático.

O build completo de Next.js não foi executado neste ambiente porque as dependências locais não estavam instaladas e a instalação via `npm ci` excedeu o tempo disponível. O build deve ser confirmado no Termux com `npm run build`.

## Instalação

Na pasta Downloads do Termux:

```bash
cd ~
tar -xzf ~/storage/downloads/bot-interno-ai-signal-logic-fix.tar.gz -C ~
cd ~/bot-interno-deriv
rm -rf .next
npm run build
```

Se o build terminar corretamente:

```bash
npm run dev
```
