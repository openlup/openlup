import {
  DO_DDL_KEYWORDS,
  SAFE_TOP_LEVEL_NON_DDL,
  addTableReferences,
  findTopLevelWord,
  isSetConfigToken,
  mergeSqlObjects,
  normalizeSqlIdent,
  readQualifiedSqlName,
  skipParenGroup,
  skipWords,
  splitSqlStatements,
  tokenizeSql,
  wordAt,
} from './sql-tokenize.mjs';

function extractDoBlock(stmt, result) {
  let pos = 1;
  if (wordAt(stmt, pos) === 'LANGUAGE' && (stmt[pos + 1]?.kind === 'word' || stmt[pos + 1]?.kind === 'quoted')) pos += 2;
  const body = stmt[pos];
  if (!body || (body.kind !== 'dollar' && body.kind !== 'string')) { result.opaque = true; return; }
  pos += 1;
  if (wordAt(stmt, pos) === 'LANGUAGE' && (stmt[pos + 1]?.kind === 'word' || stmt[pos + 1]?.kind === 'quoted')) pos += 2;
  if (pos !== stmt.length) { result.opaque = true; return; }
  const inner = tokenizeSql(body.value);
  if (inner.opaque) { result.opaque = true; return; }
  for (let i = 0; i < inner.tokens.length; i += 1) {
    const tok = inner.tokens[i];
    if (isSetConfigToken(tok)) { result.opaque = true; continue; }
    if (tok.kind !== 'word') continue;
    const upper = tok.value.toUpperCase();
    if (upper === 'EXECUTE') {
      const arg = inner.tokens[i + 1];
      const next = inner.tokens[i + 2];
      const staticFollow = !next || (next.kind === 'symbol' && next.value === ';') ||
        (next.kind === 'word' && ['INTO', 'USING'].includes(next.value.toUpperCase()));
      if ((arg?.kind === 'string' || arg?.kind === 'dollar') && staticFollow) {
        mergeSqlObjects(result, extractSqlObjects(arg.value));
        i += 1;
      } else {
        result.opaque = true;
      }
      continue;
    }
    const prev = inner.tokens[i - 1];
    const prevUpper = prev?.kind === 'word' ? prev.value.toUpperCase() : '';
    const atDoStmtBoundary = i === 0 || (prev?.kind === 'symbol' && prev.value === ';') ||
      ['BEGIN', 'THEN', 'ELSE', 'LOOP'].includes(prevUpper);
    if (DO_DDL_KEYWORDS.has(upper) ||
      (atDoStmtBoundary && (upper === 'SET' || upper === 'RESET')) ||
      (upper === 'SECURITY' && wordAt(inner.tokens, i + 1) === 'LABEL') ||
      (upper === 'COMMENT' && wordAt(inner.tokens, i + 1) === 'ON')) {
      result.opaque = true;
    }
  }
}

function addTableTargetObject(stmt, pos, prefix, result, { rename = false, allowOnly = false } = {}) {
  const name = normalizeSqlIdent(stmt[pos], result);
  const onIdx = findTopLevelWord(stmt, pos + 1, 'ON');
  if (!name || onIdx < 0) { result.opaque = true; return; }
  let tblPos = onIdx + 1;
  if (allowOnly && wordAt(stmt, tblPos) === 'ONLY') tblPos += 1;
  const tbl = readQualifiedSqlName(stmt, tblPos, result);
  if (!tbl) { result.opaque = true; return; }
  result.objects.add(`${prefix}:${tbl.qual}.${name}`);
  result.tableTargets.add(tbl.qual);
  if (rename && wordAt(stmt, tbl.nextPos) === 'RENAME' && wordAt(stmt, tbl.nextPos + 1) === 'TO') {
    const nextName = normalizeSqlIdent(stmt[tbl.nextPos + 2], result);
    if (nextName) result.objects.add(`${prefix}:${tbl.qual}.${nextName}`);
    result.opaque = true;
  }
}

