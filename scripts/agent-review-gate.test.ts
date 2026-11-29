import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { admit, COMPRESSED_RECEIPT_MARKER, prepareCandidate, receiptSummary, recordReport, RECEIPT_MARKER } from './agent-review-decide.mjs';
import { assertMergePreflight, captureSessionCandidate, git as reviewGit, sessionMain, verifyCandidateCommand } from './agent-review-session.mjs';
import { carryOverSourceReview, parseReceipt, waitNativeAdmission } from './agent-review-queue.mjs';

const directories: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const cwd of directories.splice(0)) await rm(cwd, { recursive: true, force: true }); });
const intent = { risk: 'routine', criteria: 'Preserve the reviewed source' };
const trailerMessage = 'docs: explain unchanged guidance\n\nOpenLup-Doc-Impact: {"unit":"tooling","digest":"sha256-' + 'a'.repeat(64) + '","reason":"The current guidance still applies."}\nSigned-off-by: Fixture <fixture@example.invalid>';
async function fixture(prefix = 'native-review-v2-') {
  const cwd = await mkdtemp(join(tmpdir(), prefix)); directories.push(cwd);
  const git = (...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=/dev/null', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0', ...args], { encoding: 'utf8' }).trim();
  const commit = () => { git('add', 'source.txt'); git('commit', '-qm', 'fixture'); };
  git('init', '-q', '-b', 'main'); await writeFile(join(cwd, 'source.txt'), 'before\n'); commit();
  const base = git('rev-parse', 'HEAD'); git('update-ref', 'refs/remotes/origin/main', base);
  await writeFile(join(cwd, 'source.txt'), 'reviewed\n'); commit(); const head = git('rev-parse', 'HEAD');
  const scratch = join(cwd, '.context', 'scratch'); await mkdir(scratch, { recursive: true });
  const statePath = join(scratch, 'agent-review', 'session.json');
  const env = { CODEX_THREAD_ID: 'author' };
  const stamp = async (revision = 'HEAD') => {
    await mkdir(join(scratch, 'preflight'), { recursive: true });
    await writeFile(join(scratch, 'preflight', 'last-pass.json'), JSON.stringify({
      head: git('rev-parse', revision), tree: git('rev-parse', `${revision}^{tree}`), mode: 'affected', at: new Date().toISOString(),
    }));
  };
  const cli = async (...args: string[]) => {
    if (args[0] === 'prepare') await stamp();
    return sessionMain(args, { cwd, env });
  };
  async function review() {
    const request = join(scratch, 'intent.json'); await writeFile(request, JSON.stringify({ intent })); await cli('prepare', request);
    const session = JSON.parse(await readFile(statePath, 'utf8'));
    const path = join(scratch, 'report.json');
    await writeFile(path, JSON.stringify({ reviewer: 'cold-reviewer', cold: true, verdict: 'PASS', tree: session.candidate.tree, findings: [], closes: [], documentation: 'Fixture assessment: reviewed canonical guidance and secondary examples; no impact.' }));
    await cli('record', path); return JSON.parse(await readFile(statePath, 'utf8'));
  }
  vi.spyOn(console, 'log').mockImplementation(() => {});
  return { cwd, git, base, head, commit, scratch, statePath, cli, review, stamp, env };
}

