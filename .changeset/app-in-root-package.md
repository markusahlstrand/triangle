---
"triangle": patch
---

The SPA in `app/` is part of the root package instead of a separate npm project. Its dependencies moved into the root `package.json` (Vite 8, `@vitejs/plugin-react` 6, Web Awesome pinned to 3.15.0 to match `@substrat-run/elements`), `app/package.json` and `app/package-lock.json` are gone, and it builds with `vite build app`. A fresh `pnpm install` now installs everything `pnpm dev` needs, and `pnpm typecheck` also checks the app.