function extractCreateDdl(stmt, result) {
  let pos = skipWords(stmt, 1, 'OR', 'REPLACE');
  if (['FUNCTION', 'PROCEDURE'].includes(wordAt(stmt, pos))) {
    pos = skipWords(stmt, pos + 1, 'IF', 'NOT', 'EXISTS');
    const fn = readQualifiedSqlName(stmt, pos, result);
    if (!fn) { result.opaque = true; return; }
    result.objects.add(`function:${fn.qual}`);
    return;
  }
  const trigPos = wordAt(stmt, pos) === 'CONSTRAINT' ? pos + 1 : pos;
  if (wordAt(stmt, trigPos) === 'TRIGGER') { addTableTargetObject(stmt, trigPos + 1, 'trigger', result); return; }
  if (wordAt(stmt, pos) === 'POLICY') { addTableTargetObject(stmt, pos + 1, 'policy', result); return; }
  if (wordAt(stmt, pos) === 'RULE') {
    const ruleName = normalizeSqlIdent(stmt[pos + 1], result);
    const toIdx = wordAt(stmt, pos + 2) === 'AS' && wordAt(stmt, pos + 3) === 'ON' && wordAt(stmt, pos + 5) === 'TO'
      ? pos + 5 : findTopLevelWord(stmt, pos + 2, 'TO');
    const tbl = ruleName && toIdx >= 0 ? readQualifiedSqlName(stmt, toIdx + 1, result) : null;
    if (!tbl) { result.opaque = true; return; }
    result.objects.add(`rule:${tbl.qual}.${ruleName}`);
    result.tableTargets.add(tbl.qual);
    return;
  }
  let viewPos = pos;
  if (['TEMP', 'TEMPORARY'].includes(wordAt(stmt, viewPos))) viewPos += 1;
  if (wordAt(stmt, viewPos) === 'RECURSIVE') viewPos += 1;
  if (wordAt(stmt, viewPos) === 'MATERIALIZED') viewPos += 1;
  if (wordAt(stmt, viewPos) === 'VIEW') {
    viewPos = skipWords(stmt, viewPos + 1, 'IF', 'NOT', 'EXISTS');
    const view = readQualifiedSqlName(stmt, viewPos, result);
    if (!view) { result.opaque = true; return; }
    result.objects.add(`view:${view.qual}`);
    return;
  }
  let tblPos = pos;
  if (['GLOBAL', 'LOCAL'].includes(wordAt(stmt, tblPos))) tblPos += 1;
  if (['TEMP', 'TEMPORARY', 'UNLOGGED'].includes(wordAt(stmt, tblPos))) tblPos += 1;
  if (wordAt(stmt, tblPos) === 'TABLE') {
    tblPos = skipWords(stmt, tblPos + 1, 'IF', 'NOT', 'EXISTS');
    const tbl = readQualifiedSqlName(stmt, tblPos, result);
    if (!tbl) { result.opaque = true; return; }
    result.objects.add(`table:${tbl.qual}`);
    result.tablesMutated.add(tbl.qual);
    if (wordAt(stmt, tbl.nextPos) === 'PARTITION' && wordAt(stmt, tbl.nextPos + 1) === 'OF') {
      const parent = readQualifiedSqlName(stmt, tbl.nextPos + 2, result);
      if (parent) result.tableTargets.add(parent.qual);
    }
    addTableReferences(stmt, tbl.nextPos, result);
    return;
  }
  let idxPos = wordAt(stmt, pos) === 'UNIQUE' ? pos + 1 : pos;
  if (wordAt(stmt, idxPos) === 'INDEX') {
    idxPos += 1;
    if (wordAt(stmt, idxPos) === 'CONCURRENTLY') idxPos += 1;
    idxPos = skipWords(stmt, idxPos, 'IF', 'NOT', 'EXISTS');
    if (wordAt(stmt, idxPos) === 'ON') {
      let onTbl = idxPos + 1;
      if (wordAt(stmt, onTbl) === 'ONLY') onTbl += 1;
      const tbl = readQualifiedSqlName(stmt, onTbl, result);
      if (!tbl) { result.opaque = true; return; }
      result.tableTargets.add(tbl.qual);
      return;
    }
    const idxName = normalizeSqlIdent(stmt[idxPos], result);
    if (!idxName || wordAt(stmt, idxPos + 1) !== 'ON') { result.opaque = true; return; }
    let onTbl = idxPos + 2;
    if (wordAt(stmt, onTbl) === 'ONLY') onTbl += 1;
    const tbl = readQualifiedSqlName(stmt, onTbl, result);
    if (!tbl) { result.opaque = true; return; }
    result.objects.add(`index:${tbl.schema}.${idxName}`);
    result.tableTargets.add(tbl.qual);
    return;
  }
  if (wordAt(stmt, pos) === 'TYPE' || wordAt(stmt, pos) === 'DOMAIN') {
    const prefix = wordAt(stmt, pos).toLowerCase();
    const obj = readQualifiedSqlName(stmt, skipWords(stmt, pos + 1, 'IF', 'NOT', 'EXISTS'), result);
    if (!obj) { result.opaque = true; return; }
    result.objects.add(`${prefix}:${obj.qual}`);
    return;
  }
  let seqPos = ['TEMP', 'TEMPORARY', 'UNLOGGED'].includes(wordAt(stmt, pos)) ? pos + 1 : pos;
  if (wordAt(stmt, seqPos) === 'SEQUENCE') {
    const seq = readQualifiedSqlName(stmt, skipWords(stmt, seqPos + 1, 'IF', 'NOT', 'EXISTS'), result);
    if (!seq) { result.opaque = true; return; }
    result.objects.add(`sequence:${seq.qual}`);
    return;
  }
  if (wordAt(stmt, pos) === 'SCHEMA') {
    let schPos = skipWords(stmt, pos + 1, 'IF', 'NOT', 'EXISTS');
    let endPos = schPos;
    if (wordAt(stmt, schPos) === 'AUTHORIZATION') {
      schPos += 1;
      if (['CURRENT_ROLE', 'CURRENT_USER', 'SESSION_USER'].includes(wordAt(stmt, schPos))) {
        result.opaque = true; return;
      }
      const sch = normalizeSqlIdent(stmt[schPos], result);
      if (!sch) { result.opaque = true; return; }
      result.objects.add(`schema:${sch}`);
      endPos = schPos + 1;
    } else {
      const sch = normalizeSqlIdent(stmt[schPos], result);
      if (!sch) { result.opaque = true; return; }
      result.objects.add(`schema:${sch}`);
      endPos = schPos + 1;
      if (wordAt(stmt, endPos) === 'AUTHORIZATION') {
        if (!stmt[endPos + 1]) { result.opaque = true; return; }
        endPos += 2;
      }
    }
    if (endPos < stmt.length) result.opaque = true;
    return;
  }
  result.opaque = true;
}

