export const DO_DDL_KEYWORDS = new Set(['CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'GRANT', 'REVOKE']);

export const SAFE_TOP_LEVEL_NON_DDL = new Set([
  'BEGIN', 'START', 'COMMIT', 'END', 'SAVEPOINT', 'RELEASE', 'ROLLBACK',
  'SELECT', 'PERFORM', 'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'WITH',
  'VALUES', 'SHOW', 'ANALYZE', 'VACUUM', 'EXPLAIN', 'NOTIFY', 'LISTEN', 'UNLISTEN',
]);

export const wordAt = (tokens, index) => tokens[index]?.kind === 'word' ? tokens[index].value.toUpperCase() : '';

export function skipWords(tokens, pos, ...words) {
  for (let i = 0; i < words.length; i += 1) if (wordAt(tokens, pos + i) !== words[i]) return pos;
  return pos + words.length;
}

export function tokenizeSql(sql) {
  const tokens = [];
  if (typeof sql !== 'string') return { tokens, opaque: true };
  for (let index = 0; index < sql.length;) {
    const ch = sql[index];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v') { index += 1; continue; }
    if (sql.charCodeAt(index) > 0x7f) return { tokens, opaque: true };
    if (sql.startsWith('--', index)) {
      while (index < sql.length && sql[index] !== '\n' && sql[index] !== '\r') index += 1;
      continue;
    }
    if (sql.startsWith('/*', index)) {
      let depth = 1; index += 2;
      while (index < sql.length && depth > 0) {
        if (sql.startsWith('/*', index)) { depth += 1; index += 2; }
        else if (sql.startsWith('*/', index)) { depth -= 1; index += 2; }
        else index += 1;
      }
      if (depth > 0) return { tokens, opaque: true };
      continue;
    }
    if ((ch === 'U' || ch === 'u') && sql[index + 1] === '&' && (sql[index + 2] === "'" || sql[index + 2] === '"')) {
      return { tokens, opaque: true };
    }
    if ((ch === 'E' || ch === 'e') && sql[index + 1] === "'") {
      index += 2; let value = ''; let closed = false;
      while (index < sql.length) {
        const cur = sql[index];
        if (cur === '\\') {
          if (index + 1 >= sql.length) break;
          const next = sql[index + 1];
          if (/^[xuU0-7]$/u.test(next)) return { tokens, opaque: true };
          const escaped = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' }[next] ?? next;
          value += escaped; index += 2; continue;
        }
        if (cur === "'") {
          if (sql[index + 1] === "'") { value += "'"; index += 2; continue; }
          index += 1; closed = true; break;
        }
        value += cur; index += 1;
      }
      if (!closed) return { tokens, opaque: true };
      tokens.push({ kind: 'string', value });
      continue;
    }
    if (ch === "'" || ch === '"') {
      const kind = ch === "'" ? 'string' : 'quoted';
      index += 1; let value = ''; let closed = false;
      while (index < sql.length) {
        const cur = sql[index];
        if (cur === ch) {
          if (sql[index + 1] === ch) { value += ch; index += 2; continue; }
          index += 1; closed = true; break;
        }
        value += cur; index += 1;
      }
      if (!closed) return { tokens, opaque: true };
      tokens.push({ kind, value });
      continue;
    }
    if (ch === '$') {
      const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/u.exec(sql.slice(index))?.[0];
      if (tag) {
        const end = sql.indexOf(tag, index + tag.length);
        if (end < 0) return { tokens, opaque: true };
        tokens.push({ kind: 'dollar', value: sql.slice(index + tag.length, end) });
        index = end + tag.length;
        continue;
      }
    }
    const word = /^[A-Za-z_][A-Za-z0-9_$]*/u.exec(sql.slice(index))?.[0];
    if (word) { tokens.push({ kind: 'word', value: word }); index += word.length; continue; }
    const num = /^[0-9]+(?:\.[0-9]+)?/u.exec(sql.slice(index))?.[0];
    if (num) { tokens.push({ kind: 'number', value: num }); index += num.length; continue; }
    tokens.push({ kind: 'symbol', value: ch }); index += 1;
  }
  return { tokens, opaque: false };
}

export function splitSqlStatements(tokens) {
  const statements = [];
  let current = [];
  let depth = 0;
  for (const token of tokens) {
    if (token.kind === 'symbol' && token.value === '(') depth += 1;
    else if (token.kind === 'symbol' && token.value === ')') {
      depth -= 1;
      if (depth < 0) return { statements, opaque: true };
    } else if (token.kind === 'symbol' && token.value === ';' && depth === 0) {
      if (current.length) { statements.push(current); current = []; }
      continue;
    }
    current.push(token);
  }
  if (depth !== 0) return { statements, opaque: true };
  if (current.length) statements.push(current);
  return { statements, opaque: false };
}

export function normalizeSqlIdent(token, result) {
  if (token?.kind === 'word') return token.value.toLowerCase();
  if (token?.kind === 'quoted') {
    if (token.value.length > 0 && /^[\x20-\x7e]+$/u.test(token.value) && !token.value.includes('.')) return token.value;
    result.opaque = true;
    return null;
  }
  return null;
}

export function readQualifiedSqlName(tokens, pos, result, defaultSchema = 'public') {
  const first = normalizeSqlIdent(tokens[pos], result);
  if (!first) return null;
  if (tokens[pos + 1]?.kind === 'symbol' && tokens[pos + 1].value === '.') {
    const second = normalizeSqlIdent(tokens[pos + 2], result);
    if (!second) return null;
    if (tokens[pos + 3]?.kind === 'symbol' && tokens[pos + 3].value === '.') {
      result.opaque = true;
      return null;
    }
    return { qual: `${first}.${second}`, schema: first, name: second, nextPos: pos + 3 };
  }
  return { qual: `${defaultSchema}.${first}`, schema: defaultSchema, name: first, nextPos: pos + 1 };
}

export function findTopLevelWord(tokens, start, target) {
  let depth = 0;
  for (let i = start; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.kind === 'symbol' && tok.value === '(') depth += 1;
    else if (tok.kind === 'symbol' && tok.value === ')') depth -= 1;
    else if (depth === 0 && tok.kind === 'word' && tok.value.toUpperCase() === target) return i;
  }
  return -1;
}

export function skipParenGroup(tokens, pos) {
  if (tokens[pos]?.kind !== 'symbol' || tokens[pos].value !== '(') return pos;
  let depth = 1; pos += 1;
  while (pos < tokens.length && depth > 0) {
    if (tokens[pos].kind === 'symbol' && tokens[pos].value === '(') depth += 1;
    else if (tokens[pos].kind === 'symbol' && tokens[pos].value === ')') depth -= 1;
    pos += 1;
  }
  return pos;
}

export function mergeSqlObjects(target, source) {
  for (const item of source.objects) target.objects.add(item);
  for (const item of source.tablesMutated) target.tablesMutated.add(item);
  for (const item of source.tableTargets) target.tableTargets.add(item);
  target.opaque ||= source.opaque;
}

export function addTableReferences(stmt, startPos, result) {
  for (let i = startPos; i < stmt.length; i += 1) {
    if (wordAt(stmt, i) !== 'REFERENCES') continue;
    const refTbl = readQualifiedSqlName(stmt, i + 1, result);
    if (!refTbl) { result.opaque = true; return; }
    result.tableTargets.add(refTbl.qual);
  }
}

export const isSetConfigToken = tok => (tok?.kind === 'word' || tok?.kind === 'quoted') && tok.value.toLowerCase() === 'set_config';

function setsIntersect(left, right) {
  for (const item of left) if (right.has(item)) return true;
  return false;
}

function viewTargetsIntersect(objects, tableTargets) {
  for (const item of objects) {
    if (item.startsWith('view:') && tableTargets.has(item.slice(5))) return true;
  }
  return false;
}

export function sqlObjectsOverlap(moved, reslotted) {
  if (moved.opaque || reslotted.opaque) return true;
  return setsIntersect(moved.objects, reslotted.objects) ||
    setsIntersect(moved.tablesMutated, reslotted.tablesMutated) ||
    setsIntersect(moved.tablesMutated, reslotted.tableTargets) ||
    setsIntersect(reslotted.tablesMutated, moved.tableTargets) ||
    viewTargetsIntersect(moved.objects, reslotted.tableTargets) ||
    viewTargetsIntersect(reslotted.objects, moved.tableTargets);
}
