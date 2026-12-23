---
kind: fix
audience: npm
---
- The experimental `checkStoreBrief` reads each image path once, also when many
  products name it. A refused price or shipping amount names the largest accepted
  amount. Text with control characters, text direction marks or invisible spaces
  is refused. Emoji and languages that need a zero-width joiner or non-joiner stay
  valid. Refused delivery intervals are no longer also reported as repeated, and
  they no longer hide a repeated one. Each fix now names its place in a sentence of
  its own.
