# Correção — universo multiativo e recuperação de ticks

## O que muda

- O parâmetro legado `?symbol=` é migrado para `?chartSymbol=`. Ele controla apenas o instrumento desenhado no gráfico.
- O valor antigo `?symbol=1HZ100V` é tratado como seleção automática legada, não como preferência permanente. O gráfico escolhe outro símbolo aberto quando houver alternativa.
- O fallback de símbolo do gráfico não privilegia mais `1HZ100V`.
- O scanner mantém um motor prequential separado para cada símbolo não suspenso retornado por `active_symbols`.
- Trocar o símbolo do gráfico não reinicia o carregamento de histórico/contratos de todos os mercados.
- O scanner escuta `onStreamFamilyForgotten`. Se o hook do gráfico precisar usar `forget_all: ticks` para recuperar uma assinatura duplicada, o scanner refaz as assinaturas dos demais símbolos automaticamente.
- Colisões `AlreadySubscribed` são isoladas por símbolo em vez de derrubar um lote inteiro.
- `liveCount` só aumenta quando um tick real chega; a resposta de criação da assinatura não é confundida com fluxo de mercado ativo.
- O coordenador e o executor continuam consumindo a decisão baseada em `scanner.markets`, que contém o universo multiativo. O símbolo do gráfico não filtra a escolha.
- O painel explica a distinção entre o símbolo do gráfico e o universo analisado, e mostra quantos mercados abertos já entregaram ticks ao vivo.

## Instalação no Termux

Pare o servidor com `CTRL + C`, baixe este arquivo para `Downloads` e execute:

```bash
cd ~
tar -xzf ~/storage/downloads/bot-interno-ai-universe-and-stream-recovery-fix.tar.gz -C ~
cd ~/bot-interno-deriv
rm -rf .next
npm run build
```

Se o build passar:

```bash
npm run dev
```

O pacote não altera `.env.local`, credenciais, dependências nem os dados salvos dos agentes.

## Observações

- `?chartSymbol=...` é somente o símbolo visual do gráfico; não é filtro do scanner.
- O coordenador escolhe um único melhor candidato por vez, comparando todos os mercados elegíveis com dados ao vivo. Isso não significa enviar ordens simultâneas para todos os símbolos.
- Símbolos suspensos são excluídos do monitoramento operacional. Mercados fechados podem manter histórico, mas não entram no ranking de oportunidade ao vivo.
- A compilação completa precisa ser validada no Termux do usuário, onde estão instaladas as dependências de execução.