describe('passing preflight before prepare', () => {
  async function prepareFixture() {
    const f = await fixture();
    const request = join(f.scratch, 'intent.json');
    await writeFile(request, JSON.stringify({ intent }));
    return { ...f, prepare: (...args: string[]) => sessionMain(['prepare', request, ...args], { cwd: f.cwd, env: f.env }) };
  }

  it.each(['missing', 'different tree', 'malformed'])('refuses a %s stamp with the command to fix it', async (scenario) => {
    const f = await prepareFixture();
    if (scenario !== 'missing') await f.stamp(f.base);
    if (scenario === 'malformed') await writeFile(join(f.scratch, 'preflight', 'last-pass.json'), '{');
    await expect(f.prepare()).rejects.toThrow('Run npm run preflight -- --affected');
    await expect(readFile(f.statePath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([
    ['stamp directory', 'expected a regular file'],
    ['parent file', 'ENOTDIR'],
  ])('identifies the path to restore when a %s obstructs the stamp', async (obstruction, cause) => {
    const f = await prepareFixture();
    const directory = join(f.scratch, 'preflight');
    const path = join(directory, 'last-pass.json');
    if (obstruction === 'stamp directory') await mkdir(path, { recursive: true });
    else await writeFile(directory, 'blocked');
    const refusal = f.prepare();
    await expect(refusal).rejects.toThrow(`Cannot read preflight stamp ${path}`);
    await expect(refusal).rejects.toThrow(cause);
    await expect(refusal).rejects.toThrow(`Restore ${directory} as a writable directory`);
    await expect(readFile(f.statePath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('matches the reviewed tree after a message-only commit and a disjoint main move', async () => {
    const f = await prepareFixture();
    await f.stamp();
    const tree = f.git('rev-parse', 'HEAD^{tree}');
    f.git('checkout', '-q', '--detach', f.base);
    await writeFile(join(f.cwd, 'main.txt'), 'main addition\n');
    f.git('add', 'main.txt'); f.git('commit', '-qm', 'main move');
    f.git('update-ref', 'refs/remotes/origin/main', f.git('rev-parse', 'HEAD'));
    f.git('checkout', '-q', '--detach', f.head);
    f.git('commit', '--amend', '-qm', 'revised message');
    const head = f.git('rev-parse', 'HEAD');
    expect(head).not.toBe(f.head);
    expect(f.git('merge-tree', '--write-tree', 'origin/main', 'HEAD')).not.toBe(tree);
    await expect(f.prepare()).resolves.toBe(0);
    expect(JSON.parse(await readFile(f.statePath, 'utf8')).candidate).toMatchObject({ head, tree });
  });

  it('prints a one-line warning for a bypass and leaves the reason out of session state', async () => {
    const f = await prepareFixture();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(f.prepare('--without-preflight', 'Local check\nis unavailable')).resolves.toBe(0);
    expect(warn.mock.calls).toEqual([['Warning: preparing review without preflight: Local check is unavailable']]);
    const state = await readFile(f.statePath, 'utf8');
    expect(JSON.parse(state).candidate.head).toBe(f.head);
    expect(state).not.toContain('Local check');
  });

  it.each([{ reason: [] }, { reason: ['  '] }, { reason: ['--new'] }])('requires a nonempty reason for the bypass $reason', async ({ reason }) => {
    const f = await prepareFixture();
    await expect(f.prepare('--without-preflight', ...reason)).rejects.toThrow('nonempty reason');
  });

  it('refuses repeated bypass flags', async () => {
    const f = await prepareFixture();
    await expect(f.prepare('--without-preflight', 'First', '--without-preflight', 'Second')).rejects.toThrow('use prepare');
  });
});

describe('six real Git witnesses', () => {
  it('keeps broker lane keywords independent of worktree names and keys scoped to each worktree', async () => {
    const f = await fixture('coverage-pgtap-build-e2e-'); const session = await f.review();
    const broker = join(f.scratch, 'ai-resource-gate'); await writeFile(broker, 'stub'); await chmod(broker, 0o700);
    const run = vi.fn(async (command: string, args: string[]) => { expect(command).toBe(broker); expect(args[0]).toBe('run'); return 0; }); const keys: string[] = [];
    for (const resource of ['openlup:build', 'openlup:typecheck', 'openlup:coverage', 'openlup:pgtap', 'openlup:build']) {
      await verifyCandidateCommand({ cwd: f.cwd, session, command: 'stub', resource, env: { PATH: f.scratch }, run,
        snapshot: (cwd, base) => captureSessionCandidate(cwd, base, { env: {} }) });
      const args = run.mock.calls.at(-1)![1];
      expect(args.slice(0, 6)).toEqual(['run', '--wait', '--queue-timeout', '300', '--execution-timeout', '900']);
      const key = args[6];
      expect(key.startsWith(`${resource}:wt`)).toBe(true);
      expect(key.slice(resource.length)).toMatch(/^:wt[0-9]+$/u); keys.push(key);
    }
    expect(keys[0]).toBe(keys[4]);
    const other = await fixture('coverage-pgtap-build-e2e-'); const otherSession = await other.review();
    await verifyCandidateCommand({ cwd: other.cwd, session: otherSession, command: 'stub', resource: 'openlup:build',
      env: { PATH: f.scratch }, run, snapshot: (cwd, base) => captureSessionCandidate(cwd, base, { env: {} }) });
    expect(run.mock.calls.at(-1)![1][6]).not.toBe(keys[0]);
  });
  it('uses system Git and a fixed search path despite an injected git executable', async () => {
    const f = await fixture();
    const fakeGit = join(f.scratch, 'git'); await writeFile(fakeGit, '#!/bin/sh\necho substituted-git\n'); await chmod(fakeGit, 0o700);
    vi.stubEnv('PATH', f.scratch);
    expect(await reviewGit(f.cwd, '--version')).toMatch(/^git version /);
    const searchPath = await reviewGit(f.cwd, '-c', 'alias.review-path=!printf "%s" "$PATH"', 'review-path');
    expect(searchPath.endsWith('/usr/bin:/bin')).toBe(true);
    expect(searchPath).not.toContain(f.scratch);
  });
  it.each(['older landed ancestor', 'unlanded predecessor', 'landed predecessor'])('hosted base validation: %s', async scenario => {
    const f = await fixture();
    await writeFile(join(f.cwd, 'source.txt'), 'upper change\n'); f.commit();
    const candidate = await captureSessionCandidate(f.cwd, undefined, { env: { OPENLUP_STACK_BASE: f.head } });
    const base = scenario === 'older landed ancestor' ? f.base : candidate.base;
    const main = scenario === 'unlanded predecessor' ? f.base : f.head;
    let clock = 1000;
    let session = prepareCandidate(null, { ...candidate, base, intent, authorSessionId: 'author' }, clock);
    session = recordReport(session, { reviewer: 'reviewer', cold: true, tree: candidate.tree, verdict: 'PASS', findings: [], closes: [], documentation: 'Fixture assessment: reviewed canonical guidance and secondary examples; no impact.' }, clock);
    const receipt = receiptSummary(session, 12, clock);
    const pr = { number: 12, state: 'open', draft: false, base: { ref: 'main' }, head: { sha: candidate.head } };
    const api = { get: vi.fn(async path => path.includes('/pulls/') ? pr : path.includes('/issues/') ? [{ id: 1, user: { login: 'review-owner', type: 'User' }, author_association: 'CONTRIBUTOR', body: `${RECEIPT_MARKER}\n\`\`\`json\n${JSON.stringify(receipt)}\n\`\`\`` }] : path.includes('/collaborators/') ? { permission: 'admin' } : { object: { sha: main } }) };
    const runGit = vi.fn(async (cwd, ...args) => args.includes('fetch') ? '' : reviewGit(cwd, ...args));
    const wait = waitNativeAdmission({ cwd: f.cwd, event: { number: 12, repository: { private: false }, pull_request: { head: { sha: candidate.head } } }, env: { GITHUB_REPOSITORY: 'openlup/openlup', GITHUB_EVENT_NAME: 'pull_request' }, api, runGit, now: () => clock, sleep: async ms => { clock += ms; }, deadlineMs: 1 });
    if (scenario === 'landed predecessor') await expect(wait).resolves.toEqual(receipt);
    else await expect(wait).rejects.toThrow('review base must be the exact fork point on main');
  });
  it('prepare / record / verify and receipt PASS, with scratch ignored', async () => {
    const f = await fixture(); const session = await f.review();
    await expect(f.cli('verify')).resolves.toBe(0);
    await expect(f.cli('receipt', '12')).resolves.toBe(0);
    expect(console.log).toHaveBeenLastCalledWith(expect.stringContaining(RECEIPT_MARKER));
    expect(session.version).toBe(2);
  });
  it('refuses a commit after review', async () => {
    const f = await fixture(); await f.review();
    await writeFile(join(f.cwd, 'source.txt'), 'unreviewed\n'); f.commit();
    await expect(f.cli('verify')).rejects.toThrow('candidate changed');
  });
  it('still passes when origin/main moves beyond the fork point', async () => {
    const f = await fixture(); await f.review();
    const tree = f.git('rev-parse', `${f.base}^{tree}`);
    const main = f.git('commit-tree', tree, '-p', f.base, '-m', 'unrelated main move');
    f.git('update-ref', 'refs/remotes/origin/main', main);
    await expect(f.cli('verify')).resolves.toBe(0);
  });
  it.each([false, true])('merge group carries over a clean base move, overlapping path = %s', async overlap => {
    const f = await fixture(); const candidate = await captureSessionCandidate(f.cwd, undefined, { env: {} });
    f.git('checkout', '-q', '--detach', f.base);
    if (overlap) f.git('update-index', '--chmod=+x', 'source.txt');
    else { await writeFile(join(f.cwd, 'other.txt'), 'disjoint\n'); f.git('add', 'other.txt'); }
    f.git('commit', '-qm', 'base move'); const base = f.git('rev-parse', 'HEAD');
    const tree = f.git('merge-tree', '--write-tree', base, f.head);
    const head = f.git('commit-tree', tree, '-p', base, '-p', f.head, '-m', 'queue group');
    const decision = await carryOverSourceReview(f.cwd, candidate, { base, head, tree });
    // Review binds to the candidate's own change: a clean merge keeps it even on a shared path.
    expect(decision).toMatchObject({ ok: true, reason: 'clean merge of the reviewed change' });
    if (!overlap) {
      await mkdir(join(f.scratch, 'agent-review'));
      await writeFile(join(f.scratch, 'intent.json'), JSON.stringify({ intent }));
      await writeFile(f.statePath, JSON.stringify({ version: 1 }));
      await expect(f.cli('verify')).rejects.toThrow('prepare a version-2 session before review');
      await expect(f.cli('prepare', '--new', join(f.scratch, 'intent.json'))).rejects.toThrow('session version must be 2; a version-1 session');
      await rm(f.statePath);
      await f.cli('prepare', '--new', join(f.scratch, 'intent.json'));
      const initial = JSON.parse(await readFile(f.statePath, 'utf8'));
      await f.cli('prepare', '--new', join(f.scratch, 'intent.json'));
      const next = JSON.parse(await readFile(f.statePath, 'utf8'));
      expect(next.history.slice(0, -1)).toEqual(initial.history);

      expect(next).not.toHaveProperty('previousSessionDigest');
      expect((await readdir(join(f.scratch, 'agent-review'))).some(name => /^session-.*\.json$/.test(name))).toBe(false);
    }
  });
  it.each(['text conflict', 'clean overlap', 'admission machinery', 'disjoint'])('preflight refuses only a known conflict before review or costly verification: %s', async scenario => {
    const f = await fixture(); const session = await f.review();
    f.git('checkout', '-q', '--detach', f.base);
    if (scenario === 'text conflict') await writeFile(join(f.cwd, 'source.txt'), 'main conflicts\n');
    else if (scenario === 'clean overlap') await chmod(join(f.cwd, 'source.txt'), 0o755);
    else {
      const path = scenario === 'admission machinery' ? 'scripts/agent-review-admission.mjs' : 'other.txt';
      await mkdir(join(f.cwd, 'scripts'), { recursive: true });
      await writeFile(join(f.cwd, path), 'main addition\n'); f.git('add', path);
    }
    f.git('add', 'source.txt');
    f.git('commit', '-qm', 'main move');
    f.git('update-ref', 'refs/remotes/origin/main', f.git('rev-parse', 'HEAD'));
    f.git('checkout', '-q', '--detach', f.head);
    const run = vi.fn(async () => 0);
    const prepared = await readFile(f.statePath, 'utf8');
    const request = join(f.scratch, 'intent.json');
    if (scenario !== 'text conflict') {
      await expect(f.cli('prepare', request)).resolves.toBe(0);
      await expect(verifyCandidateCommand({ cwd: f.cwd, session, command: 'costly-check', run, env: {} })).resolves.toBe(0);
      await expect(f.cli('receipt', '12')).resolves.toBe(0);
      expect(run).toHaveBeenCalledTimes(1);
    } else {
      await expect(f.cli('prepare', request)).rejects.toThrow('merge_preflight');
      expect(await readFile(f.statePath, 'utf8')).toBe(prepared);
      await expect(verifyCandidateCommand({ cwd: f.cwd, session, command: 'costly-check', run, env: {} })).rejects.toThrow('merge_preflight');
      await expect(f.cli('receipt', '12')).rejects.toThrow('merge_preflight');
      expect(run).not.toHaveBeenCalled();
    }
  });
  it.each(['mechanical', 'extra merge edits', 'manual resolution', 'later repair', 'trailer-only', 'trailer after extra merge edits'])('preserves integration coverage and charges actual repairs: %s', async scenario => {
    const f = await fixture(); const prior = await f.review();
    f.git('checkout', '-q', '--detach', f.base);
    await mkdir(join(f.cwd, 'scripts'), { recursive: true });
    await writeFile(join(f.cwd, 'scripts/agent-review-extra.mjs'), 'main admission change\n');
    if (scenario === 'manual resolution') await writeFile(join(f.cwd, 'source.txt'), 'main conflicts\n');
    f.git('add', 'scripts/agent-review-extra.mjs', 'source.txt'); f.git('commit', '-qm', 'main machinery change');
    const main = f.git('rev-parse', 'HEAD'); f.git('update-ref', 'refs/remotes/origin/main', main);
    f.git('checkout', '-q', '--detach', f.head);
    const merge = () => f.git('merge', '--no-ff', '--no-commit', main);
    if (scenario === 'manual resolution') expect(merge).toThrow();
    else merge();
    if (['extra merge edits', 'manual resolution', 'trailer after extra merge edits'].includes(scenario)) await writeFile(join(f.cwd, 'source.txt'), 'new implementation\n');
    f.git('add', 'source.txt'); f.git('commit', '-qm', 'integrate main');
    const mergeHead = f.git('rev-parse', 'HEAD');
    if (scenario.startsWith('trailer')) f.git('commit', '--allow-empty', '-qm', trailerMessage);
    if (scenario === 'later repair') { await writeFile(join(f.cwd, 'source.txt'), 'later implementation\n'); f.commit(); }
    await f.cli('prepare', join(f.scratch, 'intent.json'));
    const next = JSON.parse(await readFile(f.statePath, 'utf8'));
    const mechanical = ['mechanical', 'trailer-only'].includes(scenario);

    expect(next.candidate.base).toBe(main);
    expect(next.candidate.head).toBe(f.git('rev-parse', 'HEAD'));
    expect(next.history.slice(0, -1)).toEqual(prior.history);
    if (scenario === 'later repair') expect(next.candidate).not.toHaveProperty('integration');
    else {
      expect(next.candidate.integration).toEqual({ base: f.base, head: f.head, tree: prior.candidate.tree, expires: prior.history.at(-1).at + 86400000, mechanical });
      await f.cli('prepare', join(f.scratch, 'intent.json'));
      expect(JSON.parse(await readFile(f.statePath, 'utf8'))).toEqual(next);
      const path = join(f.scratch, 'integration-report.json');
      await writeFile(path, JSON.stringify({ reviewer: 'fresh-integration-1', cold: true, verdict: 'PASS', tree: next.candidate.tree, findings: [], closes: [], documentation: 'Fixture assessment: reviewed canonical guidance and secondary examples; no impact.' }));
      await f.cli('record', path);
      await expect(f.cli('verify')).rejects.toThrow('2 independent PASS reports required');
      await writeFile(path, JSON.stringify({ reviewer: 'fresh-integration-2', cold: true, verdict: 'PASS', tree: next.candidate.tree, findings: [], closes: [], documentation: 'Fixture assessment: reviewed canonical guidance and secondary examples; no impact.' }));
      await f.cli('record', path);
      await expect(f.cli('verify')).resolves.toBe(0);
      if (scenario === 'trailer-only') {
        expect(next.candidate.head).not.toBe(mergeHead);
        expect(next.candidate.tree).toBe(f.git('rev-parse', `${mergeHead}^{tree}`));
        const reviewed = JSON.parse(await readFile(f.statePath, 'utf8'));
        const run = vi.fn(async () => 0);
        await expect(verifyCandidateCommand({ cwd: f.cwd, session: reviewed, command: 'focused-check', run, env: {} })).resolves.toBe(0);
        expect(run).toHaveBeenCalledOnce();
        await f.cli('receipt', '12');
        const body = vi.mocked(console.log).mock.calls.at(-1)![0];
        const receipt = parseReceipt(body);
        expect(receipt).toMatchObject({ head: next.candidate.head, tree: next.candidate.tree, risk: 'behavior', expires: next.candidate.integration.expires });
        const pr = { number: 12, state: 'open', draft: false, base: { ref: 'main' }, head: { sha: next.candidate.head } };
        const api = { get: vi.fn(async path => path.includes('/pulls/') ? pr : path.includes('/issues/') ? [{ id: 1, user: { login: 'review-owner', type: 'User' }, body }] : path.includes('/collaborators/') ? { permission: 'write' } : { object: { sha: main } }) };
        const runGit = vi.fn(async (cwd, ...args) => args.includes('fetch') ? '' : reviewGit(cwd, ...args));
        const groupHead = f.git('commit-tree', next.candidate.tree, '-p', main, '-p', next.candidate.head, '-m', 'queue group');
        for (const group of [false, true]) {
          const event = group ? { repository: { private: false }, action: 'checks_requested', merge_group: { head_ref: 'refs/heads/gh-readonly-queue/main/pr-12-abcdef', base_ref: 'refs/heads/main', head_sha: groupHead, base_sha: main } }
            : { repository: { private: false }, number: 12, pull_request: { head: pr.head } };
          await expect(waitNativeAdmission({ cwd: f.cwd, event, env: { GITHUB_REPOSITORY: 'openlup/openlup', GITHUB_EVENT_NAME: group ? 'merge_group' : 'pull_request' }, api, runGit })).resolves.toEqual(receipt);
        }
        // Equal trees never let the reviewed merge stand in for the actual tip.
        f.git('checkout', '-q', '--detach', mergeHead);
        await expect(f.cli('verify')).rejects.toThrow('candidate changed');
        await expect(f.cli('receipt', '12')).rejects.toThrow('candidate changed');
        await expect(waitNativeAdmission({ cwd: f.cwd, event: { repository: { private: false }, number: 12, pull_request: { head: pr.head } }, env: { GITHUB_REPOSITORY: 'openlup/openlup', GITHUB_EVENT_NAME: 'pull_request' }, api: { get: async path => path.includes('/pulls/') ? { ...pr, head: { sha: mergeHead } } : api.get(path) }, runGit })).rejects.toThrow('PR head changed');
      }
    }
  });
  it.each(['non-empty tip', 'two tips', 'other trailer', 'body text', 'NUL-hidden body', 'missing doc trailer', 'non-merge parent', 'reversed merge parents', 'wrong reviewed parent', 'wrong main parent', 'merge-on-top', 'changed intent', 'changed author'])('refuses trailer integration with %s', async scenario => {
    const f = await fixture(); const prior = await f.review();
    f.git('checkout', '-q', '--detach', f.base);
    await writeFile(join(f.cwd, 'main.txt'), 'main addition\n');
    f.git('add', 'main.txt'); f.git('commit', '-qm', 'main move');
    const main = f.git('rev-parse', 'HEAD'); f.git('update-ref', 'refs/remotes/origin/main', main);
    const tree = f.git('merge-tree', '--write-tree', f.head, main);
    const alternate = f.git('commit-tree', prior.candidate.tree, '-p', f.head, '-m', 'extra predecessor');
    const alternateMain = f.git('commit-tree', tree, '-p', main, '-m', 'extra main descendant');
    const parents = scenario === 'non-merge parent' ? [f.head]
      : scenario === 'reversed merge parents' ? [main, f.head]
        : scenario === 'wrong reviewed parent' ? [alternate, main]
          : scenario === 'wrong main parent' ? [f.head, alternateMain] : [f.head, main];
    const merge = f.git('commit-tree', tree, ...parents.flatMap(parent => ['-p', parent]), '-m', 'integrate main');
    f.git('checkout', '-q', '--detach', merge);
    let message = trailerMessage;
    if (scenario === 'other trailer') message += '\nReviewed-by: Someone';
    if (scenario === 'body text') message = message.replace('\n\n', '\n\nUnreviewed explanation\n\n');
    if (scenario === 'missing doc trailer') message = 'empty repair\n\nSigned-off-by: Fixture <fixture@example.invalid>';
    if (scenario === 'non-empty tip') await writeFile(join(f.cwd, 'source.txt'), 'changed tree\n');
    if (scenario === 'merge-on-top') {
      const head = f.git('commit-tree', tree, '-p', merge, '-p', alternate, '-m', message);
      f.git('checkout', '-q', '--detach', head);
    } else {
      f.git('add', 'source.txt'); f.git('commit', '--allow-empty', '-qm', message);
      if (scenario === 'two tips') f.git('commit', '--allow-empty', '-qm', message);
      if (scenario === 'NUL-hidden body') {
        // A literal Git object preserves bytes that pretty-printed %B can truncate.
        const raw = f.git('cat-file', 'commit', 'HEAD');
        const head = execFileSync('git', ['-C', f.cwd, 'hash-object', '--literally', '-t', 'commit', '-w', '--stdin'], { input: `${raw}\0\nUnreviewed hidden body\n`, encoding: 'utf8' }).trim();
        f.git('checkout', '-q', '--detach', head);
        expect(f.git('cat-file', 'commit', head)).toContain('\0\nUnreviewed hidden body');
      }
    }
    const request = join(f.scratch, 'intent.json');
    if (scenario === 'changed intent' || scenario === 'changed author') {
      await writeFile(request, JSON.stringify({ authorSessionId: scenario === 'changed author' ? 'different-author' : 'author', intent: scenario === 'changed intent' ? { ...intent, criteria: 'Different task' } : intent }));
      await expect(f.cli('prepare', request)).rejects.toThrow('author or intent changed');
      expect(JSON.parse(await readFile(f.statePath, 'utf8'))).toEqual(prior);
    } else {
      await f.cli('prepare', request);
      const next = JSON.parse(await readFile(f.statePath, 'utf8'));
      expect(next.candidate).not.toHaveProperty('integration');
      await expect(f.cli('verify')).rejects.toThrow('independent PASS');
    }
  });
  // Headers are outside the message allowlist; the synthetic signature is not verified here.
  // EOF whitespace is trimmed, while an interior CR is outside the LF trailer-line grammar.
  it.each([
    ['gpgsig header', 'gpgsig -----BEGIN PGP SIGNATURE-----\n \n synthetic-signature\n -----END PGP SIGNATURE-----', trailerMessage, 'utf8', true],
    ['non-UTF-8 encoding header', 'encoding ISO-8859-1', trailerMessage.replace('current guidance', 'current café guidance'), 'latin1', true],
    ['extra header', 'x-extra fixture', trailerMessage, 'utf8', true],
    ['header continuation lines', 'x-extra first\n continued value\n \n last value', trailerMessage, 'utf8', true],
    ['trailer trailing whitespace', '', trailerMessage.replace('\nSigned-off-by:', ' \t\nSigned-off-by:'), 'utf8', true],
    ['interior CRLF trailer line', '', trailerMessage.replace('\nSigned-off-by:', '\r\nSigned-off-by:'), 'utf8', false],
    ['CRLF message lines', '', trailerMessage.replaceAll('\n', '\r\n'), 'utf8', false],
    ['final sign-off CRLF', '', `${trailerMessage}\r\n`, 'utf8', true],
  ] as const)('classifies a raw trailer tip with %s', async (_name, extraHeaders, message, encoding, accepted) => {
    const f = await fixture(); const prior = await f.review();
    f.git('checkout', '-q', '--detach', f.base);
    await writeFile(join(f.cwd, 'main.txt'), 'main addition\n');
    f.git('add', 'main.txt'); f.git('commit', '-qm', 'main move');
    const main = f.git('rev-parse', 'HEAD'); f.git('update-ref', 'refs/remotes/origin/main', main);
    const tree = f.git('merge-tree', '--write-tree', f.head, main);
    const merge = f.git('commit-tree', tree, '-p', f.head, '-p', main, '-m', 'integrate main');
    const headers = [`tree ${tree}`, `parent ${merge}`, 'author Fixture <fixture@example.invalid> 1000000000 +0000', 'committer Fixture <fixture@example.invalid> 1000000000 +0000', extraHeaders].filter(Boolean).join('\n');
    const raw = Buffer.concat([Buffer.from(`${headers}\n\n`), Buffer.from(`${message}\n`, encoding)]);
    const head = execFileSync('git', ['-C', f.cwd, 'hash-object', '--literally', '-t', 'commit', '-w', '--stdin'], { input: raw, encoding: 'utf8' }).trim();
    f.git('checkout', '-q', '--detach', head);
    await f.cli('prepare', join(f.scratch, 'intent.json'));
    const next = JSON.parse(await readFile(f.statePath, 'utf8'));
    expect(next.candidate.head).toBe(head);
    expect(next.candidate.tree).toBe(tree);
    expect(next.history.slice(0, -1)).toEqual(prior.history);
    expect(Boolean(next.candidate.integration)).toBe(accepted);
    if (accepted) expect(next.candidate.integration).toMatchObject({ head: f.head, mechanical: true, expires: prior.history.at(-1).at + 86400000 });
    await expect(f.cli('verify')).rejects.toThrow('independent PASS');
  });
  it('requires full local review for an exact merge of an unlanded stacked predecessor', async () => {
    const f = await fixture(); await f.review();
    f.git('checkout', '-q', '--detach', f.base);
    await writeFile(join(f.cwd, 'predecessor.txt'), 'unlanded predecessor\n');
    f.git('add', 'predecessor.txt'); f.git('commit', '-qm', 'predecessor');
    const predecessor = f.git('rev-parse', 'HEAD');
    f.git('checkout', '-q', '--detach', f.head); f.git('merge', '--no-ff', '-qm', 'integrate predecessor', predecessor);
    const env = { CODEX_THREAD_ID: 'author', OPENLUP_STACK_BASE: predecessor };
    await f.stamp();
    await sessionMain(['prepare', join(f.scratch, 'intent.json')], { cwd: f.cwd, env });
    const session = JSON.parse(await readFile(f.statePath, 'utf8'));
    expect(session.candidate.base).toBe(predecessor);
    expect(session.candidate).not.toHaveProperty('integration');
    await expect(sessionMain(['verify'], { cwd: f.cwd, env })).rejects.toThrow('independent PASS');
    const path = join(f.scratch, 'full-stack-report.json');
    await writeFile(path, JSON.stringify({ reviewer: 'full-stack-reviewer', cold: true, verdict: 'PASS', tree: session.candidate.tree, findings: [], closes: [], documentation: 'Fixture assessment: reviewed canonical guidance and secondary examples; no impact.' }));
    await sessionMain(['record', path], { cwd: f.cwd, env });
    await expect(sessionMain(['verify'], { cwd: f.cwd, env })).resolves.toBe(0);
  });
  it('keeps local stack review available before its pinned predecessor lands', async () => {
    const f = await fixture();
    await writeFile(join(f.cwd, 'source.txt'), 'upper change\n'); f.commit();
    const head = f.git('rev-parse', 'HEAD');
    f.git('checkout', '-q', '--detach', f.base);
    await writeFile(join(f.cwd, 'source.txt'), 'conflicting main\n'); f.commit();
    f.git('update-ref', 'refs/remotes/origin/main', f.git('rev-parse', 'HEAD'));
    f.git('checkout', '-q', '--detach', head);
    const env = { OPENLUP_STACK_BASE: f.head };
    const candidate = await captureSessionCandidate(f.cwd, undefined, { env });
    await expect(assertMergePreflight(f.cwd, candidate, { env })).resolves.toBeUndefined();
    await expect(assertMergePreflight(f.cwd, candidate, { env: {} })).rejects.toThrow('merge_preflight');
    const request = join(f.scratch, 'stack-intent.json');
    await writeFile(request, JSON.stringify({ authorSessionId: 'author', intent }));
    await f.stamp();
    await expect(sessionMain(['prepare', request], { cwd: f.cwd, env })).resolves.toBe(0);
    let session = JSON.parse(await readFile(f.statePath, 'utf8'));
    session = recordReport(session, { reviewer: 'stack-reviewer', cold: true, verdict: 'PASS', tree: session.candidate.tree, findings: [], closes: [], documentation: 'Fixture assessment: reviewed canonical guidance and secondary examples; no impact.' }, Date.now());
    const run = vi.fn(async () => 0);
    await expect(verifyCandidateCommand({ cwd: f.cwd, session, env, command: 'stack-check', run })).resolves.toBe(0);
    expect(run).toHaveBeenCalledTimes(1);
  });
  it('carries over a clean merge of export additions to the same package manifest with real Git', async () => {
    const f = await fixture(); const path = 'packages/p/package.json';
    await mkdir(join(f.cwd, 'packages/p'), { recursive: true });
    const manifest = { name: '@openlup/p', exports: { '.': './index.js', './middle': './middle.js', './last': './last.js' } };
    const writeManifest = value => writeFile(join(f.cwd, path), `${JSON.stringify(value, null, 2)}\n`);
    await writeManifest(manifest); f.git('add', path); f.git('commit', '-qm', 'base manifest');
    const base = f.git('rev-parse', 'HEAD');
    await writeManifest({ ...manifest, exports: { ...manifest.exports, './b': './b.js' } });
    f.git('add', path); f.git('commit', '-qm', 'PR export addition');
    const head = f.git('rev-parse', 'HEAD'); const tree = f.git('rev-parse', 'HEAD^{tree}');
    f.git('checkout', '-q', '--detach', base);
    await writeManifest({ ...manifest, exports: { './a': './a.js', ...manifest.exports } });
    f.git('add', path); f.git('commit', '-qm', 'main export addition');
    const queueBase = f.git('rev-parse', 'HEAD');
    const groupTree = f.git('merge-tree', '--write-tree', queueBase, head);
    const decision = await carryOverSourceReview(f.cwd, { base, head, tree, changedPaths: [path] }, { base: queueBase, tree: groupTree });
    expect(decision).toEqual({ ok: true, code: 'reviewed', reason: 'clean merge of the reviewed change' });
  });
  it('hosted wait admits in one fake API poll and verify-command runs only its stub command', async () => {
    const f = await fixture(); const candidate = await captureSessionCandidate(f.cwd, undefined, { env: {} });
    const now = Date.now(); let session = prepareCandidate(null, { ...candidate, intent, authorSessionId: 'author' }, now);
    session = recordReport(session, { reviewer: 'reviewer', cold: true, tree: candidate.tree, verdict: 'PASS', findings: [], closes: [], documentation: 'Fixture assessment: reviewed canonical guidance and secondary examples; no impact.' }, now);
    const receipt = receiptSummary(session, 12, now);
    const pr = { number: 12, state: 'open', draft: false, base: { ref: 'main' }, head: { sha: f.head } };
    const api = { get: vi.fn(async path => path.includes('/pulls/') ? pr : path.includes('/collaborators/') ? { permission: 'admin' } : path.includes('/issues/') ? [{ id: 1, user: { login: 'review-owner', type: 'User' }, author_association: 'CONTRIBUTOR', body: `${RECEIPT_MARKER}\n\`\`\`json\n${JSON.stringify(receipt)}\n\`\`\`` }] : { object: { sha: f.base } }) };
    const runGit = vi.fn(async (cwd, ...args) => {
      if (args.includes('fetch')) { expect(args).toEqual(['-c', 'transfer.fsckObjects=true', 'fetch', '--no-tags', '--no-write-fetch-head', 'origin', f.base, f.head]); return ''; }
      return reviewGit(cwd, ...args);
    });
    const sleep = vi.fn();
    await waitNativeAdmission({ cwd: f.cwd, event: { number: 12, repository: { private: false }, pull_request: { head: { sha: f.head } } }, env: { GITHUB_REPOSITORY: 'openlup/openlup', GITHUB_EVENT_NAME: 'pull_request' }, api, runGit, sleep });
    expect(sleep).not.toHaveBeenCalled(); expect(console.log).toHaveBeenLastCalledWith(expect.stringContaining('reviewed PR head'));
    const run = vi.fn(async () => 0);
    const snapshot = (cwd, base) => captureSessionCandidate(cwd, base, { env: {} });
    await expect(verifyCandidateCommand({ cwd: f.cwd, session, command: 'stub-check', args: ['arg'], env: {}, run, snapshot })).resolves.toBe(0);
    expect(run).toHaveBeenCalledWith('stub-check', ['arg'], f.cwd, expect.objectContaining({ OPENLUP_HEAVY_ACTIVE: f.cwd }));
    await expect(verifyCandidateCommand({ cwd: f.cwd, session, command: 'stub', env: { AI_RESOURCE_GATE_ACTIVE: '1' }, run })).rejects.toThrow('nested');
    const frozen = async () => candidate;
    const broker = join(f.scratch, 'ai-resource-gate'); await writeFile(broker, 'stub'); await chmod(broker, 0o700);
    await expect(verifyCandidateCommand({ cwd: f.cwd, session, command: 'stub', resource: 'openlup:coverage', env: { PATH: f.scratch }, run, snapshot: frozen })).resolves.toBe(0);
    expect(run).toHaveBeenLastCalledWith(broker, ['run', '--wait', '--queue-timeout', '300', '--execution-timeout', '900', expect.stringMatching(/^openlup:coverage:wt[0-9]+$/u), '--', 'stub'], f.cwd, expect.any(Object));
    const untouched = vi.fn();
    await expect(verifyCandidateCommand({ cwd: f.cwd, session, command: 'stub', env: {}, run: untouched, snapshot: async () => ({ ...candidate, clean: false }) })).rejects.toThrow('dirty');
    expect(untouched).not.toHaveBeenCalled();
    let samples = 0;
    await expect(verifyCandidateCommand({ cwd: f.cwd, session, command: 'stub', env: {}, run, snapshot: async () => ++samples === 1 ? candidate : { ...candidate, tree: 'e'.repeat(40) } })).rejects.toThrow('stale');
    const pin = 'e'.repeat(40);
    const pinGit = vi.fn(async (_cwd, ...args) => args[0] === 'merge-base' && args[1] === '--all' ? f.base : args[0] === 'rev-parse' ? (args.at(-1).includes('tree') ? candidate.tree : f.head) : '');
    await expect(captureSessionCandidate(f.cwd, pin, { env: { OPENLUP_STACK_BASE: pin }, runGit: pinGit })).resolves.toMatchObject({ base: pin });
    expect(pinGit.mock.calls).toContainEqual([f.cwd, 'merge-base', '--is-ancestor', f.base, pin]);
    expect(pinGit.mock.calls).toContainEqual([f.cwd, 'merge-base', '--is-ancestor', pin, f.head]);
    await expect(captureSessionCandidate(f.cwd, pin, { env: {}, runGit: pinGit })).rejects.toThrow('fork point changed');
    await expect(captureSessionCandidate(f.cwd, undefined, { env: { OPENLUP_STACK_BASE: 'bad' }, runGit: pinGit })).rejects.toThrow('full commit digest');
  });
  it('supports --help without a session or directory creation and status --explain without writing Git objects or state', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const empty = await mkdtemp(join(tmpdir(), 'native-review-help-')); directories.push(empty);
    await expect(sessionMain(['--help'], { cwd: empty, env: {} })).resolves.toBe(0);
    expect(console.log).toHaveBeenLastCalledWith(expect.stringContaining('status [--explain]'));
    expect(await readdir(empty)).toEqual([]);
    await expect(sessionMain(['--help', 'extra'], { cwd: empty, env: {} })).rejects.toThrow('without extra arguments');

    const f = await fixture(); const session = await f.review();
    const listObjects = async (dir: string): Promise<string[]> => {
      const entries = await readdir(dir, { withFileTypes: true });
      const nested = await Promise.all(entries.map(entry => entry.isDirectory() ? listObjects(join(dir, entry.name)) : [join(dir, entry.name)]));
      return nested.flat().sort();
    };
    const objectsBefore = await listObjects(join(f.cwd, '.git', 'objects'));
    const sessionBytesBefore = await readFile(f.statePath, 'utf8');
    await expect(f.cli('status')).resolves.toBe(0);
    expect(JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0])).toEqual(session);
    await expect(f.cli('status', '--explain')).resolves.toBe(0);
    const explained = JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0]);
    expect(explained).toMatchObject({
      version: 2, status: 'verify_required', verified: false,
      candidate: { status: 'clean', matchesSession: true, clean: true, stale: false },
      requirements: { floor: 1, acceptedReports: 1, missingReports: 0, reviewers: ['cold-reviewer'] },
      openFindings: [],
    });
    await writeFile(join(f.cwd, 'source.txt'), 'dirty working tree\n');
    await expect(f.cli('status', '--explain')).resolves.toBe(0);
    const dirtyExplained = JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0]);
    expect(dirtyExplained).toMatchObject({
      status: 'dirty', verified: false,
      candidate: { status: 'dirty', matchesSession: false, clean: false, stale: false },
    });
    expect(await listObjects(join(f.cwd, '.git', 'objects'))).toEqual(objectsBefore);
    expect(await readFile(f.statePath, 'utf8')).toBe(sessionBytesBefore);
    expect(await readdir(join(f.scratch, 'agent-review'))).toEqual(['session.json']);
    await expect(f.cli('status', '--unknown')).rejects.toThrow('use status [--explain]');
  });

  it('keeps review verification separate from merge preflight after a conflicting main move', async () => {
    const f = await fixture();
    await f.review();
    f.git('checkout', '-q', '--detach', f.base);
    await writeFile(join(f.cwd, 'source.txt'), 'conflicting main change\n');
    f.commit();
    f.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    f.git('checkout', '-q', 'main');

    await expect(f.cli('status', '--explain')).resolves.toBe(0);
    const explained = JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0]);
    expect(explained).toMatchObject({
      status: 'verify_required',
      verified: false,
      mergePreflight: { status: 'not_checked', checkedBy: 'receipt' },
    });
    expect(explained.nextAction).toContain('verify to confirm');
    expect(explained.nextAction).not.toContain('merge preflight');
    expect(explained.verifyChecksPending).not.toContainEqual(expect.stringMatching(/merge preflight/u));
    await expect(f.cli('verify')).resolves.toBe(0);
    expect(console.log).toHaveBeenLastCalledWith('reviewed');
    await expect(f.cli('receipt', '12')).rejects.toThrow('merge_preflight: candidate conflicts with origin/main');
  });

  it('explains that rebased history needs a fresh preparation and full review', async () => {
    const f = await fixture();
    await f.review();
    f.git('checkout', '-q', '--detach', f.base);
    await writeFile(join(f.cwd, 'source.txt'), 'rebased change\n');
    f.commit();

    await expect(f.cli('status', '--explain')).resolves.toBe(0);
    const explained = JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0]);
    expect(explained).toMatchObject({ status: 'stale', verified: false });
    expect(explained.nextAction).toContain('prepare --new');
    expect(explained.nextAction).toContain('full review');
    const intentPath = join(f.scratch, 'intent.json');
    await expect(f.cli('prepare', intentPath)).rejects.toThrow('rebased history; use prepare --new');
    await expect(f.cli('prepare', '--new', intentPath)).resolves.toBe(0);
    await expect(f.cli('verify')).rejects.toThrow('independent PASS reports required');
  });

  it('allows two parallel reviewers in a v3 floor-2 prepare round to close the same open finding via CLI and refuses closure in the next round', async () => {
    const f = await fixture('native-review-v3-');
    // Enable v3 review rules on base main so verify runs both validateHistory and validateEconomySession.
    f.git('checkout', '-q', '--detach', f.base);
    await mkdir(join(f.cwd, 'scripts'), { recursive: true });
    await writeFile(join(f.cwd, 'scripts/agent-review-decide.mjs'), 'export const REVIEW_RULES_VERSION = 3;\n');
    f.git('add', 'scripts/agent-review-decide.mjs');
    f.git('commit', '-qm', 'enable v3 rules on main');
    const v3Base = f.git('rev-parse', 'HEAD');
    f.git('update-ref', 'refs/remotes/origin/main', v3Base);
    await writeFile(join(f.cwd, 'source.txt'), 'reviewed v3\n');
    f.commit();

    const request = join(f.scratch, 'behavior-intent.json');
    await writeFile(request, JSON.stringify({ intent: { risk: 'behavior', criteria: 'Verify v3 parallel card closure' } }));
    await f.cli('prepare', request);
    const round1 = JSON.parse(await readFile(f.statePath, 'utf8'));
    expect(round1.version).toBe(3);
    const reportPath = join(f.scratch, 'report.json');
    const writeReport = (payload: Record<string, unknown>) => writeFile(reportPath, JSON.stringify({
      cold: true, verdict: 'PASS', findings: [], closes: [],
      documentation: 'Fixture assessment: reviewed canonical guidance and secondary examples; no impact.',
      ...payload,
    }));

    await writeReport({
      reviewer: 'reviewer-a', verdict: 'FAIL', tree: round1.candidate.tree,
      findings: [{ id: 'A-1', summary: 'needs guard', material: true }],
    });
    await f.cli('record', reportPath);
    await writeReport({ reviewer: 'reviewer-b', verdict: 'FAIL', tree: round1.candidate.tree });
    await f.cli('record', reportPath);

    // Repair touches a protected path so the v3 repair-delta floor is 2.
    await writeFile(join(f.cwd, 'scripts/agent-review-extra.mjs'), 'export const guarded = true;\n');
    f.git('add', 'scripts/agent-review-extra.mjs');
    f.git('commit', '-qm', 'repair on protected path');
    await f.cli('prepare', request);
    const round2 = JSON.parse(await readFile(f.statePath, 'utf8'));
    expect(round2.version).toBe(3);
    expect(round2.candidate.coverage).toMatchObject({ kind: 'repair', proof: { paths: ['scripts/agent-review-extra.mjs'] } });

    const delta = round2.candidate.coverage.delta;
    await writeReport({ reviewer: 'reviewer-g', tree: round2.candidate.tree, ordinary: true, delta, closes: ['A-1'] });
    await expect(f.cli('record', reportPath)).resolves.toBe(0);
    await writeReport({ reviewer: 'reviewer-h', tree: round2.candidate.tree, ordinary: true, delta, closes: ['A-1'] });
    await expect(f.cli('record', reportPath)).resolves.toBe(0);

    await expect(f.cli('status', '--explain')).resolves.toBe(0);
    const explained = JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0]);
    expect(explained).toMatchObject({
      version: 3, status: 'verify_required', openFindings: [],
      requirements: { scope: 'repair-delta', floor: 2, acceptedReports: 2, missingReports: 0, reviewers: ['reviewer-g', 'reviewer-h'] },
      regroupAdvisory: { triggered: false, nonConvergingCycles: 0, reason: null },
    });
    await expect(f.cli('verify')).resolves.toBe(0);
    await expect(f.cli('receipt', '12')).resolves.toBe(0);
    const body = vi.mocked(console.log).mock.calls.at(-1)![0];
    expect(body).toContain(COMPRESSED_RECEIPT_MARKER);
    const parsed = parseReceipt(body);
    expect(parsed?.version).toBe(3);
    expect(admit({ receipt: parsed, observed: { ...round2.candidate, pr: 12, baseValid: true }, now: Date.now() })).toEqual({
      ok: true, code: 'reviewed', reason: 'reviewed',
    });

    await writeFile(join(f.cwd, 'source.txt'), 'follow-up\n');
    f.commit();
    await f.cli('prepare', request);
    const round3 = JSON.parse(await readFile(f.statePath, 'utf8'));
    await writeReport({ reviewer: 'reviewer-i', tree: round3.candidate.tree, closes: ['A-1'] });
    await expect(f.cli('record', reportPath)).rejects.toThrow('closes must name open material findings');
  });

  it('enforces REGROUP_REQUIRED in prepare after two non-converging cycles, unblocks via regroup --summary even when dirty/stale, and never blocks --new, main merges, or admission', async () => {
    const f = await fixture('native-review-regroup-');
    f.git('checkout', '-q', '--detach', f.base);
    await mkdir(join(f.cwd, 'scripts'), { recursive: true });
    await writeFile(join(f.cwd, 'scripts/agent-review-decide.mjs'), 'export const REVIEW_RULES_VERSION = 3;\n');
    f.git('add', 'scripts/agent-review-decide.mjs');
    f.git('commit', '-qm', 'enable v3 rules on main');
    const v3Base = f.git('rev-parse', 'HEAD');
    f.git('update-ref', 'refs/remotes/origin/main', v3Base);
    await writeFile(join(f.cwd, 'source.txt'), 'v3 branch start\n');
    f.commit();

    const request = join(f.scratch, 'regroup-intent.json');
    await writeFile(request, JSON.stringify({ intent: { risk: 'routine', criteria: 'Exercise hard regroup gate' } }));
    const reportPath = join(f.scratch, 'report.json');
    const writeReport = (payload: Record<string, unknown>) => writeFile(reportPath, JSON.stringify({
      cold: true, verdict: 'PASS', findings: [], closes: [],
      documentation: 'Fixture assessment: reviewed canonical guidance and secondary examples; no impact.',
      ...payload,
    }));

    // Cycle 0: opens F1 (0 -> 1).
    await f.cli('prepare', request);
    let session = JSON.parse(await readFile(f.statePath, 'utf8'));
    await writeReport({ reviewer: 'rg-r0', verdict: 'FAIL', tree: session.candidate.tree, findings: [{ id: 'F1', summary: 'invariant missing', material: true }] });
    await f.cli('record', reportPath);

    // Cycle 1: F1 persists (1 -> 1) -> 1 non-converging cycle.
    await writeFile(join(f.cwd, 'source.txt'), 'attempt 1\n');
    f.commit();
    await f.cli('prepare', request);
    session = JSON.parse(await readFile(f.statePath, 'utf8'));
    await writeReport({ reviewer: 'rg-r1', verdict: 'FAIL', tree: session.candidate.tree });
    await f.cli('record', reportPath);

    // Cycle 2: F1 persists and F2 opens (1 -> 2) -> 2 non-converging cycles -> triggers!
    await writeFile(join(f.cwd, 'source.txt'), 'attempt 2\n');
    f.commit();
    await f.cli('prepare', request);
    session = JSON.parse(await readFile(f.statePath, 'utf8'));
    await writeReport({ reviewer: 'rg-r2', verdict: 'FAIL', tree: session.candidate.tree, findings: [{ id: 'F2', summary: 'second defect', material: true }] });
    await f.cli('record', reportPath);

    // Committing a 3rd repair triggers REGROUP_REQUIRED on prepare.
    await writeFile(join(f.cwd, 'source.txt'), 'attempt 3\n');
    f.commit();
    await expect(f.cli('prepare', request)).rejects.toThrow('REGROUP_REQUIRED');

    // --new is never blocked by REGROUP_REQUIRED (test on a disposable session copy or check main merge).
    // Verify regroup validation refuses bad arguments, and succeeds even when the checkout is both stale (new commit) and dirty.
    await writeFile(join(f.cwd, 'source.txt'), 'dirty uncommitted edit\n');
    await expect(f.cli('regroup')).rejects.toThrow('use regroup --summary <note>');
    await expect(f.cli('regroup', '--summary', '   ')).rejects.toThrow('use regroup --summary <note>');
    await expect(f.cli('regroup', '--summary', 'root cause', '--extra')).rejects.toThrow('use regroup --summary <note>');
    await expect(f.cli('regroup', '--summary', 'Identified root cause; unifying clamp boundary')).resolves.toBe(0);

    // Restore clean committed state and confirm prepare now succeeds and completes review + receipt + hosted admission.
    f.git('checkout', '--', 'source.txt');
    await expect(f.cli('prepare', request)).resolves.toBe(0);
    session = JSON.parse(await readFile(f.statePath, 'utf8'));
    await writeReport({ reviewer: 'rg-r3', verdict: 'PASS', tree: session.candidate.tree, closes: ['F1', 'F2'] });
    await f.cli('record', reportPath);
    await expect(f.cli('verify')).resolves.toBe(0);
    await expect(f.cli('receipt', '12')).resolves.toBe(0);
    const body = vi.mocked(console.log).mock.calls.at(-1)![0];
    const parsed = parseReceipt(body);
    expect(admit({ receipt: parsed, observed: { ...session.candidate, pr: 12, baseValid: true }, now: Date.now() })).toEqual({
      ok: true, code: 'reviewed', reason: 'reviewed',
    });

    // Also prove prepare --new and landing/main base moves are never blocked even when regroupAdvisory is triggered.
    await writeReport({ reviewer: 'rg-r4', verdict: 'FAIL', tree: session.candidate.tree, findings: [{ id: 'F3', summary: 'new issue', material: true }] });
    // Note: cannot record on same tree after PASS without new commit; advance 2 non-converging cycles cleanly.
    for (const [idx, text] of ['loop a', 'loop b'].entries()) {
      await writeFile(join(f.cwd, 'source.txt'), text + '\n');
      f.commit();
      await f.cli('prepare', request);
      session = JSON.parse(await readFile(f.statePath, 'utf8'));
      await writeReport({
        reviewer: `rg-loop-${idx}`, verdict: 'FAIL', tree: session.candidate.tree,
        findings: idx === 0 ? [{ id: 'F3', summary: 'persist 3', material: true }] : [{ id: 'F4', summary: 'persist 4', material: true }],
      });
      await f.cli('record', reportPath);
    }
    await writeFile(join(f.cwd, 'source.txt'), 'loop c\n');
    f.commit();
    await f.cli('prepare', request);
    session = JSON.parse(await readFile(f.statePath, 'utf8'));
    await writeReport({ reviewer: 'rg-loop-2', verdict: 'FAIL', tree: session.candidate.tree });
    await f.cli('record', reportPath);
    // Now triggered again; verify base move (merge main) is NOT blocked on prepare!
    const headBeforeMerge = f.git('rev-parse', 'HEAD');
    f.git('checkout', '-q', '--detach', v3Base);
    await writeFile(join(f.cwd, 'main-extra.txt'), 'main move\n');
    f.git('add', 'main-extra.txt');
    f.git('commit', '-qm', 'main move');
    const newMain = f.git('rev-parse', 'HEAD');
    f.git('update-ref', 'refs/remotes/origin/main', newMain);
    f.git('checkout', '-q', '--detach', headBeforeMerge);
    f.git('merge', '--no-ff', '-qm', 'merge main', newMain);
    await expect(f.cli('prepare', request)).resolves.toBe(0);
    // And prepare --new works too.
    await writeFile(join(f.cwd, 'source.txt'), 'fresh start\n');
    f.commit();
    await expect(f.cli('prepare', '--new', request)).resolves.toBe(0);

    // On a floor-2 session, abandoning two consecutive partial 1-FAIL rounds triggers REGROUP_REQUIRED on the 3rd prepare,
    // while status --explain keeps waiting for the 2nd reviewer on the trailing partial round before prepare is called.
    const f2 = await fixture('native-review-regroup-f2-');
    f2.git('checkout', '-q', '--detach', f2.base);
    await mkdir(join(f2.cwd, 'scripts'), { recursive: true });
    await writeFile(join(f2.cwd, 'scripts/agent-review-decide.mjs'), 'export const REVIEW_RULES_VERSION = 3;\n');
    f2.git('add', 'scripts/agent-review-decide.mjs');
    f2.git('commit', '-qm', 'enable v3 rules on main');
    f2.git('update-ref', 'refs/remotes/origin/main', f2.git('rev-parse', 'HEAD'));
    const f2Request = join(f2.scratch, 'f2-intent.json');
    await writeFile(f2Request, JSON.stringify({ intent: { risk: 'behavior', criteria: 'Exercise partial floor-2 regroup guard' } }));
    const f2Report = join(f2.scratch, 'f2-report.json');
    const writeF2Report = (payload: Record<string, unknown>) => writeFile(f2Report, JSON.stringify({
      cold: true, verdict: 'PASS', findings: [], closes: [],
      documentation: 'Fixture assessment: reviewed canonical guidance; no impact.',
      ...payload,
    }));

    await writeFile(join(f2.cwd, 'source.txt'), 'floor2 start\n');
    f2.commit();
    await f2.cli('prepare', f2Request);
    let f2Session = JSON.parse(await readFile(f2.statePath, 'utf8'));
    await writeF2Report({ reviewer: 'f2-0a', verdict: 'FAIL', tree: f2Session.candidate.tree, findings: [{ id: 'F2-1', summary: 'floor2 defect', material: true }] });
    await f2.cli('record', f2Report);
    await writeF2Report({ reviewer: 'f2-0b', verdict: 'FAIL', tree: f2Session.candidate.tree });
    await f2.cli('record', f2Report);

    await writeFile(join(f2.cwd, 'source.txt'), 'floor2 cycle 1\n');
    f2.commit();
    await f2.cli('prepare', f2Request);
    f2Session = JSON.parse(await readFile(f2.statePath, 'utf8'));
    await writeF2Report({ reviewer: 'f2-1a', verdict: 'FAIL', tree: f2Session.candidate.tree });
    await f2.cli('record', f2Report);

    await writeFile(join(f2.cwd, 'source.txt'), 'floor2 cycle 2\n');
    f2.commit();
    await f2.cli('prepare', f2Request);
    f2Session = JSON.parse(await readFile(f2.statePath, 'utf8'));
    await writeF2Report({ reviewer: 'f2-2a', verdict: 'FAIL', tree: f2Session.candidate.tree });
    await f2.cli('record', f2Report);
    await f2.cli('status', '--explain');
    expect(JSON.parse(vi.mocked(console.log).mock.lastCall![0]).regroupAdvisory).toMatchObject({
      triggered: false, nonConvergingCycles: 1,
    });

    await writeFile(join(f2.cwd, 'source.txt'), 'floor2 cycle 3\n');
    f2.commit();
    await expect(f2.cli('prepare', f2Request)).rejects.toThrow('REGROUP_REQUIRED');
  });

  it('hardens CLI defer --to targets and requires cold PASS acceptsDefer confirmation before verify', async () => {
    const f = await fixture('native-review-defer-');
    f.git('checkout', '-q', '--detach', f.base);
    await mkdir(join(f.cwd, 'scripts'), { recursive: true });
    await writeFile(join(f.cwd, 'scripts/agent-review-decide.mjs'), 'export const REVIEW_RULES_VERSION = 3;\n');
    f.git('add', 'scripts/agent-review-decide.mjs');
    f.git('commit', '-qm', 'enable v3 rules on main');
    const v3Base = f.git('rev-parse', 'HEAD');
    f.git('update-ref', 'refs/remotes/origin/main', v3Base);
    await writeFile(join(f.cwd, 'source.txt'), 'defer v3\n');
    f.commit();

    const request = join(f.scratch, 'intent.json');
    await writeFile(request, JSON.stringify({ intent: { risk: 'routine', criteria: 'Exercise defer hardening' } }));
    await f.cli('prepare', request);
    const session = JSON.parse(await readFile(f.statePath, 'utf8'));
    const reportPath = join(f.scratch, 'report.json');
    await writeFile(reportPath, JSON.stringify({
      reviewer: 'def-r1', cold: true, verdict: 'FAIL', tree: session.candidate.tree,
      findings: [{ id: 'DF-1', summary: 'deferrable follow-up', material: true }], closes: [],
      documentation: 'Fixture assessment: reviewed canonical guidance; no impact.',
    }));
    await f.cli('record', reportPath);

    await expect(f.cli('defer', 'DF-1', '--to', 'later', '--decision', 'OPT-09', '--reason', 'vague target'))
      .rejects.toThrow('defer target must reference a structured issue');
    await expect(f.cli('defer', 'DF-1', '--to', '#123', '--decision', 'OPT-09', '--reason', 'tracked in #123'))
      .resolves.toBe(0);

    await f.cli('status', '--explain');
    expect(JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0])).toMatchObject({
      status: 'needs_agent_review',
      openFindings: [],
      unconfirmedDefers: [{ id: 'DF-1', target: '#123', decision: 'OPT-09' }],
    });

    await writeFile(reportPath, JSON.stringify({
      reviewer: 'def-r2', cold: true, verdict: 'PASS', tree: session.candidate.tree,
      findings: [], closes: [],
      documentation: 'Fixture assessment: reviewed canonical guidance; no impact.',
    }));
    await f.cli('record', reportPath);
    await expect(f.cli('verify')).rejects.toThrow('confirm every deferred material finding in a cold PASS report (acceptsDefer)');

    await writeFile(reportPath, JSON.stringify({
      reviewer: 'def-r3', cold: true, verdict: 'PASS', tree: session.candidate.tree,
      findings: [], closes: [], acceptsDefer: ['DF-1'],
      documentation: 'Fixture assessment: reviewed canonical guidance; confirmed deferral DF-1.',
    }));
    await f.cli('record', reportPath);
    await expect(f.cli('verify')).resolves.toBe(0);
    await expect(f.cli('receipt', '12')).resolves.toBe(0);
    const deferReceiptBody = vi.mocked(console.log).mock.calls.at(-1)![0];
    expect(deferReceiptBody).toContain('Deferred cards: DF-1 to ?123 · OPT-09');
    const parsedDeferReceipt = parseReceipt(deferReceiptBody);
    expect(admit({ receipt: parsedDeferReceipt, observed: { ...session.candidate, pr: 12, baseValid: true }, now: Date.now() })).toEqual({
      ok: true, code: 'reviewed', reason: 'reviewed',
    });
    expect(parsedDeferReceipt.session.history.find((e: { type: string }) => e.type === 'defer')).toMatchObject({
      findingId: 'DF-1', target: '#123', decision: 'OPT-09',
    });
  });
});
