import { gunzipSync, gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { admit, candidateFloor, classifyReportScope, classifyRisk, COMPRESSED_RECEIPT_MARKER, computeRegroupAdvisory, coverageRequirement, cumulativeRepairPrefix, deferFinding, digest, ECONOMY_RECEIPT_MARKER, explainSession, fullReviewReports, integrationReviewContext, prepareCandidate, receiptBody, RECEIPT_MARKER, receiptSummary, recordRegroup, recordReport, requiredReviewers, verdict } from './agent-review-decide.mjs';
import { parseReceipt } from './agent-review-queue.mjs';
import { classifyAuthoredProductionPath, evaluateLocBudget, extractSqlObjects, parseDiffNumstat } from './agent-review-session.mjs';

const time = 1000;
const observed = { base: 'a'.repeat(40), head: 'b'.repeat(40), tree: 'c'.repeat(40), changedPaths: ['source.txt'], clean: true };
const intent = { risk: 'routine', criteria: 'Preserve the approved behavior' };
const prepare = (extra = {}) => prepareCandidate(null, { ...observed, intent, authorSessionId: 'author', ...extra }, time);
const report = (extra = {}) => ({ reviewer: 'reviewer-1', cold: true, tree: observed.tree, verdict: 'PASS', findings: [], closes: [], documentation: 'Reviewed canonical guidance and secondary examples; no documentation impact.', ...extra });
const passed = () => recordReport(prepare(), report(), time);

it.each(['intent.criteria', 'authorSessionId'])('reports the length limit for %s and keeps the existing blank error', field => {
  const input = (value: string | undefined) => field === 'intent.criteria' ? { intent: { ...intent, criteria: value } } : { authorSessionId: value };
  expect(() => prepare(input('x'.repeat(4097)))).toThrow(`invalid: ${field} is 4097 characters (limit 4,096); shorten it`);
  expect(() => prepare(input('x'.repeat(4096)))).not.toThrow();
  for (const value of [undefined, '', ' '.repeat(4097)]) {
    expect(() => prepare(input(value))).toThrow('invalid: author and intent.criteria are required');
  }
});

describe('native receipt transport', () => {
  const rawBody = (marker: string, summary: unknown) => `${marker}\n\`\`\`json\n${JSON.stringify(summary)}\n\`\`\``;
  const textBody = (payload: string) => `${COMPRESSED_RECEIPT_MARKER}\n\`\`\`text\n${payload}\n\`\`\``;
  const compress = (summary: unknown) => gzipSync(JSON.stringify(summary)).toString('base64');
  const v3 = recordReport(prepare({ rules: { version: 3 } }), report(), time);
  const padded = (padding: string) => receiptSummary({ ...v3, padding }, 12, time);

  it('preserves control characters and literal escape text through a sanitising reader', () => {
    const text = 'Before\u0010\u001b\u0000\t\n\r after \\u0010';
    const session = recordReport(prepare({ rules: { version: 3 } }), report({
      reviewer: 'reviewer-' + text, documentation: text,
      findings: [{ id: 'advice', summary: text, material: false }],
    }), time);
    const summary = receiptSummary(session, 12, time);
    const body = receiptBody(summary);
    // Match the last backslash of a run and preserve the preceding parity in the API JSON.
    const rewrite = (json: string) => json.replace(/(\\+)u00([01][\da-f])/giu, (_match, run: string, hex: string) => {
      const caret = String.fromCharCode(0x40 + Number.parseInt(hex, 16));
      return '\\'.repeat(run.length - (run.length % 2)) + '^' + (caret === '\\' ? '\\\\' : caret);
    });
    expect(JSON.parse(rewrite(JSON.stringify('\u0010 \\u0010')))).toBe('^P \\^P');
    const transported = JSON.parse(rewrite(JSON.stringify(body)));
    expect.soft(body.split('\n')[0]).toBe(COMPRESSED_RECEIPT_MARKER);
    expect.soft(transported).toBe(body);
    const receipt = parseReceipt(transported);
    expect.soft(receipt).toEqual(summary);
    expect(admit({ receipt, observed: { ...observed, pr: 12, baseValid: true }, now: time })).toEqual({ ok: true, code: 'reviewed', reason: 'reviewed' });
  });

  it('keeps v2 receipts byte-identical at any size', () => {
    const summary = receiptSummary(passed(), 12, time);
    expect(receiptBody(summary)).toBe(rawBody(RECEIPT_MARKER, summary));
    const large = { ...summary, reviewers: Array.from({ length: 20 }, (_, index) => `${index}${'x'.repeat(4_000)}`) };
    expect(receiptBody(large)).toBe(rawBody(RECEIPT_MARKER, large));
  });

  const bareCases: [string, { prefix?: string; markerEnd?: string; open?: string; before?: string; close?: string; after?: string }, boolean, boolean][] = [
    // Expected raw and gzip acceptance observed by running the parser at d4c3786f5.
    ['exact', {}, true, true],
    ['opening space', { open: ' ' }, true, false],
    ['opening tab', { open: '\t' }, true, false],
    ['closing space', { close: ' ' }, true, false],
    ['closing tab', { close: '\t' }, true, false],
    ['marker CRLF', { markerEnd: '\r\n' }, false, false],
    ['whitespace line before payload', { before: ' \t\n' }, true, false],
    ['NBSP line before payload', { before: '\u00a0\n' }, true, false],
    ['trailing newline', { after: '\n' }, true, true],
    ['trailing blank lines', { after: '\n\n' }, true, false],
    ['trailing whitespace lines', { after: '\n \t\n\n' }, true, false],
    ['leading whitespace', { prefix: ' \t' }, false, false],
  ];
  it.each(bareCases)('preserves #843 bare parsing with %s', (_label, parts, raw, gzip) => {
    const { prefix = '', markerEnd = '\n', open = '', before = '', close = '', after = '' } = parts;
    const v2 = { pr: 12 };
    const v3 = { version: 3, pr: 12 };
    const formats = [
      { marker: RECEIPT_MARKER, type: 'json', payload: JSON.stringify(v2), expected: raw ? v2 : null },
      { marker: ECONOMY_RECEIPT_MARKER, type: 'json', payload: JSON.stringify(v3), expected: raw ? v3 : null },
      { marker: COMPRESSED_RECEIPT_MARKER, type: 'text', payload: compress(v3), expected: gzip ? v3 : null },
    ];
    for (const { marker, type, payload, expected } of formats) {
      const body = `${prefix}${marker}${markerEnd}\`\`\`${type}${open}\n${before}${payload}\n\`\`\`${close}${after}`;
      expect(parseReceipt(body), marker).toEqual(expected);
    }
  });

  it('refuses an oversized compressed body with its measured size and recovery steps', () => {
    const summary = padded(Array.from({ length: 5_000 }, (_, index) => digest(index)).join(''));
    const small = padded('');
    const size = receiptBody(small).length - compress(small).length + compress(summary).length;
    expect(size).toBeGreaterThan(200_000);
    expect(() => receiptBody(summary)).toThrow(`compressed receipt is ${size} characters (limit 200000). The session history is too long for one comment. Split the change or start a new native session with new counted reviews.`);
  });

  it('requires one text fence, canonical base64, valid gzip and v3 JSON', () => {
    const summary = { version: 3, pr: 12 };
    const payload = compress(summary);
    expect(payload).toMatch(/=$/u);
    expect(parseReceipt(textBody(payload))).toEqual(summary);
    expect(parseReceipt(textBody(payload) + '\n')).toEqual(summary);
    for (const body of [
      textBody(payload) + '\n```text\nextra\n```',
      textBody(payload.replace(/^./u, '$& ')),
      textBody(payload.slice(0, -1)),
      textBody(Buffer.from('not gzip').toString('base64')),
      textBody(gzipSync('not JSON').toString('base64')),
      textBody(compress(receiptSummary(passed(), 12, time))),
    ]) expect(parseReceipt(body)).toBeNull();
  });

  it('requires exact framed marker and fence lines and keeps the 1 MiB body limit', () => {
    const summary = padded('');
    const framed = receiptBody(summary);
    expect(parseReceipt(framed.padEnd(1024 * 1024, ' '))).toEqual(summary);
    for (const body of [
      framed.replace(`${COMPRESSED_RECEIPT_MARKER}\n`, `${COMPRESSED_RECEIPT_MARKER} \n`),
      framed.replace('```text\n', '```text \n'),
      framed.replace('```text\n', '```json\n'),
      framed.replace('```text\n', '```text\n \n'),
      framed.replace('\n```\n', '\n  ```\n'),
      framed.replace('\n```\n', '\n``` \n'),
      framed.padEnd(1024 * 1024 + 1, ' '),
    ]) expect(parseReceipt(body)).toBeNull();
  });

  it('refuses invalid UTF-8 inside compressed JSON', () => {
    const json = Buffer.concat([Buffer.from('{"version":3,"note":"'), Buffer.from([0xff]), Buffer.from('"}')]);
    expect(parseReceipt(textBody(gzipSync(json).toString('base64')))).toBeNull();
  });

  it('refuses a UTF-8 BOM before compressed JSON', () => {
    const json = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"version":3}')]);
    expect(parseReceipt(textBody(gzipSync(json).toString('base64')))).toBeNull();
  });

  it('refuses a valid gzip receipt with an optional filename', () => {
    const session = recordReport(prepare({ rules: { version: 3 } }), report(), time);
    const summary = receiptSummary(session, 12, time);
    const payload = gzipSync(JSON.stringify(summary));
    const header = Buffer.from(payload.subarray(0, 10));
    header[3] = 0x08; // FNAME
    // The filename and its NUL also form a non-final stored deflate block.
    // With the flag check removed, the fixed-offset inflate would consume the entire input.
    const blockHeader = Buffer.from([0x08, 0x01, 0x01, 0xfe, 0xfe]); // Length 257 and its complement.
    const filename = Buffer.concat([blockHeader, Buffer.alloc(256, 0x61), Buffer.from([0])]);
    const named = Buffer.concat([header, filename, payload.subarray(10)]);
    expect(gunzipSync(named)).toEqual(Buffer.from(JSON.stringify(summary)));
    expect(parseReceipt(textBody(named.toString('base64')))).toBeNull();
  });

  it('refuses bytes after the gzip member', () => {
    const payload = Buffer.concat([gzipSync('{"version":3}'), Buffer.from([0, 1, 2, 3])]);
    expect(parseReceipt(textBody(payload.toString('base64')))).toBeNull();
  });

  it.each([
    ['split JSON', '{"version":', '3}'],
    ['empty first member', '', '{"version":3}'],
    ['empty second member', '{"version":3}', ''],
  ])('refuses concatenated gzip members with %s', (_label, first, second) => {
    const payload = Buffer.concat([gzipSync(first), gzipSync(second)]);
    expect(parseReceipt(textBody(payload.toString('base64')))).toBeNull();
  });

  it('refuses a gzip payload that expands beyond 1 MiB', () => {
    const summary = { version: 3, session: { history: 'x'.repeat(1024 * 1024) } };
    expect(parseReceipt(textBody(compress(summary)))).toBeNull();
  });

  it('keeps the v3 admission refusals for a tampered head or history after decoding', () => {
    const session = recordReport(prepare({ rules: { version: 3 } }), report(), time);
    const summary = receiptSummary(session, 12, time);
    const history = structuredClone(summary);
    history.session.history.find(event => event.type === 'report').report.documentation += ' Modified.';
    for (const [tampered, reason] of [
      [{ ...summary, head: 'd'.repeat(40) }, 'invalid: v3 summary differs'],
      [history, 'invalid: v3 history digest differs'],
    ] as const) {
      const receipt = parseReceipt(textBody(compress(tampered)));
      expect(receipt).toEqual(tampered);
      expect(admit({ receipt, observed: { ...receipt, baseValid: true }, now: time })).toEqual({ ok: false, code: 'invalid', reason });
    }
  });
});

