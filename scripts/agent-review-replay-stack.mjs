import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { env as processEnvironment } from 'node:process';
import { pathToFileURL } from 'node:url';
import { captureSessionCandidate, git } from './agent-review-session.mjs';
import { readCommits, SIGN_OFF, signOffVerdict } from './dco-signoff-check.ts';
import { graphRead, githubRead } from './merge-queue-churn.mjs';

// A squash leaves the predecessor outside main's ancestry. Never rebase a
// reviewed branch or transfer its receipt. Publish nothing from this helper.
export async function replayStack(cwd, args, { pin = processEnvironment.OPENLUP_STACK_BASE, read } = {}) {
  const [number, head, branch] = args;
  const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/u.test(value);
  if (args.length !== 3 || !/^[1-9][0-9]*$/u.test(number) || !Number.isSafeInteger(Number(number)) ||
      !sha(head) || !sha(pin) || !branch || branch.startsWith('-')) {
    throw new Error('landing: set OPENLUP_STACK_BASE and use node scripts/agent-review-replay-stack.mjs <predecessor PR> <child SHA> <new branch>');
  }
  const run = async (...argv) => (await git(cwd, ...argv)).trim();
  if (await run('check-ref-format', '--branch', branch) !== branch) throw new Error('landing: use a literal branch name');
  if (await run('rev-parse', '--is-shallow-repository') !== 'false') throw new Error('landing: stack replay requires full history');
  const main = await run('rev-parse', '--verify', 'refs/remotes/origin/main^{commit}');
  const verifyCheckout = async () => {
    const candidate = await captureSessionCandidate(cwd, pin, { env: { OPENLUP_STACK_BASE: pin } });
    if (!candidate.clean || existsSync(resolve(cwd, await run('rev-parse', '--git-path', 'MERGE_HEAD'))))
      throw new Error('landing: clean committed checkout required');
    if (candidate.head !== head || await run('rev-parse', 'refs/remotes/origin/main') !== main)
      throw new Error('landing: child or origin/main changed, refresh before replay');
  };
  await verifyCheckout();
  if (await run('merge-base', main, pin) === pin) throw new Error('landing: exact predecessor already on main, use ordinary verification');
  const repository = await graphRead(read ?? githubRead, `isPrivate ref(qualifiedName:"refs/heads/main"){target{oid}}
    pullRequest(number:${number}){number baseRefName merged headRefOid mergeCommit{oid}}`);
  const pr = repository.pullRequest;
  const landed = pr?.mergeCommit?.oid;
  if (repository.isPrivate !== false || repository.ref?.target?.oid !== main || pr?.number !== Number(number)
      || pr.baseRefName !== 'main' || pr.merged !== true || pr.headRefOid !== pin || !sha(landed))
    throw new Error('landing: fetch main and verify the merged predecessor PR and exact stack pin');
  const parent = await run('show', '-s', '--no-show-signature', '--format=%P', landed);
  if (!sha(parent) || !(await run('rev-list', '--first-parent', main)).split('\n').includes(landed) ||
      await run('merge-tree', '--write-tree', parent, pin) !== await run('rev-parse', `${landed}^{tree}`))
    throw new Error('landing: cannot verify predecessor squash on main, recompose independently');
  const proof = signOffVerdict(readCommits(cwd, pin, head));
  if (!proof.certified.length || proof.missing.length || proof.merges.length)
    throw new Error('landing: replay requires a signed-off linear child range');
  const tree = await run('merge-tree', '--write-tree', `--merge-base=${pin}`, main, head);
  const delta = (from, to) => git(cwd, 'diff', '--raw', '--no-abbrev', '--no-renames', '-z', from, to, '--');
  const expected = await delta(pin, head);
  if (!sha(tree) || !expected || await delta(main, tree) !== expected)
    throw new Error('landing: replay would change or drop the child delta, recompose independently');
  const identity = (await run('-c', 'user.useConfigOnly=true', 'var', 'GIT_COMMITTER_IDENT')).replace(/ [0-9]+ [+-][0-9]{4}$/u, '');
  const message = `Replay child after #${number}\n\nOriginal range ${pin}..${head}\n\nSigned-off-by: ${identity}`;
  if (!SIGN_OFF.test(message)) throw new Error('landing: configure a valid Git user.name and user.email for DCO sign-off');
  const created = await run('commit-tree', tree, '-p', main, '-m', message);
  await verifyCheckout();
  await git(cwd, 'branch', '--no-track', branch, created);
  return { branch, head: created, main, tree, verified: false,
    next: 'Use a fresh worktree on the new branch, unset OPENLUP_STACK_BASE and repeat preflight, review, receipt and CI.' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(await replayStack(process.cwd(), process.argv.slice(2))));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
