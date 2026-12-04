// Comment-stripped, line-preserving static ESM/TS import lexer.
// Kernel exports never import this file.

export type LexToken = {
  kind: "ident" | "string" | "template" | "punct" | "other";
  value: string;
  line: number;
  lineBreakBefore: boolean;
};

const REGEX_PREFIX_KEYWORDS = new Set([
  "return", "throw", "case", "of", "in", "instanceof", "typeof", "void",
  "delete", "await", "yield", "new", "else", "do",
]);

function canPrecedeRegex(prev: LexToken | undefined): boolean {
  if (!prev) return true;
  if (prev.kind === "ident") return REGEX_PREFIX_KEYWORDS.has(prev.value);
  if (prev.kind === "punct") {
    return prev.value !== ")" && prev.value !== "]" && prev.value !== "<" && prev.value !== "++" && prev.value !== "--";
  }
  return false;
}

export function tokenizeSource(source: string): LexToken[] {
  const tokens: LexToken[] = [];
  let index = 0;
  let line = 1;
  let lineBreakBefore = true;
  const templateBraceStack: number[] = [];

  const scanTemplateChunk = (isStart: boolean): void => {
    const startLine = line;
    const chunkLineBreak = lineBreakBefore;
    let value = "";
    let hasInterpolation = !isStart;
    if (isStart) index++;
    while (index < source.length) {
      const ch = source[index]!;
      const next = source[index + 1];
      if (ch === "\\" && index + 1 < source.length) {
        if (next === "\n") line++;
        value += next!;
        index += 2;
        continue;
      }
      if (ch === "$" && next === "{") {
        hasInterpolation = true;
        tokens.push({ kind: "punct", value: "${", line, lineBreakBefore });
        lineBreakBefore = false;
        templateBraceStack.push(0);
        index += 2;
        return;
      }
      if (ch === "`") {
        index++;
        if (!hasInterpolation) {
          tokens.push({ kind: "template", value, line: startLine, lineBreakBefore: chunkLineBreak });
          lineBreakBefore = false;
        } else {
          tokens.push({ kind: "other", value: "`", line, lineBreakBefore: false });
        }
        return;
      }
      if (ch === "\n") line++;
      value += ch;
      index++;
    }
  };

  while (index < source.length) {
    const ch = source[index]!;
    const next = source[index + 1];

    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f" || ch === "\v") {
      if (ch === "\n") {
        line++;
        lineBreakBefore = true;
      }
      index++;
      continue;
    }

    // Line comment
    if (ch === "/" && next === "/") {
      index += 2;
      while (index < source.length && source[index] !== "\n") index++;
      continue;
    }

    // Block comment (preserves exact line count!)
    if (ch === "/" && next === "*") {
      index += 2;
      while (index < source.length && !(source[index] === "*" && source[index + 1] === "/")) {
        if (source[index] === "\n") {
          line++;
          lineBreakBefore = true;
        }
        index++;
      }
      if (index < source.length) index += 2;
      continue;
    }

    // Regex literal
    if (ch === "/" && canPrecedeRegex(tokens[tokens.length - 1])) {
      const startLine = line;
      let inClass = false;
      let closed = false;
      let endedWithNewline = false;
      index++;
      while (index < source.length) {
        const rc = source[index]!;
        if (rc === "\\" && index + 1 < source.length) {
          if (source[index + 1] === "\n") line++;
          index += 2;
          continue;
        }
        if (rc === "[") inClass = true;
        else if (rc === "]") inClass = false;
        if (rc === "\n") {
          line++;
          index++;
          endedWithNewline = true;
          break;
        }
        index++;
        if (rc === "/" && !inClass) {
          closed = true;
          break;
        }
      }
      if (closed) {
        while (index < source.length && /[a-z]/iu.test(source[index]!)) index++;
      }
      tokens.push({ kind: "other", value: "/re/", line: startLine, lineBreakBefore });
      lineBreakBefore = endedWithNewline;
      continue;
    }

    // Quoted string literal
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const startLine = line;
      let value = "";
      let endedWithNewline = false;
      index++;
      while (index < source.length) {
        const sc = source[index]!;
        if (sc === "\\" && index + 1 < source.length) {
          const escaped = source[index + 1]!;
          if (escaped === "\n") line++;
          value += escaped;
          index += 2;
          continue;
        }
        if (sc === "\n") {
          line++;
          index++;
          endedWithNewline = true;
          break;
        }
        index++;
        if (sc === quote) break;
        value += sc;
      }
      tokens.push({ kind: "string", value, line: startLine, lineBreakBefore });
      lineBreakBefore = endedWithNewline;
      continue;
    }

    // Template literal
    if (ch === "`") {
      scanTemplateChunk(true);
      continue;
    }

    if (templateBraceStack.length > 0 && ch === "{") {
      templateBraceStack[templateBraceStack.length - 1] = templateBraceStack[templateBraceStack.length - 1]! + 1;
    } else if (templateBraceStack.length > 0 && ch === "}") {
      const depth = templateBraceStack[templateBraceStack.length - 1]!;
      if (depth === 0) {
        templateBraceStack.pop();
        tokens.push({ kind: "punct", value: "}", line, lineBreakBefore });
        lineBreakBefore = false;
        index++;
        scanTemplateChunk(false);
        continue;
      }
      templateBraceStack[templateBraceStack.length - 1] = depth - 1;
    }

    if (/[A-Za-z_$]/u.test(ch)) {
      const start = index;
      while (index < source.length && /[A-Za-z0-9_$]/u.test(source[index]!)) index++;
      tokens.push({ kind: "ident", value: source.slice(start, index), line, lineBreakBefore });
      lineBreakBefore = false;
      continue;
    }

    if (/[0-9]/u.test(ch)) {
      const start = index;
      while (index < source.length && /[0-9a-fA-FxXoObB_.n]/u.test(source[index]!)) index++;
      tokens.push({ kind: "other", value: source.slice(start, index), line, lineBreakBefore });
      lineBreakBefore = false;
      continue;
    }

    const two = source.slice(index, index + 2);
    if (two === "?." || two === "=>" || two === "++" || two === "--") {
      tokens.push({ kind: "punct", value: two, line, lineBreakBefore });
      lineBreakBefore = false;
      index += 2;
      continue;
    }

    tokens.push({ kind: "punct", value: ch, line, lineBreakBefore });
    lineBreakBefore = false;
    index++;
  }

  return tokens;
}

export function parseNamedClause(tokens: readonly LexToken[], openBraceIndex: number): { symbols: string[]; closeBraceIndex: number } {
  const symbols: string[] = [];
  let cursor = openBraceIndex + 1;
  while (cursor < tokens.length) {
    const token = tokens[cursor]!;
    if (token.kind === "punct" && token.value === "}") {
      return { symbols, closeBraceIndex: cursor };
    }
    if (token.kind === "punct" && token.value === ",") {
      cursor++;
      continue;
    }
    // Optional `type` modifier on specifier: `{ type Foo as Bar }`
    if (token.kind === "ident" && token.value === "type") {
      const afterType = tokens[cursor + 1];
      if (afterType && afterType.kind === "ident" && afterType.value !== "as") {
        cursor++;
      }
    }
    const nameToken = tokens[cursor];
    if (!nameToken) break;
    if (nameToken.kind === "ident" || nameToken.kind === "string") {
      symbols.push(nameToken.value);
      cursor++;
      if (tokens[cursor]?.kind === "ident" && tokens[cursor]?.value === "as") {
        cursor += 2; // Skip `as <alias>`
      }
      continue;
    }
    cursor++;
  }
  return { symbols, closeBraceIndex: cursor };
}