function extractAlterDdl(stmt, result) {
  let pos = 1;
  if (wordAt(stmt, pos) === 'MATERIALIZED') pos += 1;
  const kind = wordAt(stmt, pos);
  if (kind === 'TRIGGER' || kind === 'POLICY' || kind === 'RULE') {
    addTableTargetObject(stmt, pos + 1, kind.toLowerCase(), result, { rename: true, allowOnly: kind === 'TRIGGER' });
    return;
  }
  if (kind === 'SCHEMA') {
    const sch = normalizeSqlIdent(stmt[pos + 1], result);
    if (!sch) { result.opaque = true; return; }
    result.objects.add(`schema:${sch}`);
    if (wordAt(stmt, pos + 2) === 'RENAME' && wordAt(stmt, pos + 3) === 'TO') {
      const nextSch = normalizeSqlIdent(stmt[pos + 4], result);
      if (nextSch) result.objects.add(`schema:${nextSch}`);
      result.opaque = true;
    }
    return;
  }
  const prefixes = { FUNCTION: 'function', PROCEDURE: 'function', VIEW: 'view', TABLE: 'table', INDEX: 'index', TYPE: 'type', DOMAIN: 'domain', SEQUENCE: 'sequence' };
  const prefix = prefixes[kind];
  if (!prefix) { result.opaque = true; return; }
  pos = skipWords(stmt, pos + 1, 'IF', 'EXISTS');
  if (kind === 'TABLE' && wordAt(stmt, pos) === 'ONLY') pos += 1;
  const obj = readQualifiedSqlName(stmt, pos, result);
  if (!obj) { result.opaque = true; return; }
  result.objects.add(`${prefix}:${obj.qual}`);
  if (kind === 'TABLE') result.tablesMutated.add(obj.qual);
  let restPos = obj.nextPos;
  if (prefix === 'function' && stmt[restPos]?.kind === 'symbol' && stmt[restPos].value === '(') {
    restPos = skipParenGroup(stmt, restPos);
  }
  if (kind === 'TABLE') addTableReferences(stmt, restPos, result);
  let depth = 0;
  for (let i = restPos; i < stmt.length; i += 1) {
    const tok = stmt[i];
    if (tok.kind === 'symbol' && tok.value === '(') { depth += 1; continue; }
    if (tok.kind === 'symbol' && tok.value === ')') { depth -= 1; continue; }
    if (depth !== 0) continue;
    if (wordAt(stmt, i) === 'RENAME' && wordAt(stmt, i + 1) === 'TO') {
      const nextName = normalizeSqlIdent(stmt[i + 2], result);
      if (nextName) {
        const renamed = `${obj.schema}.${nextName}`;
        result.objects.add(`${prefix}:${renamed}`);
        if (kind === 'TABLE') result.tablesMutated.add(renamed);
      }
      result.opaque = true;
    } else if (wordAt(stmt, i) === 'SET' && wordAt(stmt, i + 1) === 'SCHEMA') {
      const nextSchema = normalizeSqlIdent(stmt[i + 2], result);
      if (nextSchema) {
        const moved = `${nextSchema}.${obj.name}`;
        result.objects.add(`${prefix}:${moved}`);
        if (kind === 'TABLE') result.tablesMutated.add(moved);
      }
      result.opaque = true;
    }
  }
}

