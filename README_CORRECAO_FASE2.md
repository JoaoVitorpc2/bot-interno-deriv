# Correção Fase 2 — compatibilidade de ícones

Esta atualização corrige os ícones do painel de inteligência para a versão `lucide-react` usada pelo projeto (`0.400.0`). Os imports `ChartNoAxesCombined`, `Layers3` e `LoaderCircle` foram substituídos por nomes compatíveis (`BarChart3`, `Layers` e `Loader2`). O componente `StatTile` também recebeu um fallback para `Activity` caso algum ícone falhe no runtime.

## Instalação no Termux

1. Pare o servidor com `CTRL + C`.
2. Extraia o pacote na pasta HOME:

   ```bash
   cd ~
   tar -xzf ~/storage/downloads/bot-interno-ai-phase2-hotfix.tar.gz -C ~
   cd ~/bot-interno-deriv
   rm -rf .next
   npm run dev
   ```

3. Abra `http://localhost:3000`.

Não execute `npm install`: esta correção não adiciona nem altera dependências. Apagar `.next` remove apenas o cache de desenvolvimento do Next.js e força a reconstrução dos módulos após a correção.
