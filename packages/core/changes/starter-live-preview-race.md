---
kind: fix
audience: npm
---
The live preview check of a scaffolded storefront client
(`browser/dev-loop.proof.ts`) no longer fails at random. It edited a source file
and reloaded the page itself while Vite reloaded the same page. It now waits for
the reload that Vite makes.
