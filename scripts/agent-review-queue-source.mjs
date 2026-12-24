import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { extractSingleZipEntry } from './ci-artifact-zip.mjs';

const repo = 'openlup/openlup';
const repoId = 1376035358;
const root = `/repos/${repo}`;
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/u.test(value);
const id = value => Number.isSafeInteger(value) && value > 0;
const present = value => typeof value === 'string' && value.trim().length > 0;
const repository = value => value?.id === repoId && value.full_name === repo && value.private === false;
const check = (condition, reason) => { if (!condition) throw new Error(`unverified squash source: ${reason}`); };
const branch = (number, base) => `gh-readonly-queue/main/pr-${number}-${base}`;
const signed = commit => commit?.signature?.isValid === true && commit.signature.wasSignedByGitHub === true;
const trusted = response => !response?.errors && response?.data?.repository?.databaseId === repoId
  && response.data.repository.nameWithOwner === repo && response.data.repository.isPrivate === false;

// Repository.mergeQueue.configuration is unavailable to the read-only workflow
// token. Read the effective main rules with the same permissions instead.
export async function effectiveQueueMethod(rules) {
  const values = await rules();
  const queues = Array.isArray(values) ? values.filter(rule => rule?.type === 'merge_queue') : [];
  const method = queues[0]?.parameters?.merge_method;
  check(queues.length === 1 && ['MERGE', 'SQUASH'].includes(method), 'effective main queue rules');
  return method;
}

// GitHub locks queued PR heads. Deletion evicts the entry. A rebuild can reuse
// the entry ID but never the full tuple below. Do not infer identity from a tree.
export async function readSquashSource({ group, prNumber, sourceHead, sourceRef, checkoutTree, graphql, rules }) {
  check(id(prNumber) && sha(group?.head_sha) && sha(group.base_sha) && group.base_ref === 'refs/heads/main'
    && group.head_ref === `refs/heads/${branch(prNumber, group.base_sha)}`, 'queue ref or PR');
  const response = await graphql(`query{repository(owner:"openlup",name:"openlup"){
    databaseId nameWithOwner isPrivate
    pullRequest(number:${prNumber}){number state isDraft baseRefName headRefOid headRefName headRepository{databaseId}
      mergeQueueEntry{id enqueuedAt baseCommit{oid} headCommit{oid tree{oid} message
        parents(first:1){totalCount nodes{oid}} signature{isValid wasSignedByGitHub}}}}}}`);
  const data = response?.data?.repository;
  const pr = data?.pullRequest;
  const entry = pr?.mergeQueueEntry;
  const commit = entry?.headCommit;
  check(trusted(response) && await effectiveQueueMethod(rules) === 'SQUASH'
    && pr?.number === prNumber && pr.state === 'OPEN' && pr.isDraft === false && pr.baseRefName === 'main'
    && pr.headRepository?.databaseId === repoId && sha(pr.headRefOid) && present(pr.headRefName)
    && (sourceHead === undefined || sourceHead === pr.headRefOid)
    && (sourceRef === undefined || sourceRef === pr.headRefName), 'live PR identity or method');
  check(present(entry?.id) && present(entry.enqueuedAt) && Number.isFinite(Date.parse(entry.enqueuedAt))
    && entry.baseCommit?.oid === group.base_sha && commit?.oid === group.head_sha && signed(commit)
    && commit.parents?.totalCount === 1 && commit.parents.nodes?.length === 1 && commit.parents.nodes[0]?.oid === group.base_sha
    && commit.message?.split(/\r?\n/, 1)[0].endsWith(` (#${prNumber})`) && sha(commit.tree?.oid)
    && (checkoutTree === undefined || checkoutTree === commit.tree.oid), 'signed queue entry or parent');
  return { number: prNumber, head: pr.headRefOid, ref: pr.headRefName, entry: entry.id, enqueuedAt: entry.enqueuedAt,
    base: group.base_sha, group: group.head_sha, tree: commit.tree.oid };
}

