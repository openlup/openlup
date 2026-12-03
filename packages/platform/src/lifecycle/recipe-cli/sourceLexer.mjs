// Lightweight JS/TS lexer for recipe-contract static isolation scanning.

const REGEX_PREFIX_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "of",
  "in",
  "instanceof",
  "typeof",
  "void",
  "delete",
  "await",
  "yield",
  "new",
  "else",
  "do",
]);

function canPrecedeRegex(prevToken) {
  if (!prevToken) return true;
  if (prevToken.kind === "ident") return REGEX_PREFIX_KEYWORDS.has(prevToken.value);
  if (prevToken.kind === "punct") {
    return prevToken.value !== ")" && prevToken.value !== "]" && prevToken.value !== "++" && prevToken.value !== "--";
  }
  return false;
}

export function lexSourceForStaticScan(source) {
  const tokens = [];
  let codeWithoutComments = "";
  let codeWithMaskedLiterals = "";
  let i = 0;
  let lineBreakBefore = true;
  const templateBraceStack = [];

  const appendBlank = (ch) => {
    const blank = ch === "\n" ? "\n" : " ";
    codeWithoutComments += blank;
    codeWithMaskedLiterals += blank;
  };

  const scanTemplateChunk = (isStart) => {
    let chunkValue = "";
    let hasInterpolation = !isStart;
    if (isStart) {
      codeWithoutComments += "`";
      codeWithMaskedLiterals += " ";
      i += 1;
    }
    while (i < source.length) {
      const ch = source[i];
      const next = source[i + 1];
      if (ch === "\\" && i + 1 < source.length) {
        chunkValue += next;
        codeWithoutComments += ch + next;
        codeWithMaskedLiterals += (ch === "\n" ? "\n" : " ") + (next === "\n" ? "\n" : " ");
        i += 2;
        continue;
      }
      if (ch === "$" && next === "{") {
        hasInterpolation = true;
        codeWithoutComments += "${";
        codeWithMaskedLiterals += "  ";
        tokens.push({ kind: "punct", value: "${", lineBreakBefore });
        lineBreakBefore = false;
        templateBraceStack.push(0);
        i += 2;
        return;
      }
      if (ch === "`") {
        codeWithoutComments += "`";
        codeWithMaskedLiterals += " ";
        i += 1;
        if (!hasInterpolation) {
          tokens.push({ kind: "template", value: chunkValue, lineBreakBefore });
          lineBreakBefore = false;
        } else {
          tokens.push({ kind: "other", value: "`", lineBreakBefore: false });
        }
        return;
      }
      chunkValue += ch;
      codeWithoutComments += ch;
      codeWithMaskedLiterals += ch === "\n" ? "\n" : " ";
      i += 1;
    }
  };

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f" || ch === "\v") {
      if (ch === "\n") lineBreakBefore = true;
      codeWithoutComments += ch;
      codeWithMaskedLiterals += ch;
      i += 1;
      continue;
    }

    // Line comment
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") {
        appendBlank(source[i]);
        i += 1;
      }
      continue;
    }

    // Block comment
    if (ch === "/" && next === "*") {
      appendBlank("/");
      appendBlank("*");
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") lineBreakBefore = true;
        appendBlank(source[i]);
        i += 1;
      }
      if (i < source.length) {
        appendBlank("*");
        appendBlank("/");
        i += 2;
      }
      continue;
    }

    // Regex literal
    if (ch === "/" && canPrecedeRegex(tokens[tokens.length - 1])) {
      let inClass = false;
      codeWithoutComments += "/";
      codeWithMaskedLiterals += " ";
      i += 1;
      while (i < source.length) {
        const rc = source[i];
        if (rc === "\\" && i + 1 < source.length) {
          codeWithoutComments += rc + source[i + 1];
          codeWithMaskedLiterals += "  ";
          i += 2;
          continue;
        }
        if (rc === "[") inClass = true;
        else if (rc === "]") inClass = false;
        codeWithoutComments += rc;
        codeWithMaskedLiterals += rc === "\n" ? "\n" : " ";
        i += 1;
        if (rc === "/" && !inClass) break;
        if (rc === "\n") break;
      }
      while (i < source.length && /[a-z]/iu.test(source[i])) {
        codeWithoutComments += source[i];
        codeWithMaskedLiterals += " ";
        i += 1;
      }
      tokens.push({ kind: "other", value: "/re/", lineBreakBefore });
      lineBreakBefore = false;
      continue;
    }

    // Quoted string literal
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let strVal = "";
      codeWithoutComments += ch;
      codeWithMaskedLiterals += " ";
      i += 1;
      while (i < source.length) {
        const sc = source[i];
        if (sc === "\\" && i + 1 < source.length) {
          strVal += source[i + 1];
          codeWithoutComments += sc + source[i + 1];
          codeWithMaskedLiterals += "  ";
          i += 2;
          continue;
        }
        codeWithoutComments += sc;
        codeWithMaskedLiterals += sc === "\n" ? "\n" : " ";
        i += 1;
        if (sc === quote || sc === "\n") break;
        strVal += sc;
      }
      tokens.push({ kind: "string", value: strVal, lineBreakBefore });
      lineBreakBefore = false;
      continue;
    }

    // Template literal
    if (ch === "`") {
      scanTemplateChunk(true);
      continue;
    }

    // Track braces inside template interpolations
    if (templateBraceStack.length > 0 && ch === "{") {
      templateBraceStack[templateBraceStack.length - 1] += 1;
    } else if (templateBraceStack.length > 0 && ch === "}") {
      const depth = templateBraceStack[templateBraceStack.length - 1];
      if (depth === 0) {
        templateBraceStack.pop();
        codeWithoutComments += "}";
        codeWithMaskedLiterals += " ";
        tokens.push({ kind: "punct", value: "}", lineBreakBefore });
        lineBreakBefore = false;
        i += 1;
        scanTemplateChunk(false);
        continue;
      }
      templateBraceStack[templateBraceStack.length - 1] = depth - 1;
    }

    // Identifier / keyword
    if (/[A-Za-z_$]/u.test(ch)) {
      const start = i;
      while (i < source.length && /[A-Za-z0-9_$]/u.test(source[i])) i += 1;
      const ident = source.slice(start, i);
      codeWithoutComments += ident;
      codeWithMaskedLiterals += ident;
      tokens.push({ kind: "ident", value: ident, lineBreakBefore });
      lineBreakBefore = false;
      continue;
    }

    // Numeric literal
    if (/[0-9]/u.test(ch)) {
      const start = i;
      while (i < source.length && /[0-9a-fA-FxXoObB_.n]/u.test(source[i])) i += 1;
      const num = source.slice(start, i);
      codeWithoutComments += num;
      codeWithMaskedLiterals += num;
      tokens.push({ kind: "other", value: num, lineBreakBefore });
      lineBreakBefore = false;
      continue;
    }

    // Multi-char punctuators relevant to JS/TS syntax
    const two = source.slice(i, i + 2);
    if (two === "?." || two === "=>" || two === "++" || two === "--") {
      codeWithoutComments += two;
      codeWithMaskedLiterals += two;
      tokens.push({ kind: "punct", value: two, lineBreakBefore });
      lineBreakBefore = false;
      i += 2;
      continue;
    }

    codeWithoutComments += ch;
    codeWithMaskedLiterals += ch;
    tokens.push({ kind: "punct", value: ch, lineBreakBefore });
    lineBreakBefore = false;
    i += 1;
  }

  return { tokens, codeWithoutComments, codeWithMaskedLiterals };
}
