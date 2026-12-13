# Change Rehearsal — web UI

React 19 + Vite frontend for [Change Rehearsal](../README.md). It renders the rehearsal flow (submit → progress → behavioral diff → journey replay → evidence capsule → developer actions), typed against `../src/shared/contracts.ts`.

```bash
npm install
npm run dev        # dev server
npx vitest run     # UI tests
npm run build      # production build (deployed to Vercel)
```

Set `VITE_REHEARSAL_API_URL=http://localhost:3001` to use the real engine (`npm run server` at the repo root). Without it, `src/services/api.ts` serves a built-in simulated ShopFlow demo, which is what the public site uses.

Design: riso-print neo-brutalism — grey paper, black ink, riso blue for **baseline** and fluoro pink for **candidate**. All styles live in `src/index.css`; fonts are self-hosted via Fontsource (Bricolage Grotesque, Archivo, JetBrains Mono).
