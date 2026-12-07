# Change Rehearsal — web UI

React 19 + Vite frontend for [Change Rehearsal](../README.md). It renders the rehearsal flow (submit → progress → behavioral diff → journey replay → evidence capsule → developer actions), typed against `../src/shared/contracts.ts`.

```bash
npm install
npm run dev        # dev server
npx vitest run     # UI tests
npm run build      # production build (deployed to Vercel)
```

The engine is mocked in `src/services/api.ts` (ShopFlow demo scenario).

Design: riso-print neo-brutalism — grey paper, black ink, riso blue for **baseline** and fluoro pink for **candidate**. All styles live in `src/index.css`; fonts are self-hosted via Fontsource (Bricolage Grotesque, Archivo, JetBrains Mono).
