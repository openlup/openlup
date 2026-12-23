---
kind: fix
audience: npm
---
`RECIPE_AST_GREP_RULES` again contains valid rules. In 1.16.0 the ambient
fetch rule lost its regex escapes, so ast-grep refused to parse it.
Regenerate any copies you wrote from this export.
