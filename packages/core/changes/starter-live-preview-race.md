---
kind: fix
audience: npm
---
The live preview check of a scaffolded storefront client
(`browser/dev-loop.proof.ts`) no longer reloads the page while Vite reloads it.
When both reloads met, the browser refused one of them and the check failed. It now
waits for the reload that Vite makes.