// Only Queue Handoff on trusted main creates this record. A rerun may read
// attempt one's record but must never recreate it from a later entry.
const originalRun = (run, number, base, head) => id(run?.id) && run.run_attempt === 1
  && run.event === 'merge_group' && run.workflow_id === 361484090 && run.path === '.github/workflows/published-tree-ci.yml'
  && repository(run.repository) && run.head_repository?.id === repoId
  && run.head_branch === branch(number, base) && run.head_sha === head;

export async function captureSquashSource({ event, env, graphql, rules }) {
  const run = event.workflow_run;
  const match = /^gh-readonly-queue\/main\/pr-([1-9]\d*)-([a-f0-9]{40})$/u.exec(run?.head_branch ?? '');
  const number = Number(match?.[1]);
  const base = match?.[2];
  check(repository(event.repository) && env.GITHUB_REPOSITORY === repo && env.GITHUB_EVENT_NAME === 'workflow_run'
    && env.GITHUB_REF === 'refs/heads/main' && sha(env.GITHUB_SHA) && env.GITHUB_RUN_ATTEMPT === '1'
    && id(Number(env.GITHUB_RUN_ID)) && event.action === 'requested' && id(number) && sha(base)
    && sha(run.head_sha) && originalRun(run, number, base, run.head_sha), 'original group run');
  const group = { base_ref: 'refs/heads/main', head_ref: 'refs/heads/' + run.head_branch, head_sha: run.head_sha, base_sha: base };
  const read = () => readSquashSource({ group, prNumber: number, graphql, rules });
  const binding = await read();
  check(isDeepStrictEqual(binding, await read()), 'entry changed during observation');
  return { version: 1, producer: Number(env.GITHUB_RUN_ID), revision: env.GITHUB_SHA, run: run.id, binding };
}

// Only these two publication races are retriable. Never retry malformed or conflicting evidence.
export class PendingSquashEvidence extends Error {}

export async function readSquashRecord({ get, number, base, head, runId }) {
  check(id(number) && sha(base) && sha(head), 'group identity');
  const name = `queue-source-${head}`;
  const listing = await get(`${root}/actions/artifacts?name=${name}&per_page=100`);
  if (listing?.total_count === 0 && Array.isArray(listing.artifacts) && !listing.artifacts.length) {
    throw new PendingSquashEvidence('waiting for the original Queue Handoff source record');
  }
  const artifact = listing?.artifacts?.[0];
  const owner = artifact?.workflow_run;
  check(listing?.total_count === 1 && listing.artifacts?.length === 1 && id(artifact?.id)
    && artifact.name === name && artifact.expired === false && id(artifact.size_in_bytes) && artifact.size_in_bytes <= 32768
    && id(owner?.id) && owner.head_branch === 'main' && sha(owner.head_sha) && owner.repository_id === repoId
    && owner.head_repository_id === repoId, 'missing, ambiguous or expired original record');
  const producer = await get(`${root}/actions/runs/${owner.id}`);
  check(producer?.id === owner.id && producer.run_attempt === 1 && producer.event === 'workflow_run'
    && producer.workflow_id === 395252072 && producer.path === '.github/workflows/queue-handoff.yml'
    && producer.head_branch === 'main' && producer.head_sha === owner.head_sha && repository(producer.repository)
    && producer.head_repository?.id === repoId, 'trusted main observer');
  if (producer.status === 'in_progress' && producer.conclusion === null) {
    throw new PendingSquashEvidence('waiting for the original Queue Handoff source job to finish');
  }
  check(producer.status === 'completed' && producer.conclusion === 'success', 'observer did not complete successfully');
  const zip = await get(`${root}/actions/artifacts/${artifact.id}/zip`);
  check(Buffer.isBuffer(zip) && zip.length === artifact.size_in_bytes
    && artifact.digest === 'sha256:' + createHash('sha256').update(zip).digest('hex'), 'artifact digest');
  const record = JSON.parse(extractSingleZipEntry(zip, 'queue-source.json'));
  const b = record?.binding;
  check(record?.version === 1 && record.producer === owner.id && record.revision === owner.head_sha && id(record.run)
    && (runId === undefined || record.run === runId) && b?.number === number && b.base === base && b.group === head
    && sha(b.head) && sha(b.tree) && present(b.ref) && present(b.entry) && present(b.enqueuedAt)
    && Number.isFinite(Date.parse(b.enqueuedAt)), 'record does not match the group');
  const run = await get(`${root}/actions/runs/${record.run}/attempts/1`);
  check(originalRun(run, number, base, head) && run.id === record.run, 'original group attempt');
  return record;
}