function extractDropDdl(stmt, result) {
  let pos = 1;
  if (wordAt(stmt, pos) === 'MATERIALIZED') pos += 1;
  const kind = wordAt(stmt, pos);
  if (kind === 'TRIGGER' || kind === 'POLICY' || kind === 'RULE') {
    addTableTargetObject(stmt, skipWords(stmt, pos + 1, 'IF', 'EXISTS'), kind.toLowerCase(), result);
    return;
  }
  if (kind === 'SCHEMA') {
    pos = skipWords(stmt, pos + 1, 'IF', 'EXISTS');
    while (pos < stmt.length) {
      const sch = normalizeSqlIdent(stmt[pos], result);
      if (!sch) { result.opaque = true; return; }
      result.objects.add(`schema:${sch}`);
      pos += 1;
      if (stmt[pos]?.kind === 'symbol' && stmt[pos].value === ',') { pos += 1; continue; }
      break;
    }
    return;
  }
  const prefixes = { FUNCTION: 'function', PROCEDURE: 'function', VIEW: 'view', TABLE: 'table', INDEX: 'index', TYPE: 'type', DOMAIN: 'domain', SEQUENCE: 'sequence' };
  const prefix = prefixes[kind];
  if (!prefix) { result.opaque = true; return; }
  pos += 1;
  if (kind === 'INDEX' && wordAt(stmt, pos) === 'CONCURRENTLY') pos += 1;
  pos = skipWords(stmt, pos, 'IF', 'EXISTS');
  while (pos < stmt.length) {
    const obj = readQualifiedSqlName(stmt, pos, result);
    if (!obj) { result.opaque = true; return; }
    result.objects.add(`${prefix}:${obj.qual}`);
    if (kind === 'TABLE') result.tablesMutated.add(obj.qual);
    pos = obj.nextPos;
    if (prefix === 'function' && stmt[pos]?.kind === 'symbol' && stmt[pos].value === '(') pos = skipParenGroup(stmt, pos);
    if (stmt[pos]?.kind === 'symbol' && stmt[pos].value === ',') { pos += 1; continue; }
    break;
  }
}