describe('native review decisions', () => {
  it.each([
    ['prose', 1], ['routine', 1], ['behavior', 2], ['unknown', 1],
  ])('requires the v3 %s reviewer floor', (risk, count) => {
    expect(requiredReviewers(classifyRisk(observed, risk))).toBe(count);
    const session = recordReport(prepare({ intent: { ...intent, risk }, rules: { version: 3 } }), report(), time);
    expect(verdict(session, observed, time).ok).toBe(count === 1);
  });
  it.each([
    'package.json', 'config/settings.json', 'db/example.sql',
    'scripts/agent-review-session.mjs', 'scripts/source-preview-release.ts', 'packages/core/src/index.ts',
    'server/bff/orders.ts', 'src/domains/payment/card.ts', 'src/domains/subscription/renewal.ts',
    'src/pages/account/login/useOtpCodeFallback.ts', 'src/domains/customers/customerMagicLinkClient.ts',
    'src/domains/shipping/contracts.ts', 'server/domains/accounting/accountingInvoiceDeliveryJob.ts',
  ])('raises the floor for %s', path => {
    expect(requiredReviewers(classifyRisk({ changedPaths: [path] }, 'routine'))).toBe(2);
  });
  it.each([true, false])('classifies mode changes: %s', modeChanged => {
    expect(requiredReviewers(classifyRisk({ ...observed, modeChanged }))).toBe(modeChanged ? 2 : 1);
  });
  it.each([
    ['no reports', () => prepare(), observed, time, 'needs_agent_review'],
    ['clean pass', passed, observed, time, 'reviewed'],
    ['dirty', passed, { ...observed, clean: false }, time, 'dirty'],
    ['head changed', passed, { ...observed, head: 'd'.repeat(40) }, time, 'stale'],
    ['tree changed', passed, { ...observed, tree: 'd'.repeat(40) }, time, 'stale'],
    ['base changed', passed, { ...observed, base: 'd'.repeat(40) }, time, 'stale'],
    ['a month later: reviews do not expire', passed, observed, time + 30 * 86400000, 'reviewed'],
    ['future report', passed, observed, time - 1, 'invalid'],
    ['invalid clock', passed, observed, NaN, 'invalid'],
    ['old version', () => ({ version: 1 }), observed, time, 'invalid'],
  ])('%s', (_name, state, actual, now, code) => {
    expect(verdict(state(), actual, now).code).toBe(code);
  });
  it('preserves v2 timestamp checks for PASS reports after the floor is met', () => {
    const reviewed = recordReport(passed(), report({ reviewer: 'reviewer-2', verdict: 'FAIL' }), time);
    reviewed.history.at(-1).report.at = time + 1;
    expect(verdict(reviewed, observed, time).code).toBe('reviewed');
    expect(explainSession(reviewed, observed, time).status).toBe('verify_required');

    const incomplete = recordReport(prepare({ intent: { ...intent, risk: 'behavior' } }), report(), time);
    incomplete.history.at(-1).report.at = time + 1;
    expect(verdict(incomplete, observed, time).code).toBe('needs_agent_review');
    expect(explainSession(incomplete, observed, time).status).toBe('needs_agent_review');
    const complete = recordReport(incomplete, report({ reviewer: 'reviewer-2' }), time);
    expect(verdict(complete, observed, time).code).toBe('invalid');
    expect(explainSession(complete, observed, time).status).toBe('invalid');
  });
  it('distinguishes unreadable legacy findings from an empty list', () => {
    const session = passed();
    session.history.at(-1).report.findings = null;
    expect(verdict(session, observed, time).code).toBe('invalid');
    expect(explainSession(session, observed, time)).toMatchObject({
      status: 'invalid', verified: false, openFindings: null,
    });
  });
  it.each([
    { reviewer: 'author' }, { reviewer: '' }, { cold: false }, { verdict: 'pass' },
    { documentation: undefined }, { documentation: '   ' }, { documentation: 42 }, { documentation: 'x'.repeat(4097) },
    { tree: 'd'.repeat(40) }, { findings: null }, { closes: null },
    { findings: [{ id: 'F1', summary: '', material: true }] },
    { findings: [{ id: 'F1', summary: 'broken' }] }, { closes: ['unknown'] },
  ])('refuses invalid report %j', patch => {
    expect(() => recordReport(prepare(), report(patch), time)).toThrow('invalid:');
  });
  it('requires fresh unique reviewers across current and earlier candidates', () => {
    const session = passed();
    expect(() => recordReport(session, report(), time)).toThrow('already used');
    const next = prepareCandidate(session, { ...observed, head: 'd'.repeat(40), tree: 'e'.repeat(40), intent, authorSessionId: 'author' }, time);
    expect(() => recordReport(next, report({ tree: next.candidate.tree }), time)).toThrow('already used');
    expect(verdict(next, next.candidate, time).code).toBe('needs_agent_review');
  });
  it('keeps prior reports without documentation valid without changing review evidence', () => {
    const session = recordReport(prepare(), report({ findings: [{ id: 'A1', summary: 'retained prior advice', material: false }] }), time);
    const stored = structuredClone(session);
    delete stored.history.at(-1).report.documentation;
    expect(verdict(stored, observed, time)).toMatchObject({ ok: true, code: 'reviewed' });
    const prepared = prepareCandidate(stored, { ...observed, intent, authorSessionId: 'author' }, time);
    expect(prepared.history).toEqual(stored.history);
    expect(stored.history.at(-1).report).not.toHaveProperty('documentation');
    expect(stored.history.at(-1).report.findings).toEqual(session.history.at(-1).report.findings);
    expect(receiptSummary(prepared, 12, time).expires).toBe(receiptSummary(session, 12, time).expires);
    expect(prepared.history.at(-1).at).toBe(session.history.at(-1).at);
  });
  it('retains the exact documentation assessment in new reports', () => {
    const documentation = 'Canonical guide is current; secondary example needs no change.';
    const session = recordReport(prepare(), report({ documentation }), time);
    expect(session.history.at(-1).report.documentation).toBe(documentation);
  });
  it.each([{ reviewer: 'author' }, { cold: false }])('rechecks persisted reviewer independence: %j', patch => {
    const session = passed(); Object.assign(session.history.at(-1).report, patch);
    expect(verdict(session, observed, time).code).toBe('invalid');
  });
  it('keeps evidence valid without expiry while the receipt keeps its recorded identity field', () => {
    let session = recordReport(prepare({ intent: { ...intent, risk: 'behavior' } }), report(), time);
    session = recordReport(session, report({ reviewer: 'reviewer-2' }), time + 60000);
    expect(verdict(session, observed, time + 86400000).code).toBe('reviewed');
    expect(receiptSummary(session, 12, time + 60000).expires).toBe(time + 86400000);
  });
  it('keeps material findings until a later report explicitly closes their ids', () => {
    let session = recordReport(prepare(), report({ verdict: 'FAIL', findings: [{ id: 'F1', summary: 'broken clamp', material: true }] }), time);
    session = recordReport(session, report({ reviewer: 'reviewer-2' }), time);
    expect(verdict(session, observed, time).reason).toContain('material finding');
    const next = { ...observed, tree: 'd'.repeat(40), head: 'e'.repeat(40), intent, authorSessionId: 'author' };
    session = prepareCandidate(session, next, time + 1);
    session = recordReport(session, report({ reviewer: 'reviewer-3', tree: next.tree, closes: ['F1'] }), time + 1);
    expect(verdict(session, next, time + 1).ok).toBe(true);
  });
  it('advice never blocks', () => {
    const session = recordReport(prepare(), report({ findings: [{ id: 'A1', summary: 'optional polish', material: false }] }), time);
    expect(verdict(session, observed, time).ok).toBe(true);
  });
  it('refuses changing the meaning of a stable finding id', () => {
    const session = recordReport(prepare(), report({ findings: [{ id: 'F1', summary: 'broken clamp', material: true }] }), time);
    expect(() => recordReport(session, report({ reviewer: 'reviewer-2', findings: [{ id: 'F1', summary: 'something else', material: true }] }), time)).toThrow('changed meaning');
  });
  it('records repeated repairs without cycle counters or an owner gate', () => {
    let session = prepare();
    expect(session).not.toHaveProperty('cycle'); expect(session).not.toHaveProperty('allowedCycles');
    for (let index = 1; index <= 7; index++) {
      const next = { ...observed, head: index.toString().repeat(40), tree: index.toString().repeat(40), intent, authorSessionId: 'author' };
      session = prepareCandidate(session, next, time + index);
      expect(session.history.at(-1)).not.toHaveProperty('cycle');
      session = recordReport(session, report({ reviewer: `reviewer-${index}`, tree: next.tree }), time + index);
      expect(verdict(session, next, time + index).ok).toBe(true);
    }
  });
  it.each(['GEMINI.md', '.cursor/rules/x.md', 'nested/GEMINI.md', 'nested/.cursor/rules/x.md', 'AGENTS.md', 'nested/AGENT_GUIDE.local.rst', '.github/guide.md', '.claude/rules.md', '.agents/rules.md', '.codex/rules.md', 'nested/SKILL.md'])('keeps a review for rule file %s', path => {
    expect(candidateFloor({ changedPaths: [path] }, 'unknown')).toBe(path.endsWith('.rst') ? 2 : 1);
  });
  it.each(['packages/core/docs/guide/README.md', 'packages/core/docs/guide/how-to/build/compose.md'])('keeps one review for reader-guide page %s', path => {
    expect(candidateFloor({ changedPaths: [path] }, 'unknown')).toBe(1);
    expect(candidateFloor({ changedPaths: ['docs/platform/README.md', path] }, 'prose')).toBe(1);
  });
  it.each(['docs/platform/README.md', 'packages/core/docs/SUBSCRIPTION_ENGINE.md', 'packages/core/docs/guide.md', 'docs/guide/README.md'])('keeps the zero floor for other Markdown %s', path => {
    expect(candidateFloor({ changedPaths: [path] }, 'prose')).toBe(0);
  });
  it.each(['.nvmrc', 'scripts/documentation-routing.ts'])('replays a routine v2 session and receipt with one PASS for %s', path => {
    const candidate = { ...observed, changedPaths: [path] };
    // Persisted shape emitted by main, including its historical cycle fields.
    const session = { version: 2, authorSessionId: 'author', intent, cycle: 0, allowedCycles: 3,
      candidate, preparedAt: time, history: [
        { type: 'prepare', intent, candidate, authorSessionId: 'author', at: time, cycle: 0 },
        { type: 'report', at: time, report: { ...report(), at: time } },
      ] };
    expect(session.version).toBe(2);
    expect(session.history.filter(event => event.type === 'report')).toHaveLength(1);
    expect(verdict(session, candidate, time)).toMatchObject({ ok: true, code: 'reviewed' });
    // Literal legacy summary: admission replays receipts emitted on a legacy base.
    const receipt = { pr: 12, base: candidate.base, head: candidate.head, tree: candidate.tree,
      risk: 'routine', reviewers: ['reviewer-1'], verdict: 'PASS', expires: time + 86400000, sessionDigest: digest(session) };
    expect(receiptSummary(session, 12, time)).toEqual(receipt);
    expect(admit({ receipt, observed: { ...candidate, pr: 12, baseValid: true, legacyRules: true }, now: time })).toMatchObject({ ok: true, code: 'reviewed' });
    const v3 = recordReport(prepare({ changedPaths: [path], rules: { version: 3 } }), report(), time);
    expect(verdict(v3, candidate, time)).toMatchObject({ ok: false, code: 'needs_agent_review' });
  });
  it.each(['prose', 'routine', 'behavior', 'unknown'])('preserves the v2 risk floor for %s in verification and admission', risk => {
    const session = recordReport(prepare({ intent: { ...intent, risk } }), report(), time);
    const receipt = { pr: 12, base: observed.base, head: observed.head, tree: observed.tree,
      risk, reviewers: ['reviewer-1'], verdict: 'PASS', expires: time + 86400000, sessionDigest: digest(session) };
    const ok = ['prose', 'routine'].includes(risk);
    expect(verdict(session, observed, time).ok).toBe(ok);
    expect(admit({ receipt, observed: { ...observed, pr: 12, baseValid: true }, now: time }).ok).toBe(ok);
  });
  it.each([false, true])('--new keeps F1 open until explicitly closed (changed tree: %s)', changed => {
    let session = recordReport(prepare(), report({ verdict: 'FAIL', findings: [{ id: 'F1', summary: 'broken clamp', material: true }] }), time);
    const next = { ...observed, head: 'd'.repeat(40), tree: changed ? 'e'.repeat(40) : observed.tree,
      intent: { risk: 'behavior', criteria: 'Approved changed intent' }, authorSessionId: 'next-author' };
    session = prepareCandidate(session, next, time + 1, true);
    for (const reviewer of ['reviewer-2', 'reviewer-3']) session = recordReport(session, report({ reviewer, tree: next.tree }), time + 1);
    expect(verdict(session, next, time + 1)).toMatchObject({ code: 'needs_agent_review', reason: 'close every material finding' });
    session = recordReport(session, report({ reviewer: 'reviewer-4', tree: next.tree, closes: ['F1'] }), time + 1);
    expect(verdict(session, next, time + 1).ok).toBe(true);
    expect(receiptSummary(session, 12, time + 1).risk).toBe('behavior');
  });
  it.each(['reviewer-1', 'author', 'next-author'])('--new refuses historical reviewer or author %s', reviewer => {
    let session = prepareCandidate(passed(), { ...observed, intent, authorSessionId: 'next-author' }, time + 1, true);
    session = prepareCandidate(session, { ...observed, intent, authorSessionId: 'third-author' }, time + 2, true);
    expect(() => recordReport(session, report({ reviewer }), time + 2)).toThrow(reviewer === 'reviewer-1' ? 'already used' : 'independent');
    session = recordReport(session, report({ reviewer: 'fresh-reviewer' }), time + 2);
    session.history.at(-1).report.reviewer = reviewer;
    expect(verdict(session, observed, time + 2).code).toBe('invalid');
  });
  it.each([false, true])('first prepare accepts --new = %s and hashes intent history', fresh => {
    const session = prepareCandidate(null, { ...observed, intent, authorSessionId: 'author' }, time, fresh);
    expect(session).toEqual(prepare());
    const next = prepareCandidate(session, { ...observed, intent: { ...intent, criteria: 'Changed goal' }, authorSessionId: 'author' }, time, true);
    const alteredHistory = structuredClone(next); alteredHistory.history[0].intent.criteria = 'Different original goal';
    expect(digest(alteredHistory)).not.toBe(digest(next));
    expect(next.history[0].intent).toEqual(intent);
  });
  it.each([false, true])('--new retains version and timestamp validation (bad version: %s)', badVersion => {
    const session = prepare(); if (badVersion) session.version = 1;
    expect(() => prepareCandidate(session, { ...observed, intent, authorSessionId: 'author' }, time - 1, true)).toThrow(badVersion ? 'version' : 'time');
  });
  it.each([
    ['dirty source', { clean: false }], ['missing author', { authorSessionId: '' }],
    ['missing criteria', { intent: {} }],
    ['bad risk', { intent: { ...intent, risk: 'safe' } }],
  ])('refuses preparation: %s', (_name, patch) => expect(() => prepare(patch)).toThrow());
  it('unchanged prepare preserves history and expiry; changed intent requires --new', () => {
    const session = passed(); const bytes = JSON.stringify(session);
    expect(prepareCandidate(session, { ...observed, intent, authorSessionId: 'author' }, time + 1)).toEqual(session);
    expect(() => prepareCandidate(session, { ...observed, intent: { ...intent, criteria: 'new goal' }, authorSessionId: 'author' }, time)).toThrow('prepare --new');
    expect(JSON.stringify(session)).toBe(bytes);
  });
  it('refuses invalid report timestamps', () => {
    expect(() => recordReport(prepare(), report(), time - 1)).toThrow('time');
  });
  it('focuses an exact base integration without copying reports', () => {
    const source = passed();
    const actual = { ...observed, base: 'd'.repeat(40), head: 'e'.repeat(40), tree: 'f'.repeat(40), intent, authorSessionId: 'author' };
    const integration = integrationReviewContext(source, actual, { parents: [observed.head, actual.base], baseAncestor: true }, time + 1);
    expect(integration).toMatchObject({ base: observed.base, head: observed.head, tree: observed.tree, expires: time + 86400000, mechanical: false });
    let next = prepareCandidate(source, { ...actual, integration }, time + 1);
    expect(next.history.slice(0, -1)).toEqual(source.history);
    expect(verdict(next, actual, time + 1).code).toBe('needs_agent_review');
    next = recordReport(next, report({ reviewer: 'fresh-a', tree: actual.tree }), time + 60000);
    expect(verdict(next, actual, time + 60000).code).toBe('needs_agent_review');
    next = recordReport(next, report({ reviewer: 'fresh-b', tree: actual.tree }), time + 60000);
    expect(verdict(next, actual, time + 60000).ok).toBe(true);
    expect(receiptSummary(next, 12, time + 60000).expires).toBe(time + 86400000);
    const legacy = structuredClone(next); delete legacy.candidate.integration.mechanical;
    expect(verdict(legacy, actual, time + 60000).ok).toBe(true);
    expect(prepareCandidate(legacy, actual, time + 60001)).toEqual(legacy);
    expect(verdict(next, actual, time + 86400000).code).toBe('reviewed');
    expect(prepareCandidate(next, actual, time + 60001)).toEqual(next);
    const renewed = prepareCandidate(next, actual, time + 86400000, true);
    expect(renewed.candidate.integration).toBeUndefined();
    expect(() => prepareCandidate(source, { ...actual, integration: { ...integration, expires: integration.expires + 1 } }, time + 1)).toThrow('integration coverage');
    expect(() => prepareCandidate(source, { ...actual, integration: { ...integration, mechanical: 'yes' } }, time + 1)).toThrow('integration coverage');
    expect(() => prepareCandidate(source, { ...actual, integration }, time + 1, true)).toThrow('integration coverage');
  });
  it.each(['missing', 'open finding', 'wrong parent', 'extra parent', 'base not ancestor', 'changed intent', 'changed author'])('does not focus integration with %s coverage', reason => {
    let source = reason === 'missing' ? prepare() : passed();
    if (reason === 'open finding') source = recordReport(source, report({ reviewer: 'defect', verdict: 'FAIL', findings: [{ id: 'F1', summary: 'unresolved', material: true }] }), time);
    const actual = { ...observed, base: 'd'.repeat(40), head: 'e'.repeat(40), tree: 'f'.repeat(40), intent: reason === 'changed intent' ? { ...intent, criteria: 'Other goal' } : intent, authorSessionId: reason === 'changed author' ? 'other' : 'author' };
    const parents = reason === 'wrong parent' ? [actual.base, observed.head] : reason === 'extra parent' ? [observed.head, actual.base, observed.base] : [observed.head, actual.base];
    expect(integrationReviewContext(source, actual, { parents, baseAncestor: reason !== 'base not ancestor', mechanical: true }, time + 1)).toBeUndefined();
  });
  it('retains the two-reviewer floor for a v2 integration', () => {
    const source = passed();
    const actual = { ...observed, base: 'd'.repeat(40), head: 'e'.repeat(40), tree: 'f'.repeat(40), intent, authorSessionId: 'author' };
    const integration = integrationReviewContext(source, actual, { parents: [observed.head, actual.base], baseAncestor: true }, time + 1);
    let next = recordReport(prepareCandidate(source, { ...actual, integration }, time + 1), report({ reviewer: 'fresh', tree: actual.tree }), time + 1);
    expect(verdict(next, actual, time + 1).code).toBe('needs_agent_review');
    next = recordReport(next, report({ reviewer: 'fresh-2', tree: actual.tree }), time + 1);
    expect(verdict(next, actual, time + 1).ok).toBe(true);
    const receipt = receiptSummary(next, 12, time + 1);
    expect(receipt.risk).toBe('behavior');
    expect(admit({ receipt: { ...receipt, reviewers: ['fresh'] }, observed: { ...actual, pr: 12, baseValid: true }, now: time + 1 }).code).toBe('needs_agent_review');
  });
  it('emits only a bounded summary and validates the PR number', () => {
    const summary = receiptSummary(passed(), 12, time);
    expect(summary).toMatchObject({ pr: 12, base: observed.base, head: observed.head, tree: observed.tree, reviewers: ['reviewer-1'], verdict: 'PASS' });
    expect(summary.sessionDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(summary).not.toHaveProperty('history');
    expect(() => receiptSummary(passed(), 0, time)).toThrow('PR number');
  });
  it.each([
    ['v3 floor 0 Markdown', { changedPaths: ['docs/platform/README.md'], intent: { ...intent, risk: 'prose' }, rules: { version: 3 } }, 0, []],
    ['v3 floor 1 routine code', { changedPaths: ['source.txt'], rules: { version: 3 } }, 1, []],
    ['v3 floor 2 protected path', { changedPaths: ['config/settings.json'], rules: { version: 3 } }, 2, ['config/settings.json']],
    ['v2 floor 1 routine code', { changedPaths: ['source.txt'] }, 1, []],
    ['v2 floor 2 sensitive path', { changedPaths: ['config/settings.json'] }, 2, ['config/settings.json']],
  ])('explains %s requirements without claiming verify completion', (_label, extra, floor, twoReviewerPaths) => {
    const session = prepare(extra);
    const explained = explainSession(session, session.candidate, time);
    expect(explained.verified).toBe(false);
    expect(explained.status).toBe(floor === 0 ? 'verify_required' : 'needs_agent_review');
    expect(explained.candidate).toMatchObject({ status: 'clean', matchesSession: true, clean: true, stale: false });
    expect(explained.requirements).toMatchObject({ floor, acceptedReports: 0, missingReports: floor, reviewers: [], twoReviewerPaths });
    expect(explained.verifyChecksPending.length).toBeGreaterThan(0);
    if (floor === 0) expect(explained.nextAction).toContain('verify');
    else expect(explained.nextAction).toContain(`Record ${floor} independent cold PASS report(s)`);
  });
  it('explains dirty, stale and unreadable candidate states and open material findings', () => {
    let session = recordReport(prepare({ rules: { version: 3 } }), report({
      verdict: 'FAIL',
      findings: [
        { id: 'F1', summary: 'broken clamp', material: true },
        { id: 'A1', summary: 'minor naming', material: false },
      ],
    }), time);
    expect(explainSession(session, { ...observed, clean: false }, time)).toMatchObject({
      status: 'dirty', verified: false,
      candidate: { status: 'dirty', matchesSession: false, clean: false, stale: false },
      openFindings: [{ id: 'F1', summary: 'broken clamp', material: true }],
    });
    expect(explainSession(session, { ...observed, head: 'd'.repeat(40) }, time)).toMatchObject({
      status: 'stale', verified: false,
      candidate: { status: 'stale', matchesSession: false, clean: true, stale: true },
    });
    expect(explainSession(session, { error: 'OPENLUP_STACK_BASE must be a full commit digest' }, time)).toMatchObject({
      status: 'invalid', verified: false,
      candidate: { status: 'unreadable', matchesSession: false, error: 'OPENLUP_STACK_BASE must be a full commit digest' },
    });
    expect(explainSession(session, observed, time)).toMatchObject({
      status: 'needs_agent_review',
      requirements: { floor: 1, acceptedReports: 0, missingReports: 1 },
      openFindings: [{ id: 'F1', summary: 'broken clamp', material: true }],
    });
    session = recordReport(session, report({ reviewer: 'reviewer-2', closes: ['F1'] }), time + 1);
    expect(explainSession(session, observed, time + 1)).toMatchObject({
      status: 'verify_required', verified: false,
      requirements: { floor: 1, acceptedReports: 1, missingReports: 0, reviewers: ['reviewer-2'] },
      openFindings: [],
    });
  });
  it('explains repair delta scope and switches to full candidate floor when a full report is recorded', () => {
    const rules = { version: 3, base: '1'.repeat(64), head: '2'.repeat(64) };
    let prior = prepare({ changedPaths: ['config/settings.json', 'source.txt'], rules });
    prior = recordReport(prior, report({ reviewer: 'r1' }), time);
    prior = recordReport(prior, report({ reviewer: 'r2' }), time);
    const deltaDigest = '3'.repeat(64);
    const repairCandidate = {
      ...observed, head: 'd'.repeat(40), tree: 'e'.repeat(40),
      changedPaths: ['config/settings.json', 'source.txt'], rules,
      coverage: {
        kind: 'repair', previous: digest(prior.history),
        from: { base: prior.candidate.base, head: prior.candidate.head, tree: prior.candidate.tree },
        delta: deltaDigest, proof: { paths: ['source.txt'], modeChanged: false },
      },
    };
    const repaired = prepareCandidate(prior, { ...repairCandidate, intent, authorSessionId: 'author' }, time + 1);
    const beforeReport = explainSession(repaired, repaired.candidate, time + 1);
    expect(beforeReport).toMatchObject({
      status: 'needs_agent_review', verified: false,
      requirements: { scope: 'repair-delta', floor: 1, acceptedReports: 0, missingReports: 1, twoReviewerPaths: [] },
      coverage: { kind: 'repair', scope: 'repair-delta', delta: deltaDigest, paths: ['source.txt'], ordinaryAllowed: true },
    });
    expect(beforeReport.nextAction).toContain(`ordinary: true, delta: ${deltaDigest}`);
    // Recording a full report (ordinary !== true) switches the requirement from deltaFloor (1) to candidateFloor (2).
    const withFullReport = recordReport(repaired, report({ reviewer: 'r3', tree: repairCandidate.tree }), time + 2);
    const afterFullReport = explainSession(withFullReport, withFullReport.candidate, time + 2);
    expect(afterFullReport).toMatchObject({
      status: 'needs_agent_review', verified: false,
      requirements: { scope: 'full', floor: 2, acceptedReports: 1, missingReports: 1, reviewers: ['r3'], twoReviewerPaths: ['config/settings.json'] },
      coverage: { kind: 'repair', scope: 'full', delta: deltaDigest, paths: ['source.txt'], ordinaryAllowed: false },
    });
    expect(verdict(withFullReport, withFullReport.candidate, time + 2).code).toBe('needs_agent_review');
    // Recording an ordinary delta report instead satisfies the 1-reviewer delta floor.
    const withDeltaReport = recordReport(repaired, report({ reviewer: 'r3', tree: repairCandidate.tree, ordinary: true, delta: deltaDigest }), time + 2);
    expect(explainSession(withDeltaReport, withDeltaReport.candidate, time + 2)).toMatchObject({
      status: 'verify_required', verified: false,
      requirements: { scope: 'repair-delta', floor: 1, acceptedReports: 1, missingReports: 0, reviewers: ['r3'] },
    });
    expect(verdict(withDeltaReport, withDeltaReport.candidate, time + 2).ok).toBe(true);
    const body = receiptBody(receiptSummary(withDeltaReport, 12, time + 2));
    expect(body).toContain('Reviewer floor 1 · Scope repair-delta');
    expect(body.match(/^\| .* \| PASS \| .*$/gmu)).toEqual(['| r3 | PASS | delta | none |']);
  });
  it('allows a cold reviewer to close their own earlier finding on a reviewed repair delta', () => {
    const rules = { version: 3, base: '1'.repeat(64), head: '2'.repeat(64) };
    let session = prepare({ changedPaths: ['config/settings.json'], rules });
    session = recordReport(session, report({ reviewer: 'reviewer-a', verdict: 'FAIL', findings: [{ id: 'F1', summary: 'repair the setting', material: true }] }), time);
    session = recordReport(session, report({ reviewer: 'reviewer-b' }), time);
    const repaired = { ...observed, head: 'd'.repeat(40), tree: 'e'.repeat(40), changedPaths: ['config/settings.json'], rules,
      coverage: { kind: 'repair', previous: digest(session.history),
        from: { base: session.candidate.base, head: session.candidate.head, tree: session.candidate.tree },
        delta: '3'.repeat(64), proof: { paths: ['config/settings.json'], modeChanged: false } } };
    session = prepareCandidate(session, { ...repaired, intent, authorSessionId: 'author' }, time + 1);
    expect(explainSession(session, session.candidate, time + 1).requirements.floor).toBe(1);
    session = recordReport(session, report({ reviewer: 'reviewer-a', tree: repaired.tree, ordinary: true,
      delta: '3'.repeat(64), closes: ['F1'] }), time + 1);
    expect(() => recordReport(session, report({ reviewer: 'reviewer-a', tree: repaired.tree }), time + 1)).toThrow('reviewer id already used in this round');
    expect(verdict(session, session.candidate, time + 1).ok).toBe(true);
    const receipt = receiptSummary(session, 12, time + 1);
    expect(admit({ receipt, observed: { ...session.candidate, pr: 12, baseValid: true }, now: time + 1 }).ok).toBe(true);
  });
  it('requires two repair reviewers for a new protected path or mode change', () => {
    const rules = { version: 3, base: '1'.repeat(64), head: '2'.repeat(64) };
    let prior = prepare({ changedPaths: ['config/settings.json'], rules });
    prior = recordReport(prior, report({ reviewer: 'a' }), time);
    prior = recordReport(prior, report({ reviewer: 'b' }), time);
    const candidate = { ...observed, head: 'd'.repeat(40), tree: 'e'.repeat(40),
      changedPaths: ['config/settings.json', 'config/new.json'], rules };
    const repair = (paths: string[], modeChanged = false) => prepareCandidate(prior, {
      ...candidate, intent, authorSessionId: 'author',
      coverage: { kind: 'repair', previous: digest(prior.history),
        from: { base: prior.candidate.base, head: prior.candidate.head, tree: prior.candidate.tree },
        delta: '3'.repeat(64), proof: { paths, modeChanged } },
    }, time + 1);
    const floor = (paths: string[], modeChanged = false) => {
      const session = repair(paths, modeChanged);
      return explainSession(session, session.candidate, time + 1).requirements.floor;
    };
    expect(floor(['config/settings.json'])).toBe(1);
    expect(floor(['config/new.json'])).toBe(2);
    expect(floor(['config/settings.json'], true)).toBe(2);
    expect(floor(['docs/platform/ARCHITECTURE_AND_EXTENSIONS.md'])).toBe(0);
  });
  it.each(['git', 'registry-union', 'derived', 'resolution'])('explains v3 %s integration requirements', kind => {
    const rules = { version: 3, base: '1'.repeat(64), head: '2'.repeat(64) };
    const prior = recordReport(prepare({ rules }), report({ reviewer: 'r1' }), time);
    const nextCandidate = { ...observed, base: 'd'.repeat(40), head: 'e'.repeat(40), tree: 'f'.repeat(40), rules };
    const integration = integrationReviewContext(prior, { ...nextCandidate, intent, authorSessionId: 'author' }, { parents: [prior.candidate.head, nextCandidate.base], baseAncestor: true, mechanical: kind === 'git' }, time + 1);
    const deltaDigest = '4'.repeat(64);
    const session = prepareCandidate(prior, {
      ...nextCandidate, intent, authorSessionId: 'author', integration,
      coverage: {
        kind: 'integration', previous: digest(prior.history),
        from: { base: prior.candidate.base, head: prior.candidate.head, tree: prior.candidate.tree },
        delta: deltaDigest,
        proof: { kind, tree: nextCandidate.tree, ...(kind === 'resolution' ? { resolution: ['source.txt'], modeChanged: false } : {}) },
      },
    }, time + 1);
    const explained = explainSession(session, session.candidate, time + 1);
    expect(explained.verified).toBe(false);
    if (kind === 'resolution') {
      expect(explained).toMatchObject({
        status: 'needs_agent_review',
        requirements: { scope: 'resolution-delta', floor: 1, acceptedReports: 0, missingReports: 1 },
        coverage: { kind: 'integration', proofKind: 'resolution', scope: 'resolution-delta', delta: deltaDigest, paths: ['source.txt'], ordinaryAllowed: true },
      });
      const reviewed = recordReport(session, report({ reviewer: 'r2', tree: nextCandidate.tree, ordinary: true, delta: deltaDigest }), time + 2);
      expect(receiptBody(receiptSummary(reviewed, 12, time + 2))).toContain('Reviewer floor 1 · Scope resolution-delta');
    } else {
      expect(explained).toMatchObject({
        status: 'verify_required',
        requirements: { scope: kind, floor: 0, acceptedReports: 0, missingReports: 0 },
        coverage: { kind: 'integration', proofKind: kind, scope: kind, delta: deltaDigest, paths: [], ordinaryAllowed: false },
      });
      expect(receiptBody(receiptSummary(session, 12, time + 1))).toContain(`Reviewer floor 0 · Scope ${kind}`);
    }
  });
  it('allows idempotent parallel closure of findings open before prepare while refusing invalid closures', () => {
    const rules = { version: 3, base: '1'.repeat(64), head: '2'.repeat(64) };
    const behaviorIntent = { ...intent, risk: 'behavior' };
    let session = prepare({ intent: behaviorIntent, rules });
    session = recordReport(session, report({
      reviewer: 'reviewer-a', verdict: 'FAIL',
      findings: [
        { id: 'A-1', summary: 'missing invariant check', material: true },
        { id: 'N-1', summary: 'optional rename', material: false },
      ],
    }), time);
    session = recordReport(session, report({ reviewer: 'reviewer-b', verdict: 'FAIL' }), time);

    const repair1 = { ...observed, head: 'd'.repeat(40), tree: 'e'.repeat(40), rules, intent: behaviorIntent, authorSessionId: 'author' };
    session = prepareCandidate(session, repair1, time + 1);
    // Refuses non-material closure and duplicate closure IDs within a single report.
    expect(() => recordReport(session, report({ reviewer: 'bad-nonmaterial', tree: repair1.tree, closes: ['N-1'] }), time + 1)).toThrow('closes must name open material findings');
    expect(() => recordReport(session, report({ reviewer: 'bad-dup', tree: repair1.tree, closes: ['A-1', 'A-1'] }), time + 1)).toThrow('closes must name open material findings');
    // Refuses closing a brand-new or already-open finding listed in the same report's findings.
    expect(() => recordReport(session, report({
      reviewer: 'bad-self', tree: repair1.tree,
      findings: [{ id: 'S-1', summary: 'self opened', material: true }],
      closes: ['S-1'],
    }), time + 1)).toThrow('closes must name open material findings');
    expect(() => recordReport(session, report({
      reviewer: 'bad-reemit-open', tree: repair1.tree,
      findings: [{ id: 'A-1', summary: 'missing invariant check', material: true }],
      closes: ['A-1'],
    }), time + 1)).toThrow('closes must name open material findings');

    // Two parallel reviewers in the same prepare round may both close A-1 idempotently.
    const beforeClosure = structuredClone(session);
    session = recordReport(session, report({ reviewer: 'reviewer-g', tree: repair1.tree, closes: ['A-1'] }), time + 1);
    // Refuses re-emitting a closedInCurrentRound finding AND closing it in the same report.
    expect(() => recordReport(session, report({
      reviewer: 'bad-reemit-closed', tree: repair1.tree,
      findings: [{ id: 'A-1', summary: 'missing invariant check', material: true }],
      closes: ['A-1'],
    }), time + 1)).toThrow('closes must name open material findings');
    session = recordReport(session, report({ reviewer: 'reviewer-h', tree: repair1.tree, closes: ['A-1'] }), time + 1);
    expect(verdict(session, repair1, time + 1)).toEqual({ ok: true, code: 'reviewed', reason: 'reviewed' });
    expect(explainSession(session, repair1, time + 1)).toMatchObject({
      status: 'verify_required', openFindings: [],
      regroupAdvisory: { triggered: false, nonConvergingCycles: 0, reason: null },
    });
    const summary = receiptSummary(session, 12, time + 1);
    const body = receiptBody(summary);
    expect(body).toContain('| reviewer-g | PASS | full | A-1 |');
    expect(body).toContain('| reviewer-h | PASS | full | A-1 |');
    expect(body).toContain('Open cards: none');
    expect(admit({ receipt: parseReceipt(body), observed: { ...repair1, pr: 12, baseValid: true }, now: time + 1 })).toEqual({ ok: true, code: 'reviewed', reason: 'reviewed' });

    // Re-opening A-1 in the same round after parallel closure keeps A-1 open until closed again.
    const reopened = recordReport(session, report({
      reviewer: 'reviewer-reopen', tree: repair1.tree, verdict: 'FAIL',
      findings: [{ id: 'A-1', summary: 'missing invariant check', material: true }],
    }), time + 1);
    expect(verdict(reopened, repair1, time + 1)).toMatchObject({ ok: false, code: 'needs_agent_review', reason: 'close every material finding' });

    // A finding opened during this round (not open at prepare) still preserves sequential closure,
    // but cannot be idempotently closed a second time in the same round.
    let sameRound = recordReport(session, report({
      reviewer: 'reviewer-open', tree: repair1.tree, verdict: 'FAIL',
      findings: [{ id: 'G-1', summary: 'new finding in round 2', material: true }],
    }), time + 1);
    sameRound = recordReport(sameRound, report({ reviewer: 'reviewer-seq-close', tree: repair1.tree, closes: ['G-1'] }), time + 1);
    expect(() => recordReport(sameRound, report({ reviewer: 'reviewer-second-close', tree: repair1.tree, closes: ['G-1'] }), time + 1)).toThrow('closes must name open material findings');

    // Next prepare round refuses closing A-1 because it was already closed in a previous round.
    const repair2 = { ...observed, head: 'f'.repeat(40), tree: '9'.repeat(40), rules, intent: behaviorIntent, authorSessionId: 'author' };
    const nextRound = prepareCandidate(session, repair2, time + 2);
    expect(() => recordReport(nextRound, report({ reviewer: 'reviewer-i', tree: repair2.tree, closes: ['A-1'] }), time + 2)).toThrow('closes must name open material findings');

    // validateHistory enforces exact symmetry against tampered histories in both verdict() and admit().
    for (const tampered of [
      (() => {
        const copy = structuredClone(nextRound);
        copy.history.push({ type: 'report', at: time + 2, report: { ...report({ reviewer: 'tamper-prev', tree: repair2.tree, closes: ['A-1'] }), at: time + 2 } });
        return { state: copy, cand: repair2 };
      })(),
      (() => {
        const copy = structuredClone(session);
        copy.history.push({ type: 'report', at: time + 1, report: { ...report({ reviewer: 'tamper-nonmat', tree: repair1.tree, closes: ['N-1'] }), at: time + 1 } });
        return { state: copy, cand: repair1 };
      })(),
      (() => {
        const copy = structuredClone(session);
        copy.history.push({ type: 'report', at: time + 1, report: { ...report({ reviewer: 'tamper-dup', tree: repair1.tree, closes: ['A-1', 'A-1'] }), at: time + 1 } });
        return { state: copy, cand: repair1 };
      })(),
      (() => {
        const copy = structuredClone(session);
        copy.history.push({
          type: 'report', at: time + 1,
          report: { ...report({ reviewer: 'tamper-self', tree: repair1.tree, findings: [{ id: 'S-1', summary: 'self opened', material: true }], closes: ['S-1'] }), at: time + 1 },
        });
        return { state: copy, cand: repair1 };
      })(),
      (() => {
        const copy = structuredClone(beforeClosure);
        copy.history.push({
          type: 'report', at: time + 1,
          report: { ...report({ reviewer: 'tamper-reemit-open', tree: repair1.tree, findings: [{ id: 'A-1', summary: 'missing invariant check', material: true }], closes: ['A-1'] }), at: time + 1 },
        });
        return { state: copy, cand: repair1 };
      })(),
      (() => {
        const copy = structuredClone(session);
        copy.history.push({
          type: 'report', at: time + 1,
          report: { ...report({ reviewer: 'tamper-reemit-closed', tree: repair1.tree, findings: [{ id: 'A-1', summary: 'missing invariant check', material: true }], closes: ['A-1'] }), at: time + 1 },
        });
        return { state: copy, cand: repair1 };
      })(),
      (() => {
        const copy = structuredClone(sameRound);
        copy.history.push({ type: 'report', at: time + 1, report: { ...report({ reviewer: 'tamper-same-round-dup', tree: repair1.tree, closes: ['G-1'] }), at: time + 1 } });
        return { state: copy, cand: repair1 };
      })(),
    ]) {
      expect(verdict(tampered.state, tampered.cand, time + 2)).toMatchObject({ ok: false, code: 'invalid', reason: 'invalid: invalid historical finding closure' });
      const tamperedReceipt = {
        version: 3, pr: 12, base: tampered.cand.base, head: tampered.cand.head, tree: tampered.cand.tree,
        risk: 'behavior', verdict: 'PASS', expires: time + 86400000,
        sessionDigest: digest(tampered.state), session: tampered.state,
      };
      expect(admit({ receipt: tamperedReceipt, observed: { ...tampered.cand, pr: 12, baseValid: true }, now: time + 2 })).toEqual({
        ok: false, code: 'invalid', reason: 'invalid: invalid: invalid historical finding closure',
      });
    }
  });
  it('offers progress only on a complete, shrinking, distinct full review', () => {
    const first = { ...observed, rules: { version: 3 }, intent: { ...intent, risk: 'behavior' }, authorSessionId: 'author' };
    const fail = (id: string, tree: string, closes: string[] = [], summary = id) => report({
      reviewer: id, tree, verdict: 'FAIL', findings: [{ id, material: true, summary }], closes,
    });
    let session = recordReport(prepare(first), fail('A', first.tree), time);
    const second = { ...first, head: '2'.repeat(40), tree: '3'.repeat(40) };
    session = prepareCandidate(session, second, time);
    for (const id of ['B', 'C']) session = recordReport(session, fail(id, second.tree), time);
    const grouped = recordRegroup(session, 'Address carried gaps', time);
    const third = { ...first, head: '4'.repeat(40), tree: '5'.repeat(40) };
    const start = prepareCandidate(grouped, third, time);
    const partial = recordReport(start, fail('D', third.tree, ['A', 'B', 'C']), time);
    const eligible = recordReport(partial, fail('E', third.tree), time);
    expect(explainSession(eligible, third, time)).toMatchObject({
      campaignAdvisory: { progressEligible: true, stopRepairs: true }, nextAction: expect.stringContaining('--progress'),
    });
    expect(verdict(eligible, third, time).ok).toBe(false);
    expect(explainSession(eligible, second, time).campaignAdvisory.progressEligible).toBeUndefined();
    const fourth = { ...third, head: 'a'.repeat(40), tree: 'b'.repeat(40) };
    const successor = (ruling: typeof eligible) => {
      const prepared = prepareCandidate(ruling, fourth, time);
      const one = recordReport(prepared, fail('F', fourth.tree, ['D', 'E']), time);
      return recordReport(one, { ...fail('F', fourth.tree), reviewer: 'second independent' }, time);
    };
    const ordinary = recordRegroup(eligible, 'Scoped repair', time, 'owner-1');
    expect(explainSession(successor(ordinary), fourth, time).campaignAdvisory.progressBlocker).toContain('No conditional');
    expect(() => recordRegroup(ordinary, 'Reuse', time, 'owner-1', false, true)).toThrow('fresh decision');
    expect(() => recordRegroup(eligible, 'Missing', time, undefined, false, true)).toThrow('fresh decision');
    const conditional = recordRegroup(eligible, 'Scoped repair', time, 'owner-2', false, true);
    const movedBase = { ...fourth, base: '6'.repeat(40) };
    const rebased = prepareCandidate(conditional, movedBase, time, true);
    const checked = recordReport(recordReport(rebased, fail('F', fourth.tree, ['D', 'E']), time),
      report({ reviewer: 'other', tree: fourth.tree }), time);
    expect(explainSession(checked, movedBase, time).nextAction).toContain('approved landed dependency');
    const shrunk = successor(conditional);
    expect(explainSession(shrunk, fourth, time).campaignAdvisory.progressEligible).toBe(true);
    expect(verdict(shrunk, fourth, time).ok).toBe(false);
    const spent = recordRegroup(shrunk, 'New gap', time, undefined, true);
    const fifth = { ...fourth, head: 'c'.repeat(40), tree: 'd'.repeat(40) };
    const late = recordReport(prepareCandidate(spent, fifth, time), fail('G', fifth.tree, ['F']), time);
    expect(explainSession(late, fifth, time).nextAction).toContain('Finish assigned reviews first');
    const done = recordReport(late, report({ reviewer: 'other', tree: fifth.tree }), time);
    expect(explainSession(done, fifth, time).campaignAdvisory.progressBlocker).toContain('spent');
    expect(explainSession(done, fifth, time).campaignAdvisory.rethinkEligible).toBeUndefined();
    const flat = recordReport(shrunk, fail('H', fourth.tree), time);
    expect(explainSession(flat, fourth, time).campaignAdvisory.rethinkEligible).toBeUndefined();
    const unauthorized = recordRegroup(flat, 'Changed strategy', time, undefined, true, false, { rethink: 'new parser' });
    expect(explainSession(unauthorized, fourth, time).campaignAdvisory.regroupReady).toBe(false);
    const pending = recordRegroup(eligible, 'Distinct pre-existing gap', time, undefined, true);
    // A plain 3 → 2 → 1 chain earns one more full review, never a PASS.
    const shrinking = successor(pending);
    expect(explainSession(shrinking, fourth, time).campaignAdvisory).toMatchObject({
      progressEligible: true, stopRepairs: true,
    });
    const renewed = recordRegroup(shrinking, 'Last independent gap', time, undefined, true);
    expect(explainSession(renewed, fourth, time).campaignAdvisory.regroupReady).toBe(true);
    const final = prepareCandidate(renewed, fifth, time);
    expect(verdict(final, fifth, time).ok).toBe(false);
    const one = recordReport(final, report({ tree: fifth.tree, closes: ['F'] }), time);
    expect(verdict(one, fifth, time).ok).toBe(false);
    const both = recordReport(one, report({ tree: fifth.tree, reviewer: 'second independent' }), time);
    expect(verdict(both, fifth, time).ok).toBe(true);
    const oneShot = recordRegroup(session, 'One conditional repair', time, 'limited', false, true);
    const limited = { ...pending, history: [...oneShot.history, ...pending.history.slice(grouped.history.length)] };
    expect(explainSession(successor(limited), fourth, time).campaignAdvisory.progressBlocker).toContain('spent');
    // Even a shrinking full panel cannot revive an invalid historical transition.
    const malformed = structuredClone(pending);
    malformed.history.find(event => event.type === 'regroup').progress = null;
    expect(explainSession(successor(malformed), fourth, time).campaignAdvisory.progressEligible).toBeUndefined();
    const interrupted = recordReport(pending, report({ reviewer: 'late', tree: third.tree }), time);
    const replay = explainSession(successor(interrupted), fourth, time);
    expect(replay.campaignAdvisory.stopRepairs).toBe(true);
    expect(replay.campaignAdvisory.progressEligible).toBeUndefined();
    for (const base of [third.base, '6'.repeat(40)]) {
      const moved = { ...third, head: '7'.repeat(40), tree: '8'.repeat(40), base };
      const { status, nextAction } = explainSession(pending, moved, time);
      expect(status).toBe('stale');
      expect(nextAction).not.toContain('--new');
      expect(nextAction).toContain('same base');
      expect(nextAction).toContain('--decision');
    }
    const carried = recordReport(start, fail('D', third.tree, ['A', 'B']), time);
    const pass = report({ reviewer: 'other', tree: third.tree });
    for (const refused of [
      partial, recordReport(carried, pass, time),
      recordReport(partial, fail('renamed', third.tree, [], '  a '), time),
      recordReport(eligible, fail('F', third.tree), time),
      recordReport(partial, { ...pass, ordinary: true }, time),
    ]) expect(explainSession(refused, third, time).campaignAdvisory.progressEligible).toBeUndefined();
  });

  it('requires a full PASS even for a progress successor with a zero prose floor', () => {
    const first = { ...observed, changedPaths: ['README.md'], rules: { version: 3 },
      intent: { ...intent, risk: 'prose' }, authorSessionId: 'author' };
    const fail = (id: string, tree: string, closes: string[] = []) => report({
      reviewer: id, tree, verdict: 'FAIL', findings: [{ id, material: true, summary: id }], closes,
    });
    let session = recordReport(prepare(first), fail('A', first.tree), time);
    const second = { ...first, head: '2'.repeat(40), tree: '3'.repeat(40) };
    session = recordReport(prepareCandidate(session, second, time), fail('B', second.tree), time);
    session = recordRegroup(session, 'Address A and B', time);
    const third = { ...first, head: '4'.repeat(40), tree: '5'.repeat(40) };
    session = recordReport(prepareCandidate(session, third, time), fail('C', third.tree, ['A', 'B']), time);
    expect(explainSession(session, third, time).campaignAdvisory.progressEligible).toBe(true);
    session = recordRegroup(session, 'Independent existing gap', time, undefined, true);
    const last = { ...first, head: '6'.repeat(40), tree: '7'.repeat(40) };
    session = prepareCandidate(session, last, time);
    expect(candidateFloor(last, 'prose')).toBe(0);
    const invalid = recordReport(session, report({ reviewer: 'bad', tree: last.tree, ordinary: 'true', closes: ['C'] }), time);
    expect(explainSession(invalid, last, time).status).toBe('invalid');
    const restarted = prepareCandidate(invalid, last, time, true);
    expect(verdict(restarted, last, time).ok).toBe(false);
    expect(explainSession(restarted, last, time).requirements.floor).toBe(1);
    session = recordReport(session, report({ reviewer: 'delta', tree: last.tree, ordinary: true, closes: ['C'] }), time);
    expect(verdict(session, last, time).ok).toBe(false);
    session = recordReport(session, report({ reviewer: 'full', tree: last.tree, closes: ['C'] }), time);
    expect(verdict(session, last, time).ok).toBe(true);
  });

  it('counts failed heads once, retains superseded failures and escalates after regroup', () => {
    const rules = { version: 3 };
    const first = { ...observed, rules, intent: { ...intent, risk: 'behavior' }, authorSessionId: 'author' };
    const fail = (id: string, tree = first.tree) => report({
      reviewer: id, tree, verdict: 'FAIL', findings: [{ id, material: true, summary: id }],
    });
    let session = recordReport(prepare(first), fail('A'), time);
    session = recordReport(session, fail('B'), time);
    session = recordReport(prepareCandidate(session, first, time, true), fail('C'), time);
    expect(explainSession(session, first, time)).toMatchObject({
      campaignAdvisory: { failedCandidates: 1, stopRepairs: false },
      nextAction: expect.stringContaining('Resolve open findings together: A, B, C'),
    });
    const second = { ...first, head: '2'.repeat(40), tree: '3'.repeat(40) };
    session = recordReport(prepareCandidate(session, second, time), fail('D', second.tree), time);
    expect(explainSession(session, second, time)).toMatchObject({
      requirements: { missingReports: 2 }, campaignAdvisory: { failedCandidates: 2, stopRepairs: true },
    });
    expect(explainSession(session, first, time).nextAction).toContain('Stop automatic repairs');
    session = recordRegroup(session, 'Different approach', time);
    expect(explainSession(session, second, time)).toMatchObject({
      campaignAdvisory: { failedCandidates: 0, panelPending: true, regroupReady: false, stopRepairs: true },
      nextAction: expect.stringContaining('Regroup already recorded'),
    });
    const unchanged = prepareCandidate(session, second, time);
    expect(unchanged.history).toEqual(session.history);
    const sameHead = recordReport(unchanged, fail('E', second.tree), time);
    expect(explainSession(sameHead, second, time)).toMatchObject({
      campaignAdvisory: { failedCandidates: 0, regroupReady: true, materialAfterRegroup: false, stopRepairs: false },
      openFindings: expect.arrayContaining([expect.objectContaining({ id: 'E' })]),
    });
    const third = { ...first, head: '4'.repeat(40), tree: '5'.repeat(40) };
    session = prepareCandidate(sameHead, third, time);
    expect(explainSession(session, third, time).campaignAdvisory).toMatchObject({ awaitingReview: true, stopRepairs: true });
    session = recordReport(session, fail('E', third.tree), time);
    expect(explainSession(session, third, time).campaignAdvisory).toMatchObject({
      failedCandidates: 1, materialAfterRegroup: true, stopRepairs: true,
    });
    const ruled = recordRegroup(session, 'Owner-directed fix', time, 'ruling-1');
    expect(() => recordRegroup(ruled, 'Again', time, ' ruling-1 ')).toThrow('fresh decision reference');
    expect(explainSession(session, third, time).nextAction).toContain('accountable human');
  });

  it('keeps the failed-head count when a saved PASS has invalid scope', () => {
    const first = { ...observed, rules: { version: 3 }, intent: { ...intent, risk: 'behavior' }, authorSessionId: 'author' };
    const second = { ...first, head: '2'.repeat(40), tree: '3'.repeat(40) };
    const fail = (id: string, tree: string) => report({ verdict: 'FAIL', tree, findings: [{ id, material: true, summary: id }] });
    const badScope = (tree: string) => report({ reviewer: 'bad-scope', tree, ordinary: 'true' });
    let session = recordReport(prepare(first), fail('F1', first.tree), time);
    expect(explainSession(recordReport(session, badScope(first.tree), time), first, time)).toMatchObject({
      status: 'invalid', campaignAdvisory: { stopRepairs: false }, nextAction: expect.stringContaining('prepare --new'),
    });
    session = recordReport(prepareCandidate(session, second, time), fail('F2', second.tree), time);
    session = recordReport(session, badScope(second.tree), time);
    expect(explainSession(session, second, time)).toMatchObject({
      status: 'invalid', reason: expect.stringContaining('review scope'),
      campaignAdvisory: { failedCandidates: 2, stopRepairs: true }, nextAction: expect.stringContaining('Stop automatic repairs'),
    });
  });

  describe('unified report scope classification and delta-panel recovery', () => {
    it('classifies full, delta, disallowed-delta, and invalid reports uniformly', () => {
      const cand = { tree: 'a'.repeat(40) };
      const valid = { cold: true, tree: cand.tree, verdict: 'PASS' };
      expect(classifyReportScope(valid, cand)).toBe('full');
      expect(classifyReportScope({ ...valid, ordinary: false }, cand)).toBe('full');
      expect(classifyReportScope({ ...valid, ordinary: true }, cand, { ordinaryAllowed: false })).toBe('disallowed-delta');
      expect(classifyReportScope({ ...valid, ordinary: true, delta: 'd'.repeat(64) }, cand, { ordinaryAllowed: true, deltaDigest: 'd'.repeat(64) })).toBe('delta');
      expect(classifyReportScope({ ...valid, ordinary: true, delta: 'wrong' }, cand, { ordinaryAllowed: true, deltaDigest: 'd'.repeat(64) })).toBe('invalid');
      expect(classifyReportScope({ ...valid, ordinary: 'true' }, cand, { ordinaryAllowed: true, deltaDigest: 'd'.repeat(64) })).toBe('invalid');
      expect(classifyReportScope({ ...valid, cold: false }, cand)).toBe('invalid');
    });

    const setupFloor2Delta = (firstType: 'full' | 'delta') => {
      const rules = { version: 3 };
      const anchor = { ...observed, changedPaths: ['config/settings.json'], rules, intent: { ...intent, risk: 'behavior' }, authorSessionId: 'author' };
      let session = recordReport(prepare(anchor), report({
        reviewer: 'a1', tree: anchor.tree, verdict: 'FAIL', findings: [{ id: 'B1', summary: 'base bug', material: true }],
      }), time);
      session = recordReport(session, report({ reviewer: 'a2', tree: anchor.tree, verdict: 'FAIL' }), time + 1);
      const deltaDigest = 'd'.repeat(64);
      const candidate = {
        ...anchor,
        head: '2'.repeat(40),
        tree: '3'.repeat(40),
        coverage: {
          kind: 'repair',
          previous: digest(session.history),
          from: { base: anchor.base, head: anchor.head, tree: anchor.tree },
          delta: deltaDigest,
          proof: { paths: ['source.txt'], modeChanged: false },
        },
      };
      session = prepareCandidate(session, candidate, time + 2);
      const firstReport = firstType === 'full'
        ? report({ reviewer: 'r1', tree: candidate.tree, verdict: 'FAIL', findings: [{ id: 'B2', summary: 'still broken', material: true }], closes: ['B1'] })
        : report({ reviewer: 'r1', tree: candidate.tree, verdict: 'FAIL', ordinary: true, delta: deltaDigest, findings: [{ id: 'B2', summary: 'still broken', material: true }], closes: ['B1'] });
      session = recordReport(session, firstReport, time + 3);
      session = recordRegroup(session, 'Try a different approach', time + 4, 'ruling-1');
      return { session, candidate, deltaDigest };
    };

    const variantCases = [
      { firstType: 'full' as const, secondKind: 'missing', expectReady: false, expectStatus: 'needs_agent_review', expectFull: 0 },
      { firstType: 'full' as const, secondKind: 'validFullPass', expectReady: true, expectStatus: 'needs_agent_review', expectFull: 2 },
      { firstType: 'full' as const, secondKind: 'validFullFail', expectReady: true, expectStatus: 'needs_agent_review', expectFull: 2 },
      { firstType: 'full' as const, secondKind: 'validDelta', expectReady: false, expectStatus: 'needs_agent_review', expectFull: 0 },
      { firstType: 'full' as const, secondKind: 'wrongDigest', expectReady: false, expectStatus: 'invalid', expectFull: 0 },
      { firstType: 'full' as const, secondKind: 'missingDigest', expectReady: false, expectStatus: 'invalid', expectFull: 0 },
      { firstType: 'full' as const, secondKind: 'badTypeString', expectReady: false, expectStatus: 'invalid', expectFull: 0 },
      { firstType: 'full' as const, secondKind: 'badTypeNum', expectReady: false, expectStatus: 'invalid', expectFull: 0 },
      { firstType: 'delta' as const, secondKind: 'missing', expectReady: false, expectStatus: 'needs_agent_review', expectFull: 0 },
      { firstType: 'delta' as const, secondKind: 'validFullPass', expectReady: true, expectStatus: 'needs_agent_review', expectFull: 0 },
      { firstType: 'delta' as const, secondKind: 'validDelta', expectReady: true, expectStatus: 'needs_agent_review', expectFull: 0 },
      { firstType: 'delta' as const, secondKind: 'wrongDigest', expectReady: false, expectStatus: 'invalid', expectFull: 0 },
      { firstType: 'delta' as const, secondKind: 'missingDigest', expectReady: false, expectStatus: 'invalid', expectFull: 0 },
      { firstType: 'delta' as const, secondKind: 'badTypeString', expectReady: false, expectStatus: 'invalid', expectFull: 0 },
      { firstType: 'delta' as const, secondKind: 'badTypeNull', expectReady: false, expectStatus: 'invalid', expectFull: 0 },
    ];

    it.each(variantCases)(
      'handles $firstType FAIL followed by $secondKind on floor 2 without premature resume',
      ({ firstType, secondKind, expectReady, expectStatus, expectFull }) => {
        const { session: base, candidate, deltaDigest } = setupFloor2Delta(firstType);
        let session = base;
        if (secondKind !== 'missing') {
          const extra =
            secondKind === 'validFullPass' ? { ordinary: false } :
              secondKind === 'validFullFail' ? { verdict: 'FAIL', ordinary: false } :
                secondKind === 'validDelta' ? { ordinary: true, delta: deltaDigest } :
                  secondKind === 'wrongDigest' ? { ordinary: true, delta: 'wrong' } :
                    secondKind === 'missingDigest' ? { ordinary: true } :
                      secondKind === 'badTypeString' ? { ordinary: 'true' } :
                        secondKind === 'badTypeNum' ? { ordinary: 1 } :
                          { ordinary: null };
          session = recordReport(session, report({ reviewer: 'r2', tree: candidate.tree, ...extra }), time + 5);
        }
        const explained = explainSession(session, candidate, time + 6);
        expect(explained.status).toBe(expectStatus);
        expect(explained.campaignAdvisory.regroupReady).toBe(expectReady);
        expect(explained.campaignAdvisory.stopRepairs).toBe(!expectReady);
        expect(fullReviewReports(session)?.length ?? 0).toBe(expectFull);
        expect(verdict(session, candidate, time + 6).ok).toBe(false);

        if (!expectReady && secondKind !== 'missing') {
          // Recover with a fresh independent reviewer without altering prior recorded reports or auto-PASSing.
          expect(() => recordReport(session, report({ reviewer: 'r2', tree: candidate.tree, ordinary: true, delta: deltaDigest }), time + 7))
            .toThrow('already used in this round');
          const recoveryVote = firstType === 'full'
            ? report({ reviewer: 'r3', tree: candidate.tree, ordinary: false })
            : report({ reviewer: 'r3', tree: candidate.tree, ordinary: true, delta: deltaDigest });
          const recovered = recordReport(session, recoveryVote, time + 7);
          const after = explainSession(recovered, candidate, time + 8);
          expect(after.campaignAdvisory.regroupReady).toBe(true);
          expect(after.campaignAdvisory.stopRepairs).toBe(false);
          expect(verdict(recovered, candidate, time + 8).ok).toBe(false);
        }
      },
    );

    it('supports reversed order and late vote while preserving floor 1/2 thresholds', () => {
      const { session: base, candidate, deltaDigest } = setupFloor2Delta('delta');
      const withBad = recordReport(base, report({ reviewer: 'r2', tree: candidate.tree, ordinary: 'true' }), time + 5);
      expect(explainSession(withBad, candidate, time + 6).campaignAdvisory).toMatchObject({ regroupReady: false, stopRepairs: true });
      const withValidDelta = recordReport(withBad, report({ reviewer: 'r3', tree: candidate.tree, ordinary: true, delta: deltaDigest }), time + 7);
      expect(explainSession(withValidDelta, candidate, time + 8).campaignAdvisory).toMatchObject({ regroupReady: true, stopRepairs: false });

      // Floor 1 delta FAIL followed by malformed PASS holds until valid PASS, and reversed order (invalid PASS before FAIL) also holds.
      const r1Base = { ...observed, rules: { version: 3 }, intent: { ...intent, risk: 'routine' }, authorSessionId: 'author' };
      let s1 = recordReport(prepare(r1Base), report({ reviewer: 'b1', tree: r1Base.tree, verdict: 'FAIL', findings: [{ id: 'R1', summary: 'r1', material: true }] }), time);
      const delta1 = 'e'.repeat(64);
      const c1 = {
        ...r1Base,
        head: '5'.repeat(40),
        tree: '6'.repeat(40),
        coverage: { kind: 'repair', previous: digest(s1.history), from: { base: r1Base.base, head: r1Base.head, tree: r1Base.tree }, delta: delta1, proof: { paths: ['source.txt'], modeChanged: false } },
      };
      s1 = prepareCandidate(s1, c1, time + 1);
      const invalidFirst = recordReport(s1, report({ reviewer: 'bad', tree: c1.tree, ordinary: 'true', closes: ['R1'] }), time + 2);
      expect(explainSession(invalidFirst, c1, time + 3).status).toBe('invalid');
      const lateFail = recordReport(invalidFirst, report({ reviewer: 'f1', tree: c1.tree, verdict: 'FAIL', ordinary: true, delta: delta1, findings: [{ id: 'R2', summary: 'late fail', material: true }] }), time + 4);
      expect(explainSession(lateFail, c1, time + 5)).toMatchObject({
        status: 'invalid',
        requirements: { floor: 1 },
        openFindings: [expect.objectContaining({ id: 'R2' })],
      });
    });

    it('rejects malformed first FAIL without losing findings, consumes reviewer ID, and prevents zero-floor auto-PASS', () => {
      const rules = { version: 3 };
      const proseCandidate = { ...observed, changedPaths: ['README.md'], rules, intent: { ...intent, risk: 'prose' }, authorSessionId: 'author' };
      const p0 = prepare(proseCandidate);
      const badFirstFail = recordReport(p0, report({
        reviewer: 'bad-fail',
        tree: proseCandidate.tree,
        verdict: 'FAIL',
        ordinary: 'true',
        findings: [{ id: 'PF-1', summary: 'broken doc link', material: true }],
      }), time + 1);
      const badWithoutFindings = recordReport(p0, report({
        reviewer: 'bad-fail-empty',
        tree: proseCandidate.tree,
        verdict: 'FAIL',
        ordinary: 'true',
        findings: [],
      }), time + 1);
      expect(verdict(badWithoutFindings, proseCandidate, time + 2).ok).toBe(false);
      expect(explainSession(badWithoutFindings, proseCandidate, time + 2)).toMatchObject({
        status: 'needs_agent_review',
        requirements: { floor: 1, acceptedReports: 0, missingReports: 1 },
      });
      expect(explainSession(badFirstFail, proseCandidate, time + 2)).toMatchObject({
        status: 'needs_agent_review',
        openFindings: [expect.objectContaining({ id: 'PF-1' })],
        requirements: { floor: 1, acceptedReports: 0, missingReports: 1 },
      });
      // Disallowed delta closure on zero-floor round cannot auto-PASS with zero accepted reports (S6).
      const closedByDisallowed = recordReport(badFirstFail, report({
        reviewer: 'disallowed-delta',
        tree: proseCandidate.tree,
        verdict: 'PASS',
        ordinary: true,
        closes: ['PF-1'],
      }), time + 3);
      expect(verdict(closedByDisallowed, proseCandidate, time + 4).ok).toBe(false);
      expect(explainSession(closedByDisallowed, proseCandidate, time + 4)).toMatchObject({
        status: 'needs_agent_review',
        openFindings: [],
        requirements: { floor: 1, acceptedReports: 0, missingReports: 1 },
      });
      expect(() => recordReport(closedByDisallowed, report({ reviewer: 'bad-fail', tree: proseCandidate.tree }), time + 5))
        .toThrow('already used in this round');
      const validPass = recordReport(closedByDisallowed, report({ reviewer: 'fresh-full', tree: proseCandidate.tree }), time + 5);
      expect(verdict(validPass, proseCandidate, time + 6).ok).toBe(true);
    });

    it('excludes malformed reports from v3 computeRegroupAdvisory, cumulativeRepairPrefix, and progressBlocker', () => {
      const rules = { version: 3 };
      const c1 = { ...observed, rules, intent: { ...intent, risk: 'behavior' }, authorSessionId: 'author' };
      let s = recordReport(prepare(c1), report({ reviewer: 'r1', tree: c1.tree, verdict: 'FAIL', ordinary: 'true', findings: [{ id: 'M1', summary: 'm1', material: true }] }), time);
      // Cycle 1 had only a malformed FAIL (0 valid failedReports), cycle 2 has 1 valid FAIL -> nonConvergingCycles must be 1 (not 2) and triggered false.
      const c2 = { ...c1, head: '2'.repeat(40), tree: '3'.repeat(40) };
      s = recordReport(prepareCandidate(s, c2, time + 2), report({ reviewer: 'r3', tree: c2.tree, verdict: 'FAIL', findings: [{ id: 'M2', summary: 'm2', material: true }] }), time + 3);
      s = recordReport(s, report({ reviewer: 'r4', tree: c2.tree, verdict: 'FAIL', ordinary: 'true' }), time + 4);
      expect(computeRegroupAdvisory(s, undefined, { supersedeTrailing: true })).toMatchObject({ triggered: false, nonConvergingCycles: 1 });
      // Complete round 2 cleanly with a second valid full FAIL -> cumulative/progress checks reject mixed/malformed round.
      const sValid2 = recordReport(s, report({ reviewer: 'r5', tree: c2.tree, verdict: 'FAIL' }), time + 5);
      expect(fullReviewReports(sValid2)).toHaveLength(2);

      // Malformed delta report on repair candidate blocks cumulativeRepairPrefix even when a valid delta FAIL exists.
      const anchor = recordReport(recordReport(prepare(c1), report({ reviewer: 'a1', tree: c1.tree, verdict: 'FAIL', findings: [{ id: 'K1', summary: 'k1', material: true }] }), time),
        report({ reviewer: 'a2', tree: c1.tree, verdict: 'FAIL' }), time + 1);
      const cDelta = {
        ...c1,
        head: '8'.repeat(40),
        tree: '9'.repeat(40),
        coverage: { kind: 'repair', previous: digest(anchor.history), from: { base: c1.base, head: c1.head, tree: c1.tree }, delta: 'f'.repeat(64), proof: { paths: ['source.txt'], modeChanged: false } },
      };
      const withValidAndBad = recordReport(
        recordReport(prepareCandidate(anchor, cDelta, time + 2), report({ reviewer: 'd1', tree: cDelta.tree, verdict: 'FAIL', ordinary: true, delta: 'f'.repeat(64) }), time + 3),
        report({ reviewer: 'd2', tree: cDelta.tree, verdict: 'FAIL', ordinary: 'true' }),
        time + 4,
      );
      expect(cumulativeRepairPrefix(withValidAndBad)).toBeUndefined();
    });

    it.each([
      ['bad-fail-full-pass-regroup-bad-pass', ['badFail', 'fullPass', 'regroup', 'badScopePass']],
      ['bad-scope-pass-full-pass-bad-fail-regroup', ['wrongDeltaPass', 'fullPass', 'badFail', 'regroup']],
    ] as const)('retains upgraded full floor 2 when a malformed PASS arrives (%s)', (_name, sequence) => {
      const rules = { version: 3 };
      const anchor = { ...observed, changedPaths: ['config/settings.json', 'source.txt'], rules, intent: { ...intent, risk: 'routine' }, authorSessionId: 'author' };
      let session = recordReport(prepare(anchor), report({ reviewer: 'a1', tree: anchor.tree }), time);
      session = recordReport(session, report({ reviewer: 'a2', tree: anchor.tree }), time + 1);
      const deltaDigest = 'a'.repeat(64);
      const repair = {
        ...anchor,
        changedPaths: ['config/settings.json', 'source.txt'],
        head: '2'.repeat(40),
        tree: '3'.repeat(40),
        coverage: {
          kind: 'repair',
          previous: digest(session.history),
          from: { base: anchor.base, head: anchor.head, tree: anchor.tree },
          delta: deltaDigest,
          proof: { paths: ['source.txt'], modeChanged: false },
        },
      };
      session = prepareCandidate(session, repair, time + 2);
      const events: Record<string, (at: number) => void> = {
        badFail: at => {
          session = recordReport(session, report({ reviewer: 'r-bad-fail', tree: repair.tree, verdict: 'FAIL', ordinary: 'true', findings: [{ id: 'MF-1', summary: 'bad fail', material: true }] }), at);
        },
        fullPass: at => {
          session = recordReport(session, report({ reviewer: 'r-full-pass', tree: repair.tree }), at);
        },
        regroup: at => {
          session = recordRegroup(session, 'Ruling for repair', at, 'ruling-floor-2');
        },
        badScopePass: at => {
          session = recordReport(session, report({ reviewer: 'r-bad-pass', tree: repair.tree, ordinary: 'true' }), at);
        },
        wrongDeltaPass: at => {
          session = recordReport(session, report({ reviewer: 'r-wrong-delta', tree: repair.tree, ordinary: true, delta: 'wrong' }), at);
        },
      };
      let at = time + 2;
      for (const step of sequence) events[step](++at);
      expect(explainSession(session, repair, ++at)).toMatchObject({
        status: 'invalid',
        requirements: { floor: 2, scope: 'full' },
        campaignAdvisory: { panelPending: true, regroupReady: false, stopRepairs: true },
      });
      // Completing with a second valid full vote unlocks regroupReady while keeping status invalid for the malformed PASS.
      session = recordReport(session, report({ reviewer: 'r-full-2', tree: repair.tree }), ++at);
      expect(explainSession(session, repair, ++at)).toMatchObject({
        status: 'invalid',
        requirements: { floor: 2, scope: 'full' },
        campaignAdvisory: { regroupReady: true, stopRepairs: false },
      });
      expect(verdict(session, repair, at).ok).toBe(false);
    });
  });

  it.each([false, true])('retains a carried failure until qualification (closure first=%s)', closureFirst => {
    const first = { ...observed, rules: { version: 3 }, intent: { ...intent, risk: 'behavior' }, authorSessionId: 'author' };
    let session = recordReport(prepare(first), report({
      verdict: 'FAIL', findings: [{ id: 'F1', summary: 'carried defect', material: true }],
    }), time);
    session = recordRegroup(session, 'Different approach', time);
    const successor = { ...first, head: '2'.repeat(40), tree: '3'.repeat(40) };
    session = prepareCandidate(session, successor, time);
    const fail = report({ tree: successor.tree, verdict: 'FAIL' });
    const closure = report({ reviewer: 'closure', tree: successor.tree, closes: ['F1'] });
    for (const vote of closureFirst ? [closure, fail] : [fail, closure]) session = recordReport(session, vote, time);
    expect(explainSession(session, successor, time)).toMatchObject({
      requirements: { missingReports: 1 }, openFindings: [],
      campaignAdvisory: { materialAfterRegroup: true, awaitingReview: false, stopRepairs: true },
      nextAction: expect.stringContaining('accountable human'),
    });
    const later = { ...first, head: '4'.repeat(40), tree: '5'.repeat(40) };
    const legacy = recordRegroup(session, 'Old CLI allowed summary alone', time);
    for (const prior of [session, legacy]) {
      const earlyMove = prepareCandidate(prior, later, time, true);
      expect(explainSession(earlyMove, later, time)).toMatchObject({
        openFindings: [], campaignAdvisory: { materialAfterRegroup: true, awaitingReview: false, stopRepairs: true },
      });
    }
    session = recordReport(session, report({ reviewer: 'approval', tree: successor.tree }), time);
    expect(verdict(session, successor, time).ok).toBe(true);
    expect(explainSession(session, successor, time).campaignAdvisory).toMatchObject({ materialAfterRegroup: false, stopRepairs: false });
    const qualified = recordRegroup(session, 'Regroup after qualification', time);
    expect(explainSession(qualified, successor, time).campaignAdvisory).toMatchObject({ failedCandidates: 0, stopRepairs: false });
    session = recordReport(prepareCandidate(session, later, time), report({
      tree: later.tree, verdict: 'FAIL', findings: [{ id: 'Z', summary: 'unrelated', material: true }],
    }), time);
    expect(explainSession(session, later, time)).toMatchObject({
      campaignAdvisory: { failedCandidates: 2, materialAfterRegroup: false, stopRepairs: true },
      nextAction: expect.stringContaining('campaign boundaries'),
    });
  });

  it.each([false, true])('tracks carried material findings until a cold PASS confirms deferral (regroup=%s)', regroup => {
    const first = { ...observed, rules: { version: 3 }, intent, authorSessionId: 'author' };
    let session = recordReport(prepare(first), report({
      verdict: 'FAIL', findings: [{ id: 'F1', summary: 'still open', material: true }],
    }), time);
    if (regroup) session = recordRegroup(session, 'Different approach', time);
    const second = { ...first, head: '2'.repeat(40), tree: '3'.repeat(40) };
    session = recordReport(prepareCandidate(session, second, time), report({ tree: second.tree, verdict: 'FAIL' }), time);
    const stalled = explainSession(session, second, time);
    expect(stalled.campaignAdvisory).toMatchObject({ materialAfterRegroup: regroup, stopRepairs: true });
    if (regroup) expect(stalled.nextAction).toContain('accountable human');

    session = deferFinding(session, { findingId: 'F1', target: '#123', decision: 'CM-155', reason: 'follow-up' }, time);
    const third = { ...first, head: '4'.repeat(40), tree: '5'.repeat(40) };
    for (const pending of [session, prepareCandidate(session, third, time)]) {
      expect(explainSession(pending, pending.candidate, time)).toMatchObject({
        campaignAdvisory: { materialAfterRegroup: regroup, stopRepairs: true }, nextAction: expect.stringMatching(/acceptsDefer.*F1/u),
      });
    }
    const confirmed = recordReport(session, report({ reviewer: 'cold', tree: second.tree, acceptsDefer: ['F1'] }), time);
    expect(explainSession(confirmed, second, time)).toMatchObject({
      status: 'verify_required', campaignAdvisory: { stopRepairs: false }, nextAction: expect.stringContaining('verify'),
    });
  });

  it('checks campaign boundaries when intent changes after an intervening PASS', () => {
    const first = { ...observed, rules: { version: 3 }, intent, authorSessionId: 'author' };
    let session = recordReport(prepare(first), report({ verdict: 'FAIL' }), time);
    const second = { ...first, head: '2'.repeat(40), tree: '3'.repeat(40) };
    session = recordReport(prepareCandidate(session, second, time), report({ tree: second.tree }), time);
    const third = { ...first, head: '4'.repeat(40), tree: '5'.repeat(40), intent: { ...intent, criteria: 'New goal' } };
    session = recordReport(prepareCandidate(session, third, time, true), report({ tree: third.tree, verdict: 'FAIL' }), time);
    expect(explainSession(session, third, time)).toMatchObject({
      campaignAdvisory: { failedCandidates: 2, stopRepairs: true }, nextAction: expect.stringContaining('campaign boundaries'),
    });
  });

  it('surfaces advisory regroupAdvisory after two consecutive non-converging repair cycles without affecting verdict or admission', () => {
    const rules = { version: 3, base: '1'.repeat(64), head: '2'.repeat(64) };
    let session = prepare({ rules });
    expect(explainSession(session, session.candidate, time).regroupAdvisory).toEqual({
      triggered: false, nonConvergingCycles: 0, reason: null,
    });

    // Cycle 0: opens F1 (0 -> 1). Initial finding discovery is not a repair cycle.
    session = recordReport(session, report({
      reviewer: 'r0', verdict: 'FAIL',
      findings: [{ id: 'F1', summary: 'defect one', material: true }],
    }), time);
    expect(explainSession(session, session.candidate, time).regroupAdvisory).toEqual({
      triggered: false, nonConvergingCycles: 0, reason: null,
    });

    // Repair cycle 1: closes F1 and opens genuinely distinct F2 (1 -> 1, sameIdPersists=false, repeatedClosed=false) -> converging!
    const c1 = { ...observed, head: '1'.repeat(40), tree: '1'.repeat(40), rules, intent, authorSessionId: 'author' };
    session = prepareCandidate(session, c1, time + 1);
    session = recordReport(session, report({
      reviewer: 'r1', tree: c1.tree, verdict: 'FAIL',
      findings: [{ id: 'F2', summary: 'defect two', material: true }, { id: 'A1', summary: 'advice only', material: false }],
      closes: ['F1'],
    }), time + 1);
    expect(explainSession(session, c1, time + 1).regroupAdvisory).toEqual({
      triggered: false, nonConvergingCycles: 0, reason: null,
    });

    expect(explainSession(session, c1, time + 1)).toMatchObject({
      campaignAdvisory: { failedCandidates: 2, stopRepairs: true },
      nextAction: expect.stringContaining('Stop automatic repairs'),
    });

    const afterFix = { ...c1, head: 'd'.repeat(40), tree: 'd'.repeat(40) };
    const green = recordReport(prepareCandidate(session, afterFix, time + 2), report({
      reviewer: 'after-fix', tree: afterFix.tree, closes: ['F2'],
    }), time + 2);
    expect(explainSession(green, afterFix, time + 2)).toMatchObject({
      campaignAdvisory: { stopRepairs: false }, nextAction: expect.stringContaining('verify'),
    });

    // Repair cycle 2: leaves F2 open (1 -> 1, sameIdPersists=true) -> 1 non-converging cycle.
    const c2 = { ...observed, head: '2'.repeat(40), tree: '2'.repeat(40), rules, intent, authorSessionId: 'author' };
    session = prepareCandidate(session, c2, time + 2);
    session = recordReport(session, report({ reviewer: 'r2', tree: c2.tree, verdict: 'FAIL' }), time + 2);
    expect(explainSession(session, c2, time + 2).regroupAdvisory).toEqual({
      triggered: false, nonConvergingCycles: 1, reason: null,
    });

    // Repair cycle 3: leaves F2 open and opens F3 (1 -> 2) -> 2 consecutive non-converging cycles -> triggered!
    const c3 = { ...observed, head: '3'.repeat(40), tree: '3'.repeat(40), rules, intent, authorSessionId: 'author' };
    session = prepareCandidate(session, c3, time + 3);
    session = recordReport(session, report({
      reviewer: 'r3', tree: c3.tree, verdict: 'FAIL',
      findings: [{ id: 'F3', summary: 'defect three', material: true }],
    }), time + 3);
    expect(explainSession(session, c3, time + 3).regroupAdvisory).toEqual({
      triggered: true,
      nonConvergingCycles: 2,
      reason: '2 consecutive repair cycles did not reduce open material findings; regroup before editing further.',
    });

    // Preparing cycle 4 before reports arrive preserves the advisory from completed cycles.
    const c4 = { ...observed, head: '4'.repeat(40), tree: '4'.repeat(40), rules, intent, authorSessionId: 'author' };
    session = prepareCandidate(session, c4, time + 4);
    expect(explainSession(session, c4, time + 4).regroupAdvisory).toMatchObject({
      triggered: true, nonConvergingCycles: 2,
    });

    // Cycle 4 closes F2 (2 -> 1, strictly decreases) -> converging! Advisory resets.
    session = recordReport(session, report({ reviewer: 'r4', tree: c4.tree, verdict: 'FAIL', closes: ['F2'] }), time + 4);
    expect(explainSession(session, c4, time + 4).regroupAdvisory).toEqual({
      triggered: false, nonConvergingCycles: 0, reason: null,
    });

    // Cycle 5 closes F3 (1 -> 0) and passes -> verdict and admit succeed cleanly without advisory interference.
    const c5 = { ...observed, head: '5'.repeat(40), tree: '5'.repeat(40), rules, intent, authorSessionId: 'author' };
    session = prepareCandidate(session, c5, time + 5);
    session = recordReport(session, report({ reviewer: 'r5', tree: c5.tree, verdict: 'PASS', closes: ['F3'] }), time + 5);
    expect(explainSession(session, c5, time + 5).regroupAdvisory).toEqual({
      triggered: false, nonConvergingCycles: 0, reason: null,
    });
    expect(verdict(session, c5, time + 5)).toEqual({ ok: true, code: 'reviewed', reason: 'reviewed' });
    const summary = receiptSummary(session, 12, time + 5);
    expect(admit({ receipt: parseReceipt(receiptBody(summary)), observed: { ...c5, pr: 12, baseValid: true }, now: time + 5 })).toEqual({ ok: true, code: 'reviewed', reason: 'reviewed' });

    // Corrupted legacy findings keep regroupAdvisory and unconfirmedDefers null instead of throwing.
    const broken = passed();
    broken.history.at(-1).report.findings = null;
    expect(explainSession(broken, observed, time)).toMatchObject({
      status: 'invalid', openFindings: null, unconfirmedDefers: null, regroupAdvisory: null,
    });

    // Incomplete floor-2 trailing round does not prematurely trigger regroupAdvisory until its second report arrives,
    // and moving to another prepare from a partial 1-of-2 round never pushes a cycle.
    const behaviorIntent = { ...intent, risk: 'behavior' };
    let floor2 = prepare({ intent: behaviorIntent, rules });
    floor2 = recordReport(floor2, report({ reviewer: 'f2-r0a', verdict: 'FAIL', findings: [{ id: 'B-1', summary: 'open defect', material: true }] }), time);
    floor2 = recordReport(floor2, report({ reviewer: 'f2-r0b', verdict: 'FAIL' }), time);
    const f2c1 = { ...observed, head: '6'.repeat(40), tree: '6'.repeat(40), rules, intent: behaviorIntent, authorSessionId: 'author' };
    floor2 = prepareCandidate(floor2, f2c1, time + 1);
    floor2 = recordReport(floor2, report({ reviewer: 'f2-r1a', tree: f2c1.tree, verdict: 'FAIL' }), time + 1);
    floor2 = recordReport(floor2, report({ reviewer: 'f2-r1b', tree: f2c1.tree, verdict: 'FAIL' }), time + 1);
    expect(explainSession(floor2, f2c1, time + 1).regroupAdvisory).toEqual({
      triggered: false, nonConvergingCycles: 1, reason: null,
    });
    const f2c2 = { ...observed, head: '7'.repeat(40), tree: '7'.repeat(40), rules, intent: behaviorIntent, authorSessionId: 'author' };
    floor2 = prepareCandidate(floor2, f2c2, time + 2);
    floor2 = recordReport(floor2, report({ reviewer: 'f2-r2a', tree: f2c2.tree, verdict: 'PASS' }), time + 2);
    expect(computeRegroupAdvisory(floor2)).toEqual({ triggered: false, nonConvergingCycles: 1, reason: null });
    expect(explainSession(floor2, f2c2, time + 2).regroupAdvisory).toEqual({
      triggered: false, nonConvergingCycles: 1, reason: null,
    });
    const f2c2PartialNext = { ...observed, head: '8'.repeat(40), tree: '8'.repeat(40), rules, intent: behaviorIntent, authorSessionId: 'author' };
    const afterPartialPrepare = prepareCandidate(floor2, f2c2PartialNext, time + 3);
    expect(computeRegroupAdvisory(afterPartialPrepare)).toEqual({ triggered: false, nonConvergingCycles: 1, reason: null });

    floor2 = recordReport(floor2, report({ reviewer: 'f2-r2b', tree: f2c2.tree, verdict: 'FAIL' }), time + 2);
    expect(explainSession(floor2, f2c2, time + 2).regroupAdvisory).toEqual({
      triggered: true,
      nonConvergingCycles: 2,
      reason: '2 consecutive repair cycles did not reduce open material findings; regroup before editing further.',
    });

    // Superseded partial floor-2 FAIL rounds count toward nonConvergingCycles, while trailing partial rounds still wait.
    let partialFail = prepare({ intent: behaviorIntent, rules });
    partialFail = recordReport(partialFail, report({ reviewer: 'pf-r0a', verdict: 'FAIL', findings: [{ id: 'PF-1', summary: 'partial loop defect', material: true }] }), time);
    partialFail = recordReport(partialFail, report({ reviewer: 'pf-r0b', verdict: 'FAIL' }), time);
    const pfc1 = { ...observed, head: 'a'.repeat(39) + '1', tree: 'a'.repeat(39) + '1', rules, intent: behaviorIntent, authorSessionId: 'author' };
    partialFail = prepareCandidate(partialFail, pfc1, time + 1);
    partialFail = recordReport(partialFail, report({ reviewer: 'pf-r1a', tree: pfc1.tree, verdict: 'FAIL' }), time + 1);
    expect(computeRegroupAdvisory(partialFail)).toEqual({ triggered: false, nonConvergingCycles: 0, reason: null });
    const pfc2 = { ...observed, head: 'a'.repeat(39) + '2', tree: 'a'.repeat(39) + '2', rules, intent: behaviorIntent, authorSessionId: 'author' };
    partialFail = prepareCandidate(partialFail, pfc2, time + 2);
    expect(computeRegroupAdvisory(partialFail)).toEqual({ triggered: false, nonConvergingCycles: 1, reason: null });
    partialFail = recordReport(partialFail, report({ reviewer: 'pf-r2a', tree: pfc2.tree, verdict: 'FAIL' }), time + 2);
    // Trailing partial FAIL round still waits for its 2nd reviewer unless supersedeTrailing is set.
    expect(computeRegroupAdvisory(partialFail)).toEqual({ triggered: false, nonConvergingCycles: 1, reason: null });
    expect(computeRegroupAdvisory(partialFail, undefined, { supersedeTrailing: true })).toEqual({
      triggered: true,
      nonConvergingCycles: 2,
      reason: '2 consecutive repair cycles did not reduce open material findings; regroup before editing further.',
    });
    const pfc3 = { ...observed, head: 'a'.repeat(39) + '3', tree: 'a'.repeat(39) + '3', rules, intent: behaviorIntent, authorSessionId: 'author' };
    partialFail = prepareCandidate(partialFail, pfc3, time + 3);
    expect(computeRegroupAdvisory(partialFail)).toEqual({
      triggered: true,
      nonConvergingCycles: 2,
      reason: '2 consecutive repair cycles did not reduce open material findings; regroup before editing further.',
    });
  });

  it('tracks repeated closed findings, regroup resets, and unconfirmed defers in computeRegroupAdvisory', () => {
    const rules = { version: 3, base: '1'.repeat(64), head: '2'.repeat(64) };
    let session = prepare({ rules });
    session = recordReport(session, report({
      reviewer: 'r0', verdict: 'FAIL',
      findings: [{ id: 'F1', summary: 'Missing guard check', material: true }],
    }), time);

    // 1 -> 1 repeating the closed summary counts as non-converging (repeatedClosed = true).
    const c1 = { ...observed, head: '1'.repeat(40), tree: '1'.repeat(40), rules, intent, authorSessionId: 'author' };
    session = prepareCandidate(session, c1, time + 1);
    session = recordReport(session, report({
      reviewer: 'r1', tree: c1.tree, verdict: 'FAIL',
      findings: [{ id: 'F2', summary: '  missing   guard check ', material: true }],
      closes: ['F1'],
    }), time + 1);
    expect(computeRegroupAdvisory(session)).toEqual({ triggered: false, nonConvergingCycles: 1, reason: null });

    // Unilateral defer does NOT remove F2 from open in regroup tracking; next cycle still triggers.
    session = deferFinding(session, { findingId: 'F2', target: 'OPT-05', decision: 'CM-155', reason: 'trying to bypass' }, time + 2);
    const c2 = { ...observed, head: '2'.repeat(40), tree: '2'.repeat(40), rules, intent, authorSessionId: 'author' };
    session = prepareCandidate(session, c2, time + 3);
    session = recordReport(session, report({
      reviewer: 'r2', tree: c2.tree, verdict: 'FAIL',
      findings: [{ id: 'F3', summary: 'distinct issue', material: true }],
    }), time + 3);
    expect(computeRegroupAdvisory(session)).toMatchObject({ triggered: true, nonConvergingCycles: 2 });

    // recordRegroup validates inputs and resets cycles while preserving open, closedIds, and closedSummaries.
    expect(() => recordRegroup(session, '', time + 4)).toThrow('regroup requires a non-empty summary');
    expect(() => recordRegroup(session, '   ', time + 4)).toThrow('regroup requires a non-empty summary');
    expect(() => recordRegroup(session, 'x'.repeat(4097), time + 4)).toThrow('limit 4,096');
    expect(() => recordRegroup(session, 'valid', time + 2)).toThrow('regroup time is invalid');
    expect(() => recordRegroup(session, 'valid', NaN)).toThrow('regroup time is invalid');

    session = recordRegroup(session, 'Root cause: missing invariant wrapper', time + 4);
    expect(computeRegroupAdvisory(session)).toEqual({ triggered: false, nonConvergingCycles: 0, reason: null });
    expect(explainSession(session, c2, time + 4).unconfirmedDefers).toHaveLength(1);

    // validateHistory refuses invalid historical regroup summaries in verdict() and admit().
    const invalidRegroup = structuredClone(session);
    invalidRegroup.history.at(-1).summary = '   ';
    expect(verdict(invalidRegroup, c2, time + 4)).toMatchObject({ ok: false, code: 'invalid', reason: 'invalid: invalid historical regroup summary' });

    // After regroup, confirming F2 via acceptsDefer removes it from open; re-opening previously closed F1 still triggers repeatedClosed.
    const c3 = { ...observed, head: '3'.repeat(40), tree: '3'.repeat(40), rules, intent, authorSessionId: 'author' };
    session = prepareCandidate(session, c3, time + 5);
    session = recordReport(session, report({
      reviewer: 'r3', tree: c3.tree, verdict: 'PASS', closes: ['F3'], acceptsDefer: ['F2'],
    }), time + 5);
    expect(verdict(session, c3, time + 5)).toEqual({ ok: true, code: 'reviewed', reason: 'reviewed' });
    expect(computeRegroupAdvisory(session)).toEqual({ triggered: false, nonConvergingCycles: 0, reason: null });

    // Re-opening F1 after regroup -> 0->1 (initial), then closing it while opening distinct vs re-opening F2.
    const c4 = { ...observed, head: '4'.repeat(40), tree: '4'.repeat(40), rules, intent, authorSessionId: 'author' };
    session = prepareCandidate(session, c4, time + 6);
    session = recordReport(session, report({
      reviewer: 'r4', tree: c4.tree, verdict: 'FAIL',
      findings: [{ id: 'F4', summary: 'brand new four', material: true }],
    }), time + 6);
    const c5 = { ...observed, head: '5'.repeat(40), tree: '5'.repeat(40), rules, intent, authorSessionId: 'author' };
    session = prepareCandidate(session, c5, time + 7);
    session = recordReport(session, report({
      reviewer: 'r5', tree: c5.tree, verdict: 'FAIL',
      findings: [{ id: 'F1', summary: 'Missing guard check', material: true }],
      closes: ['F4'],
    }), time + 7);
    expect(computeRegroupAdvisory(session)).toEqual({ triggered: false, nonConvergingCycles: 1, reason: null });
  });

  it('requires structured targets and cold PASS acceptsDefer confirmation for deferred material findings', () => {
    const rules = { version: 3, base: 'a'.repeat(64), head: 'a'.repeat(64) };
    let session = prepare({ rules });
    session = recordReport(session, report({
      reviewer: 'r1',
      verdict: 'FAIL',
      findings: [{ id: 'R1A-1', summary: 'deferred follow-up item', material: true }],
    }), time);
    expect(verdict(session, observed, time)).toMatchObject({ ok: false, code: 'needs_agent_review' });

    // Refuses deferring an unknown finding, missing fields, or vague targets.
    expect(() => deferFinding(session, { findingId: 'UNKNOWN', target: 'S3f-A2', decision: 'CM-155', reason: 'follow-up' }, time + 1))
      .toThrow('defer must name an open material finding');
    expect(() => deferFinding(session, { findingId: 'R1A-1', target: '', decision: 'CM-155', reason: 'follow-up' }, time + 1))
      .toThrow('defer requires findingId, target, decision, and reason');
    for (const badTarget of ['later', 'todo', 'follow-up', 'next PR', 'TBD', '#0', 'docs/../secret.md', 'docs/a.md#', 'plan: later', 'next-pr']) {
      expect(() => deferFinding(session, { findingId: 'R1A-1', target: badTarget, decision: 'CM-155', reason: 'follow-up' }, time + 1), badTarget)
        .toThrow('defer target must reference a structured issue');
    }
    for (const validTarget of ['#123', 'openlup/openlup#123', 'PR-42', 'issue#9', 'docs/platform/plans/oss-m19.md#opt-09', 'milestone:m20', 'plan:oss-m20', 'S3f-A2', 'CM-155', 'OPT-09']) {
      expect(() => deferFinding(session, { findingId: 'R1A-1', target: validTarget, decision: 'CM-155', reason: 'owned by successor slice' }, time + 1), validTarget)
        .not.toThrow();
    }

    // Deferring moves finding from open to pendingDefer; verdict and explainSession stay blocked until acceptsDefer.
    session = deferFinding(session, { findingId: 'R1A-1', target: 'S3f-A2', decision: 'CM-155', reason: 'owned by successor slice' }, time + 1);
    expect(() => deferFinding(session, { findingId: 'R1A-1', target: 'S3f-A2', decision: 'CM-155', reason: 'duplicate defer' }, time + 1))
      .toThrow('defer must name an open material finding');
    const pendingExplained = explainSession(session, observed, time + 1);
    expect(pendingExplained.openFindings).toEqual([]);
    expect(pendingExplained.unconfirmedDefers).toMatchObject([{ id: 'R1A-1', target: 'S3f-A2', decision: 'CM-155' }]);
    expect(pendingExplained.status).toBe('needs_agent_review');
    expect(pendingExplained.nextAction).toContain('acceptsDefer');
    expect(pendingExplained.regroupAdvisory).toEqual({ triggered: false, nonConvergingCycles: 0, reason: null });

    // PASS report without acceptsDefer still blocks verdict and status remains needs_agent_review.
    const unconfirmed = recordReport(session, report({ reviewer: 'r2', verdict: 'PASS' }), time + 2);
    expect(verdict(unconfirmed, observed, time + 2)).toEqual({
      ok: false,
      code: 'needs_agent_review',
      reason: 'confirm every deferred material finding in a cold PASS report (acceptsDefer)',
    });
    expect(explainSession(unconfirmed, observed, time + 2)).toMatchObject({
      status: 'needs_agent_review',
      unconfirmedDefers: [{ id: 'R1A-1', target: 'S3f-A2' }],
    });

    // Rejects invalid acceptsDefer values on recordReport.
    expect(() => recordReport(session, report({ reviewer: 'bad-fail', verdict: 'FAIL', acceptsDefer: ['R1A-1'] }), time + 2))
      .toThrow('acceptsDefer is only valid on PASS reports');
    expect(() => recordReport(session, report({ reviewer: 'bad-fail-empty', verdict: 'FAIL', acceptsDefer: [] }), time + 2))
      .toThrow('acceptsDefer is only valid on PASS reports');
    expect(() => recordReport(session, report({ reviewer: 'bad-dup', verdict: 'PASS', acceptsDefer: ['R1A-1', 'R1A-1'] }), time + 2))
      .toThrow('acceptsDefer must be an array of unique finding ids');
    expect(() => recordReport(session, report({ reviewer: 'bad-unknown', verdict: 'PASS', acceptsDefer: ['UNKNOWN'] }), time + 2))
      .toThrow('acceptsDefer must name pending deferred material findings');
    expect(() => recordReport(session, report({
      reviewer: 'bad-reemit', verdict: 'PASS',
      findings: [{ id: 'R1A-1', summary: 'deferred follow-up item', material: true }],
      acceptsDefer: ['R1A-1'],
    }), time + 2)).toThrow('acceptsDefer must name pending deferred material findings');
    expect(() => recordReport(session, report({ reviewer: 'bad-close', verdict: 'PASS', closes: ['R1A-1'] }), time + 2))
      .toThrow('closes must name open material findings');

    // A cold PASS report with acceptsDefer promotes pendingDefer -> deferred and admits cleanly.
    const confirmed = recordReport(session, report({ reviewer: 'r2', verdict: 'PASS', acceptsDefer: ['R1A-1'] }), time + 2);
    expect(explainSession(confirmed, observed, time + 2)).toMatchObject({
      status: 'verify_required',
      openFindings: [],
      unconfirmedDefers: [],
    });
    expect(verdict(confirmed, observed, time + 2)).toEqual({ ok: true, code: 'reviewed', reason: 'reviewed' });
    const summary = receiptSummary(confirmed, 42, time + 2);
    const body = receiptBody(summary);
    expect(body).toContain('Deferred cards: R1A-1 to S3f-A2 · CM-155');
    expect(admit({ receipt: parseReceipt(body), observed: { ...observed, pr: 42, baseValid: true }, now: time + 2 }))
      .toEqual({ ok: true, code: 'reviewed', reason: 'reviewed' });

    // Re-emitting a previously confirmed deferred finding moves it back to open and blocks until closed or re-deferred.
    const reopened = recordReport(confirmed, report({
      reviewer: 'r3', verdict: 'FAIL',
      findings: [{ id: 'R1A-1', summary: 'deferred follow-up item', material: true }],
    }), time + 3);
    expect(verdict(reopened, observed, time + 3)).toMatchObject({ ok: false, code: 'needs_agent_review', reason: 'close every material finding' });
    expect(explainSession(reopened, observed, time + 3)).toMatchObject({
      openFindings: [{ id: 'R1A-1' }],
      unconfirmedDefers: [],
    });

    // Parallel floor-2 PASS reports can both carry acceptsDefer in the same round, while the next prepare round rejects re-confirming it.
    const behaviorIntent = { ...intent, risk: 'behavior' };
    let floor2 = prepare({ intent: behaviorIntent, rules });
    floor2 = recordReport(floor2, report({
      reviewer: 'f2-a', verdict: 'FAIL',
      findings: [{ id: 'D-1', summary: 'needs later slice', material: true }],
    }), time);
    floor2 = deferFinding(floor2, { findingId: 'D-1', target: '#123', decision: 'OPT-09', reason: 'tracked in #123' }, time + 1);
    const f2next = { ...observed, head: 'a'.repeat(39) + '1', tree: 'c'.repeat(39) + '1', rules, intent: behaviorIntent, authorSessionId: 'author' };
    floor2 = prepareCandidate(floor2, f2next, time + 2);
    floor2 = recordReport(floor2, report({ reviewer: 'f2-b', tree: f2next.tree, verdict: 'PASS', acceptsDefer: ['D-1'] }), time + 2);
    floor2 = recordReport(floor2, report({ reviewer: 'f2-c', tree: f2next.tree, verdict: 'PASS', acceptsDefer: ['D-1'] }), time + 2);
    expect(verdict(floor2, f2next, time + 2)).toEqual({ ok: true, code: 'reviewed', reason: 'reviewed' });
    const f2round3 = { ...observed, head: 'a'.repeat(39) + '2', tree: 'c'.repeat(39) + '2', rules, intent: behaviorIntent, authorSessionId: 'author' };
    floor2 = prepareCandidate(floor2, f2round3, time + 3);
    expect(() => recordReport(floor2, report({ reviewer: 'f2-d', tree: f2round3.tree, verdict: 'PASS', acceptsDefer: ['D-1'] }), time + 3))
      .toThrow('acceptsDefer must name pending deferred material findings');

    // validateHistory enforces structured defer target and acceptsDefer symmetry in verdict() and admit().
    const tamperedVague = structuredClone(confirmed);
    tamperedVague.history.find(event => event.type === 'defer').target = 'later';
    expect(verdict(tamperedVague, observed, time + 2)).toMatchObject({ ok: false, code: 'invalid', reason: 'invalid: invalid historical finding deferral' });
    const tamperedAccept = structuredClone(confirmed);
    tamperedAccept.history.at(-1).report.verdict = 'FAIL';
    expect(verdict(tamperedAccept, observed, time + 2)).toMatchObject({ ok: false, code: 'invalid', reason: 'invalid: invalid historical acceptsDefer' });
  });

  it('extracts SQL objects deterministically and marks opaque constructs fail-closed', () => {
    const sql = `
      -- CREATE FUNCTION public.ignored_in_comment() RETURNS void LANGUAGE sql AS $$ SELECT 1; $$;
      /* nested /* CREATE TABLE public.ignored_in_nested() */ comment */
      CREATE OR REPLACE FUNCTION "my_func"(x int) RETURNS text LANGUAGE plpgsql AS $fn$
      BEGIN
        RETURN 'CREATE TABLE public.ignored_in_dollar()';
      END;
      $fn$;
      CREATE CONSTRAINT TRIGGER trg_check AFTER INSERT ON public.orders FOR EACH ROW EXECUTE FUNCTION public.check_order();
      CREATE POLICY orders_read ON "Orders" FOR SELECT USING (true);
      CREATE OR REPLACE MATERIALIZED VIEW reporting.daily_totals AS SELECT 1;
      ALTER TABLE public.items ADD COLUMN note text;
      CREATE UNIQUE INDEX idx_items_code ON private.items (code);
      CREATE TYPE order_state AS ENUM ('open', 'closed');
      CREATE DOMAIN email_addr AS text;
      CREATE SEQUENCE IF NOT EXISTS order_seq;
      CREATE SCHEMA IF NOT EXISTS analytics;
      CREATE OR REPLACE RULE items_no_delete AS ON DELETE TO private.items DO INSTEAD NOTHING;
      INSERT INTO public.items (note) VALUES (E'it\\'s; CREATE TABLE public.ignored_escape(id int)');
      DO $$
      BEGIN
        PERFORM 1;
        EXECUTE 'CREATE POLICY dynamic_lit ON public.items FOR ALL USING (true)';
        EXECUTE $ddl$CREATE OR REPLACE FUNCTION public.from_do() RETURNS void LANGUAGE sql AS $b$ SELECT 1; $b$;$ddl$;
      END;
      $$;
    `;
    const extracted = extractSqlObjects(sql);
    expect(extracted.opaque).toBe(false);
    expect([...extracted.objects].sort()).toEqual([
      'domain:public.email_addr',
      'function:public.from_do',
      'function:public.my_func',
      'index:private.idx_items_code',
      'policy:public.Orders.orders_read',
      'policy:public.items.dynamic_lit',
      'rule:private.items.items_no_delete',
      'schema:analytics',
      'sequence:public.order_seq',
      'table:public.items',
      'trigger:public.orders.trg_check',
      'type:public.order_state',
      'view:reporting.daily_totals',
    ]);
    expect([...extracted.tablesMutated].sort()).toEqual(['public.items']);
    expect([...extracted.tableTargets].sort()).toEqual(['private.items', 'public.Orders', 'public.items', 'public.orders']);

    // Unterminated tokens, dynamic EXECUTE, E'...' hex/unicode/octal escapes, global search_path, inline schema DDL, RENAME/SET SCHEMA, and unrecognized DDL mark opaque = true.
    for (const opaqueSql of [
      "CREATE FUNCTION public.f() RETURNS void AS 'unterminated;",
      "/* /* unterminated nested comment */",
      "CREATE FUNCTION public.f() RETURNS void AS $tag$unterminated;",
      'CREATE TABLE "unterminated ();',
      "SELECT E'unterminated\\';",
      "DO $$ BEGIN EXECUTE E'unterminated\\'; END $$;",
      "SELECT E'\\x43';",
      "SELECT E'\\u0043';",
      "SELECT E'\\U00000043';",
      "SELECT E'\\103';",
      "DO $$ BEGIN EXECUTE E'\\x43REATE OR REPLACE FUNCTION public.shared_fn() RETURNS int AS $b$ SELECT 1; $b$;'; END $$;",
      "DO $$ BEGIN EXECUTE E'SELECT ''\\x27; DROP TABLE public.orders; -- '''; END $$;",
      "DO E'BEGIN \\x43REATE TABLE public.orders (id int); END;';",
      'DO $$ BEGIN EXECUTE v_sql; END $$;',
      "DO $$ BEGIN EXECUTE 'CREATE TABLE ' || 'public.x (id int)'; END $$;",
      "DO $$ BEGIN EXECUTE format('DROP TABLE %I', 't'); END $$;",
      'DO $$ BEGIN CREATE TABLE public.direct_ddl (id int); END $$;',
      'DO $$ BEGIN ALTER TABLE public.orders ADD COLUMN x int; END $$;',
      'DO $$ BEGIN GRANT SELECT ON public.orders TO anon; END $$;',
      'DO $$ BEGIN SET search_path = private, public; END $$;',
      'DO $$ BEGIN SET LOCAL search_path TO private; END $$;',
      'DO $$ BEGIN SET "search_path" = private; END $$;',
      'DO $$ BEGIN SET LOCAL ROLE admin; END $$;',
      'DO $$ BEGIN SET standard_conforming_strings = off; END $$;',
      'DO $$ BEGIN RESET "search_path"; END $$;',
      "DO $$ BEGIN PERFORM set_config('search_path', 'private', true); END $$;",
      'DO $$ BEGIN PERFORM "set_config"(\'search_path\', \'private\', true); END $$;',
      "DO $$ BEGIN EXECUTE 'SELECT * INTO public.orders FROM source'; END $$;",
      'SET search_path TO private, public; CREATE OR REPLACE FUNCTION calc() RETURNS int LANGUAGE sql AS $$ SELECT 1; $$;',
      'SET "search_path" TO private, public; CREATE OR REPLACE FUNCTION calc() RETURNS int LANGUAGE sql AS $$ SELECT 1; $$;',
      'SET LOCAL "search_path" = private;',
      'SET LOCAL search_path = private;',
      'SET ROLE admin;',
      'SET LOCAL ROLE admin;',
      'SET SESSION ROLE admin;',
      "SET SESSION SCHEMA 'private';",
      "SET LOCAL SCHEMA 'private';",
      'SET SESSION AUTHORIZATION admin;',
      'SET LOCAL SESSION AUTHORIZATION admin;',
      'SET standard_conforming_strings = off;',
      "SET LOCAL statement_timeout = '5s';",
      'SET row_security = off;',
      'RESET search_path;',
      'RESET "search_path";',
      'RESET "role";',
      'RESET SESSION AUTHORIZATION;',
      'RESET standard_conforming_strings;',
      "SELECT set_config('search_path', 'private', true);",
      'SELECT "set_config"(\'search_path\', \'private\', true);',
      'SELECT pg_catalog."set_config"(\'search_path\', \'private\', true);',
      'SELECT * INTO public.orders FROM source;',
      'SELECT * INTO TEMP TABLE orders_tmp FROM source;',
      'WITH cte AS (SELECT 1 AS id) SELECT * INTO public.orders FROM cte;',
      'CREATE SCHEMA analytics CREATE TABLE analytics.events (id int);',
      'CREATE SCHEMA AUTHORIZATION CURRENT_USER;',
      'ALTER FUNCTION public.f(int) RENAME TO g;',
      'ALTER FUNCTION public.f(int) SET SCHEMA private;',
      'ALTER TABLE public.items RENAME TO items_v2;',
      'ALTER TABLE public.items SET SCHEMA archive;',
      'ALTER POLICY p ON public.items RENAME TO p2;',
      'ALTER SCHEMA analytics RENAME TO archive;',
      'GRANT SELECT ON ALL TABLES IN SCHEMA public TO app;',
      'REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;',
      'GRANT app_role TO CURRENT_USER;',
      'GRANT ALL ON DATABASE postgres TO app;',
      'CREATE EXTENSION pgcrypto;',
      'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO app;',
      'DROP EXTENSION pgcrypto;',
      "SECURITY LABEL ON TABLE public.items IS 'internal';",
      "COMMENT ON TABLE public.items IS 'note';",
      'TRUNCATE;',
    ]) {
      expect(extractSqlObjects(opaqueSql).opaque, opaqueSql).toBe(true);
    }

    // GRANT/REVOKE, REFERENCES targets, CREATE FUNCTION SET search_path, DO UPDATE SET, CREATE SCHEMA AUTHORIZATION, and benign DO IF EXISTS EXECUTE patterns parse deterministically (opaque = false).
    const grantDoSql = `
      CREATE FUNCTION public.pinned_fn() RETURNS int LANGUAGE sql SET search_path = pg_catalog, public AS $$ SELECT 1; $$;
      CREATE SCHEMA IF NOT EXISTS reporting AUTHORIZATION reporting_owner;
      CREATE TABLE public.orders (id int PRIMARY KEY, user_id int REFERENCES private.users(id));
      ALTER TABLE public.items ADD COLUMN owner_id int REFERENCES private.accounts(id);
      GRANT SELECT, INSERT ON TABLE public.items, private.logs TO app_reader;
      REVOKE ALL ON public.orders FROM PUBLIC;
      REVOKE ALL ON FUNCTION public.subscription_activate(text, uuid), public.fn_two(int) FROM PUBLIC;
      GRANT USAGE ON SEQUENCE public.order_seq TO app_reader;
      GRANT USAGE ON TYPE public.order_state TO app_reader;
      GRANT USAGE ON DOMAIN public.email_addr TO app_reader;
      GRANT USAGE ON SCHEMA reporting TO app_reader;
      DO $$ BEGIN
        UPDATE public.items SET note = 'ok' WHERE false;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
          EXECUTE 'GRANT EXECUTE ON FUNCTION public.catalog_offer(text, integer), public.catalog_ready(text[]) TO service_role;';
        END IF;
      END; $$;
      SELECT E'\\\\x43';
    `;
    const parsedGrantDo = extractSqlObjects(grantDoSql);
    expect(parsedGrantDo.opaque).toBe(false);
    expect([...parsedGrantDo.objects].sort()).toEqual([
      'domain:public.email_addr',
      'function:public.catalog_offer',
      'function:public.catalog_ready',
      'function:public.fn_two',
      'function:public.pinned_fn',
      'function:public.subscription_activate',
      'schema:reporting',
      'sequence:public.order_seq',
      'table:private.logs',
      'table:public.items',
      'table:public.orders',
      'type:public.order_state',
    ]);
    expect([...parsedGrantDo.tablesMutated].sort()).toEqual(['public.items', 'public.orders']);
    expect([...parsedGrantDo.tableTargets].sort()).toEqual([
      'private.accounts',
      'private.logs',
      'private.users',
      'public.items',
      'public.orders',
    ]);

    // ALTER RENAME/SET SCHEMA still records both old and new qualified object names alongside opaque = true.
    const renamedFn = extractSqlObjects('ALTER FUNCTION public.f(int) RENAME TO g;');
    expect(renamedFn.opaque).toBe(true);
    expect([...renamedFn.objects].sort()).toEqual(['function:public.f', 'function:public.g']);
    const movedTbl = extractSqlObjects('ALTER TABLE public.items SET SCHEMA archive;');
    expect(movedTbl.opaque).toBe(true);
    expect([...movedTbl.objects].sort()).toEqual(['table:archive.items', 'table:public.items']);
    expect([...movedTbl.tablesMutated].sort()).toEqual(['archive.items', 'public.items']);
  });

  it('requires floor = 1 for reslotOverlap derived SQL integrations and retains floor = 2 on all-FAIL repair of a protected path', () => {
    const rules = { version: 3, base: '1'.repeat(64), head: '2'.repeat(64) };
    const prior = recordReport(prepare({ changedPaths: ['db/platform/migrations/20990101010000_fn.sql'], rules }), report({ reviewer: 'r1' }), time);
    const prior2 = recordReport(prior, report({ reviewer: 'r2' }), time);
    const nextCandidate = {
      ...observed, base: 'd'.repeat(40), head: 'e'.repeat(40), tree: 'f'.repeat(40),
      changedPaths: ['db/platform/migrations/20990101020001_fn.sql'], rules,
    };
    const integration = integrationReviewContext(prior2, { ...nextCandidate, intent, authorSessionId: 'author' }, { parents: [prior2.candidate.head, nextCandidate.base], baseAncestor: true, mechanical: false }, time + 1);
    const reslotSession = prepareCandidate(prior2, {
      ...nextCandidate, intent, authorSessionId: 'author', integration,
      coverage: {
        kind: 'integration', previous: digest(prior2.history),
        from: { base: prior2.candidate.base, head: prior2.candidate.head, tree: prior2.candidate.tree },
        delta: '4'.repeat(64),
        proof: {
          kind: 'resolution', tree: nextCandidate.tree, derived: true, reslotOverlap: true,
          resolution: ['db/platform/migrations/20990101020001_fn.sql'], modeChanged: false,
        },
      },
    }, time + 1);
    expect(coverageRequirement(reslotSession).floor).toBe(1);

    // If resolution includes a non-SQL path, floor stays 2 even if reslotOverlap is set.
    const mixedCandidate = {
      ...nextCandidate, changedPaths: ['db/platform/migrations/20990101020001_fn.sql', 'config/settings.json'],
    };
    const mixedSession = prepareCandidate(prior2, {
      ...mixedCandidate, intent, authorSessionId: 'author', integration,
      coverage: {
        kind: 'integration', previous: digest(prior2.history),
        from: { base: prior2.candidate.base, head: prior2.candidate.head, tree: prior2.candidate.tree },
        delta: '5'.repeat(64),
        proof: {
          kind: 'resolution', tree: mixedCandidate.tree, derived: true, reslotOverlap: true,
          resolution: ['db/platform/migrations/20990101020001_fn.sql', 'config/settings.json'], modeChanged: false,
        },
      },
    }, time + 1);
    expect(coverageRequirement(mixedSession).floor).toBe(2);

    // OPT-11: all-FAIL full round on a protected path retains floor = 2 across protected, non-protected, and .md-only repairs.
    let allFailProtected = prepare({ changedPaths: ['config/settings.json'], rules });
    allFailProtected = recordReport(allFailProtected, report({ reviewer: 'af-1', verdict: 'FAIL', findings: [{ id: 'AF-1', summary: 'bad setting', material: true }] }), time);
    allFailProtected = recordReport(allFailProtected, report({ reviewer: 'af-2', verdict: 'FAIL' }), time);
    for (const repairPath of ['config/settings.json', 'app.ts', 'README.md']) {
      const repairHead = { ...observed, head: 'b'.repeat(39) + '1', tree: 'c'.repeat(39) + '1', changedPaths: ['config/settings.json', repairPath], rules };
      const repaired = prepareCandidate(allFailProtected, {
        ...repairHead, intent, authorSessionId: 'author',
        coverage: {
          kind: 'repair', previous: digest(allFailProtected.history),
          from: { base: allFailProtected.candidate.base, head: allFailProtected.candidate.head, tree: allFailProtected.candidate.tree },
          delta: '6'.repeat(64), proof: { paths: [repairPath], modeChanged: false },
        },
      }, time + 1);
      expect(coverageRequirement(repaired).floor, `protected all-FAIL repaired by ${repairPath}`).toBe(2);
    }

    // OPT-11: all-FAIL routine round on non-protected app.ts repaired only by README.md requires floor = 1 (never 0).
    let allFailNonProtected = prepare({ changedPaths: ['app.ts'], rules });
    allFailNonProtected = recordReport(allFailNonProtected, report({ reviewer: 'np-1', verdict: 'FAIL', findings: [{ id: 'NP-1', summary: 'bad code', material: true }] }), time);
    const docsRepairHead = { ...observed, head: 'b'.repeat(39) + '2', tree: 'c'.repeat(39) + '2', changedPaths: ['app.ts', 'README.md'], rules };
    const docsRepaired = prepareCandidate(allFailNonProtected, {
      ...docsRepairHead, intent, authorSessionId: 'author',
      coverage: {
        kind: 'repair', previous: digest(allFailNonProtected.history),
        from: { base: allFailNonProtected.candidate.base, head: allFailNonProtected.candidate.head, tree: allFailNonProtected.candidate.tree },
        delta: '7'.repeat(64), proof: { paths: ['README.md'], modeChanged: false },
      },
    }, time + 1);
    expect(coverageRequirement(docsRepaired).floor).toBe(1);
  });

  it('preserves pre-PR-4 legacy defer receipt compat without relaxing post-hardening defers and trims transition rules in computeRegroupAdvisory', () => {
    const legacyBase = '4'.repeat(40);
    const hardenedBase = '5'.repeat(40);
    const rules = { version: 3, base: '1'.repeat(64), head: '2'.repeat(64) };
    const preCandidate = { ...observed, base: legacyBase, head: 'a'.repeat(39) + '1', tree: 'c'.repeat(39) + '1', rules };
    const preSession = {
      version: 3,
      authorSessionId: 'author',
      intent,
      candidate: preCandidate,
      preparedAt: time + 2,
      history: [
        { type: 'rules', version: 3, at: time },
        { type: 'prepare', intent, candidate: preCandidate, authorSessionId: 'author', at: time },
        {
          type: 'report', at: time,
          report: { reviewer: 'legacy-r1', cold: true, tree: preCandidate.tree, verdict: 'FAIL', documentation: 'Checked.', findings: [{ id: 'LEG-1', summary: 'legacy issue', material: true }], closes: [], at: time },
        },
        { type: 'defer', at: time + 1, findingId: 'LEG-1', target: 'later', decision: 'CM-1', reason: 'pre-pr4 defer' },
        {
          type: 'report', at: time + 2,
          report: { reviewer: 'legacy-r2', cold: true, tree: preCandidate.tree, verdict: 'PASS', documentation: 'Checked.', findings: [], closes: [], at: time + 2 },
        },
      ],
    };

    // Strict by default: refused unless explicitly opted in via verified pre-PR-4 base or legacyDefer.
    expect(verdict(preSession, preCandidate, time + 2)).toMatchObject({ ok: false, code: 'invalid' });
    expect(verdict(preSession, preCandidate, time + 2, { legacyDefer: true })).toEqual({ ok: true, code: 'reviewed', reason: 'reviewed' });
    expect(verdict(preSession, preCandidate, time + 2, { legacyDeferBases: new Set([legacyBase]) })).toEqual({ ok: true, code: 'reviewed', reason: 'reviewed' });
    expect(verdict(preSession, preCandidate, time + 2, { legacyDeferBases: new Set([hardenedBase]) })).toMatchObject({ ok: false, code: 'invalid' });

    const legacySummary = receiptSummary(preSession, 99, time + 2, { legacyDefer: true });
    expect(admit({ receipt: legacySummary, observed: { ...preCandidate, pr: 99, baseValid: true }, now: time + 2 })).toMatchObject({ ok: false, code: 'invalid' });
    expect(admit({ receipt: legacySummary, observed: { ...preCandidate, pr: 99, baseValid: true, legacyDefer: true }, now: time + 2 })).toEqual({ ok: true, code: 'reviewed', reason: 'reviewed' });
    expect(admit({ receipt: legacySummary, observed: { ...preCandidate, pr: 99, baseValid: true, legacyDeferBases: new Set([legacyBase]) }, now: time + 2 })).toEqual({ ok: true, code: 'reviewed', reason: 'reviewed' });
    expect(() => recordReport(preSession, report({ reviewer: 'legacy-r3', tree: preCandidate.tree, acceptsDefer: ['LEG-1'] }), time + 2, { legacyDeferBases: new Set([legacyBase]) }))
      .toThrow('acceptsDefer must name pending deferred material findings');
    // Protected pre-PR-4 legacy-defer repair round uses floor=1 in computeRegroupAdvisory when legacyDeferBases is supplied.
    const protPre = { ...preCandidate, changedPaths: ['config/settings.json'] };
    const protHead2 = { ...protPre, head: 'b'.repeat(39) + '2', tree: 'c'.repeat(39) + '2' };
    const protBaseSession = {
      ...preSession,
      candidate: protPre,
      history: [
        { type: 'rules', version: 3, at: time },
        { type: 'prepare', intent, candidate: protPre, authorSessionId: 'author', at: time },
        { type: 'report', at: time, report: { reviewer: 'p1', cold: true, tree: protPre.tree, verdict: 'FAIL', documentation: 'Checked.', findings: [{ id: 'LP-1', summary: 'legacy open', material: true }], closes: [], at: time } },
        { type: 'defer', at: time + 1, findingId: 'LP-1', target: 'later', decision: 'CM-1', reason: 'pre-pr4 defer' },
        { type: 'report', at: time + 2, report: { reviewer: 'p2', cold: true, tree: protPre.tree, verdict: 'PASS', documentation: 'Checked.', findings: [], closes: [], at: time + 2 } },
        { type: 'report', at: time + 2, report: { reviewer: 'p3', cold: true, tree: protPre.tree, verdict: 'PASS', documentation: 'Checked.', findings: [], closes: [], at: time + 2 } },
      ],
    };
    const protRepair = prepareCandidate(protBaseSession, {
      ...protHead2, intent, authorSessionId: 'author',
      coverage: { kind: 'repair', previous: digest(protBaseSession.history), from: { base: protPre.base, head: protPre.head, tree: protPre.tree }, delta: '8'.repeat(64), proof: { paths: ['config/settings.json'], modeChanged: false } },
    }, time + 3, false, { legacyDeferBases: new Set([legacyBase]) });
    const protFail = recordReport(protRepair, report({ reviewer: 'p4', tree: protHead2.tree, verdict: 'FAIL', ordinary: true, delta: '8'.repeat(64), findings: [{ id: 'LP-2', summary: 'repair flaw', material: true }] }), time + 4);
    expect(computeRegroupAdvisory(protFail, undefined, { legacyDeferBases: new Set([legacyBase]) })).toEqual({ triggered: false, nonConvergingCycles: 1, reason: null });
    const protHead3 = { ...protPre, head: 'b'.repeat(39) + '3', tree: 'c'.repeat(39) + '3' };
    const protRepair3 = prepareCandidate(protFail, {
      ...protHead3, intent, authorSessionId: 'author',
      coverage: { kind: 'repair', previous: digest(protFail.history), from: { base: protHead2.base, head: protHead2.head, tree: protHead2.tree }, delta: '9'.repeat(64), proof: { cumulativeFrom: protPre.head, paths: ['config/settings.json'], modeChanged: false } },
    }, time + 5, false, { legacyDeferBases: new Set([legacyBase]) });
    const protFail2 = recordReport(protRepair3, report({ reviewer: 'p5', tree: protHead3.tree, verdict: 'FAIL', ordinary: true, delta: '9'.repeat(64) }), time + 6);
    expect(computeRegroupAdvisory(protFail2)).toMatchObject({ triggered: false, nonConvergingCycles: 1 });
    expect(computeRegroupAdvisory(protFail2, undefined, { legacyDeferBases: new Set([legacyBase]) })).toMatchObject({ triggered: true, nonConvergingCycles: 2 });

    // Rules transition event immediately before a v3 prepare is trimmed from the prior v2 round's slice.
    const v2Session = prepareCandidate(null, { ...observed, intent, authorSessionId: 'author' }, time);
    const v2WithFail = recordReport(v2Session, report({
      reviewer: 'v2-r1', verdict: 'FAIL', findings: [{ id: 'V2-1', summary: 'old finding', material: true }],
    }), time);
    const v3Candidate = { ...observed, head: '8'.repeat(40), tree: '9'.repeat(40), rules };
    const transitioned = prepareCandidate(v2WithFail, { ...v3Candidate, intent, authorSessionId: 'author' }, time + 1);
    expect(transitioned.history.map(event => event.type)).toEqual(['prepare', 'report', 'rules', 'prepare']);
    expect(computeRegroupAdvisory(transitioned)).toEqual({ triggered: false, nonConvergingCycles: 0, reason: null });
  });
});

describe('authored production LOC budget (R-18)', () => {
  it('excludes tests, docs, api surfaces, manifests, sql, templates, release-inputs, and lockfiles', () => {
    const excluded = [
      'packages/platform/test/quoteSession.test.ts',
      'examples/neutral-store/test/fixture-host.test.ts',
      'examples/neutral-store/browser/storefront-runner.spec.ts',
      'examples/neutral-store/owned/__tests__/quote.ts',
      'packages/platform/api/storefront.api.md',
      'docs/platform/contributing/delivery.md',
      'ROADMAP.md',
      'packages/platform/sql/20261207140006_prepared.sql',
      'config/platform-migration-manifest.json',
      'config/reviewed-platform-forwards.json',
      'tests/postgres/current-installation-inventory.json',
      'examples/neutral-store/release-inputs/openlup-core-v1.12.0/manifest.json',
      'examples/neutral-store/templates/owned-client/unit/src/checkout.tsx',
      'package-lock.json',
      'examples/neutral-store/package-lock.json',
    ];
    for (const path of excluded) {
      expect(classifyAuthoredProductionPath(path), path).toBe(false);
    }
    const included = [
      'packages/platform/src/storefront/quoteSession.ts',
      'examples/neutral-store/host/server.ts',
      'scripts/agent-review/state.mjs',
      'packages/core/src/index.ts',
    ];
    for (const path of included) {
      expect(classifyAuthoredProductionPath(path), path).toBe(true);
    }
  });

  it('parses git diff --numstat rows and skips binary entries', () => {
    const output = [
      '120\t15\tpackages/platform/src/storefront/quoteSession.ts',
      '-\t-\tpackages/core/assets/logo.png',
      '45\t0\texamples/neutral-store/test/g3.test.ts',
      '',
    ].join('\n');
    expect(parseDiffNumstat(output)).toEqual([
      { path: 'packages/platform/src/storefront/quoteSession.ts', added: 120, deleted: 15 },
      { path: 'examples/neutral-store/test/g3.test.ts', added: 45, deleted: 0 },
    ]);
  });

  it('enforces target 400 and hard cap 600 with explicit override support', () => {
    const ok = evaluateLocBudget([
      { path: 'packages/platform/src/a.ts', added: 350, deleted: 20 },
      { path: 'examples/neutral-store/test/a.test.ts', added: 900, deleted: 0 },
      { path: 'docs/platform/contributing/delivery.md', added: 300, deleted: 0 },
    ]);
    expect(ok).toEqual({
      authoredProductionAdded: 350,
      authoredProductionDeleted: 20,
      authoredProductionChurn: 370,
      target: 400,
      hardCap: 600,
      status: 'ok',
      overrideReason: null,
      files: [{ path: 'packages/platform/src/a.ts', added: 350, deleted: 20 }],
    });

    const warn = evaluateLocBudget([
      { path: 'packages/platform/src/b.ts', added: 450, deleted: 10 },
    ]);
    expect(warn.status).toBe('warn');
    expect(warn.overrideReason).toBeNull();

    expect(() => evaluateLocBudget([
      { path: 'packages/platform/src/c.ts', added: 601, deleted: 0 },
    ])).toThrow('authored production LOC added (601) exceeds hard cap (600)');

    expect(() => evaluateLocBudget(
      [{ path: 'packages/platform/src/c.ts', added: 601, deleted: 0 }],
      { overrideReason: '   ' },
    )).toThrow('LOC override reason must be non-empty');

    const overridden = evaluateLocBudget(
      [{ path: 'packages/platform/src/c.ts', added: 650, deleted: 5 }],
      { overrideReason: 'atomic refactor across callers' },
    );
    expect(overridden.status).toBe('override');
    expect(overridden.overrideReason).toBe('atomic refactor across callers');
  });

  it('keeps v3 receipt admission compatible when session includes top-level locBudget', () => {
    const v3 = recordReport(prepare({ rules: { version: 3 } }), report(), time);
    const withBudget = {
      ...v3,
      locBudget: evaluateLocBudget([{ path: 'scripts/agent-review/state.mjs', added: 95, deleted: 2 }]),
    };
    const summary = receiptSummary(withBudget, 42, time);
    const body = receiptBody(summary);
    const parsed = parseReceipt(body);
    expect(parsed).toEqual(summary);
    expect(admit({ receipt: parsed, observed: { ...observed, pr: 42, baseValid: true }, now: time }))
      .toEqual({ ok: true, code: 'reviewed', reason: 'reviewed' });
  });
});