async function removedSource({ graphql, binding }) {
  const response = await graphql(`query{repository(owner:"openlup",name:"openlup"){nameWithOwner databaseId isPrivate
    pullRequest(number:${binding.number}){headRefOid headRefName headRepository{databaseId} mergeQueueEntry{id}
      timelineItems(last:1,itemTypes:[ADDED_TO_MERGE_QUEUE_EVENT,REMOVED_FROM_MERGE_QUEUE_EVENT]){
        nodes{__typename ... on RemovedFromMergeQueueEvent{id reason beforeCommit{oid signature{isValid wasSignedByGitHub}}}}}}}}`);
  const pr = response?.data?.repository?.pullRequest;
  const removal = pr?.timelineItems?.nodes?.[0];
  check(trusted(response) && pr?.mergeQueueEntry === null && pr.headRefOid === binding.head
    && pr.headRefName === binding.ref && pr.headRepository?.databaseId === repoId && pr.timelineItems?.nodes?.length === 1
    && removal?.__typename === 'RemovedFromMergeQueueEvent' && present(removal.id)
    && ['failed_checks', 'checks_timed_out'].includes(removal.reason) && removal.beforeCommit?.oid === binding.group
    && signed(removal.beforeCommit), 'retest requires the latest signed failed eviction and no live entry');
  return removal.id;
}

export async function verifySquashReview({ api, env, group, pr, tree, reconstruct }) {
  const get = path => api.get(path);
  const graphql = query => get(`/graphql?query=${encodeURIComponent(query)}`);
  const number = pr.number;
  const runId = Number(env.GITHUB_RUN_ID);
  const attempt = Number(env.GITHUB_RUN_ATTEMPT);
  check(env.GITHUB_REPOSITORY === repo && pr.head.repo?.id === repoId && id(runId) && id(attempt)
    && group.head_ref === 'refs/heads/' + branch(number, group.base_sha), 'source repository, ref or run');
  const { binding } = await readSquashRecord({ get, number, base: group.base_sha, head: group.head_sha, runId });
  check(binding.head === pr.head.sha && binding.ref === pr.head.ref && binding.tree === tree, 'reviewed source or tree changed');
  const observe = async () => {
    if (attempt > 1) {
      // A partial rerun can also occur while still queued. Never accept a
      // different live entry, or use a removed group for a first attempt.
      const current = await graphql(`query{repository(owner:"openlup",name:"openlup"){nameWithOwner databaseId isPrivate
        pullRequest(number:${number}){mergeQueueEntry{id}}}}`);
      check(trusted(current), 'retest membership');
      if (current.data.repository.pullRequest?.mergeQueueEntry === null) {
        check(attempt === 2, 'only one failed-group retest is supported');
        return removedSource({ graphql, binding });
      }
    }
    const live = await readSquashSource({ group, prNumber: number, sourceHead: pr.head.sha,
      sourceRef: pr.head.ref, checkoutTree: tree, graphql, rules: () => get(`${root}/rules/branches/main`) });
    check(isDeepStrictEqual(live, binding), 'entry differs from the original record');
    return null;
  };
  const before = await observe();
  check((await reconstruct()).trim() === tree, 'reconstructed tree differs');
  check(before === await observe(), 'membership changed during reconstruction');
}