function extractGrantOrRevoke(stmt, result) {
  const onIdx = findTopLevelWord(stmt, 1, 'ON');
  if (onIdx < 0) { result.opaque = true; return; }
  let pos = onIdx + 1;
  const objKind = wordAt(stmt, pos);
  if (objKind === 'ALL' || ['DATABASE', 'FOREIGN', 'LARGE', 'PARAMETER', 'TABLESPACE', 'SYSTEM'].includes(objKind)) {
    result.opaque = true;
    return;
  }
  const addParsed = (prefix, { allowParens = false, addTableTarget = false, bareIdent = false } = {}) => {
    let parsed = 0;
    while (pos < stmt.length) {
      if (bareIdent) {
        const sch = normalizeSqlIdent(stmt[pos], result);
        if (!sch) { result.opaque = true; return; }
        result.objects.add(`${prefix}:${sch}`);
        pos += 1;
      } else {
        const obj = readQualifiedSqlName(stmt, pos, result);
        if (!obj) { result.opaque = true; return; }
        result.objects.add(`${prefix}:${obj.qual}`);
        if (addTableTarget) result.tableTargets.add(obj.qual);
        pos = obj.nextPos;
        if (allowParens && stmt[pos]?.kind === 'symbol' && stmt[pos].value === '(') pos = skipParenGroup(stmt, pos);
      }
      parsed += 1;
      if (stmt[pos]?.kind === 'symbol' && stmt[pos].value === ',') { pos += 1; continue; }
      break;
    }
    if (parsed === 0 || !['TO', 'FROM'].includes(wordAt(stmt, pos))) result.opaque = true;
  };
  if (['FUNCTION', 'PROCEDURE', 'ROUTINE'].includes(objKind)) {
    pos += 1;
    addParsed('function', { allowParens: true });
    return;
  }
  if (objKind === 'SEQUENCE') { pos += 1; addParsed('sequence'); return; }
  if (objKind === 'TYPE' || objKind === 'DOMAIN') { pos += 1; addParsed(objKind.toLowerCase()); return; }
  if (objKind === 'SCHEMA') { pos += 1; addParsed('schema', { bareIdent: true }); return; }
  if (objKind === 'TABLE') pos += 1;
  addParsed('table', { addTableTarget: true });
}

export function extractSqlObjects(sql) {
  const result = { objects: new Set(), tablesMutated: new Set(), tableTargets: new Set(), opaque: false };
  const tokenized = tokenizeSql(sql);
  if (tokenized.opaque) result.opaque = true;
  const { statements, opaque } = splitSqlStatements(tokenized.tokens);
  if (opaque) result.opaque = true;
  for (const stmt of statements) {
    if (stmt.some(isSetConfigToken)) result.opaque = true;
    const head = wordAt(stmt, 0);
    if (head === 'DO') extractDoBlock(stmt, result);
    else if (head === 'CREATE') extractCreateDdl(stmt, result);
    else if (head === 'ALTER') extractAlterDdl(stmt, result);
    else if (head === 'DROP') extractDropDdl(stmt, result);
    else if (head === 'GRANT' || head === 'REVOKE') extractGrantOrRevoke(stmt, result);
    else if (head === 'TRUNCATE') {
      let pos = wordAt(stmt, 1) === 'TABLE' ? 2 : 1;
      let parsed = 0;
      while (pos < stmt.length) {
        if (wordAt(stmt, pos) === 'ONLY') pos += 1;
        const tbl = readQualifiedSqlName(stmt, pos, result);
        if (!tbl) { result.opaque = true; break; }
        result.objects.add(`table:${tbl.qual}`);
        result.tablesMutated.add(tbl.qual);
        parsed += 1;
        pos = tbl.nextPos;
        if (stmt[pos]?.kind === 'symbol' && stmt[pos].value === ',') { pos += 1; continue; }
        break;
      }
      if (parsed === 0) result.opaque = true;
    } else if (head === 'SET' || head === 'RESET') {
      result.opaque = true;
    } else if (SAFE_TOP_LEVEL_NON_DDL.has(head)) {
      if ((head === 'SELECT' || head === 'WITH') && stmt.some(tok => tok.kind === 'word' && tok.value.toUpperCase() === 'INTO')) {
        result.opaque = true;
      }
    } else {
      result.opaque = true;
    }
  }
  return result;
}
