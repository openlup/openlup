import { execCommand } from './exec.mjs';

export const DEFAULT_REPO = 'openlup/openlup';

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const GITHUB_REMOTE_RE = /^(?:https?:\/\/|ssh:\/\/git@|git@)github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i;

export const OPEN_PRS_GRAPHQL_QUERY = `
query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: 100, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes {
        number
        title
        url
        isDraft
        createdAt
        updatedAt
        headRefName
        headRefOid
        baseRefName
        mergeStateStatus
        labels(first: 20) {
          nodes {
            name
          }
        }
        autoMergeRequest {
          enabledAt
          mergeMethod
        }
        mergeQueueEntry {
          state
          enqueuedAt
          position
        }
        reviewThreads(first: 100) {
          nodes {
            isResolved
            isOutdated
          }
        }
        commits(last: 1) {
          nodes {
            commit {
              oid
              committedDate
              statusCheckRollup {
                state
              }
            }
          }
        }
      }
    }
  }
}
`.trim();

/** Parses a GitHub `owner/name` slug from an HTTPS or SSH git remote URL. */
export function parseGithubRepoFromRemoteUrl(remoteUrl) {
  if (typeof remoteUrl !== 'string') return null;
  const match = GITHUB_REMOTE_RE.exec(remoteUrl.trim());
  if (!match) return null;
  const repo = match[1];
  return REPO_RE.test(repo) ? repo : null;
}

/** Detects the default `owner/name` repository from git origin, falling back to DEFAULT_REPO. */
export function detectDefaultRepo({ cwd = process.cwd(), exec = execCommand } = {}) {
  try {
    const res = exec('git', ['-C', cwd, 'remote', 'get-url', 'origin']);
    if (res.status === 0) {
      const parsed = parseGithubRepoFromRemoteUrl(res.stdout);
      if (parsed) return parsed;
    }
  } catch {
    // Fall back to DEFAULT_REPO when git remote lookup is unavailable.
  }
  return DEFAULT_REPO;
}

/** Reads `git config user.email`, returning null when unavailable or malformed. */
export function detectAuthorEmail({ cwd = process.cwd(), exec = execCommand } = {}) {
  try {
    const res = exec('git', ['-C', cwd, 'config', 'user.email']);
    if (res.status === 0) {
      const email = (res.stdout ?? '').trim();
      if (email && !/\s/.test(email)) return email;
    }
  } catch {
    // Omit --author-email when git user.email is unavailable.
  }
  return null;
}

/** Validates an `owner/name` repository slug and returns `{ owner, name }`. */
export function validateRepo(repo) {
  if (typeof repo !== 'string' || !REPO_RE.test(repo)) {
    throw new Error(`Invalid repository "${repo}". Expected "owner/name"`);
  }
  const [owner, name] = repo.split('/');
  return { owner, name };
}

/** Normalizes a GraphQL PullRequest node into the flat shape consumed by stall classification. */
export function normalizePullRequestNode(node) {
  const labels = (node?.labels?.nodes ?? [])
    .map((l) => l?.name)
    .filter((n) => typeof n === 'string');

  const threads = node?.reviewThreads?.nodes ?? [];
  const unresolvedThreads = threads.filter((t) => t && t.isResolved === false).length;

  const lastCommit = node?.commits?.nodes?.[0]?.commit ?? null;
  const rollupState = lastCommit?.statusCheckRollup?.state ?? null;

  const timestamps = [
    node?.updatedAt,
    lastCommit?.committedDate,
    node?.mergeQueueEntry?.enqueuedAt,
    node?.createdAt,
  ]
    .map((ts) => (ts ? Date.parse(ts) : NaN))
    .filter((ms) => !Number.isNaN(ms));

  const lastActivityAt =
    timestamps.length > 0
      ? new Date(Math.max(...timestamps)).toISOString()
      : (node?.updatedAt ?? null);

  return {
    number: node.number,
    title: node.title ?? '',
    url: node.url ?? '',
    isDraft: Boolean(node.isDraft),
    createdAt: node.createdAt ?? null,
    updatedAt: node.updatedAt ?? null,
    lastActivityAt,
    headRefName: node.headRefName ?? '',
    headRefOid: (node.headRefOid ?? '').toLowerCase(),
    baseRefName: node.baseRefName ?? '',
    mergeStateStatus: node.mergeStateStatus ?? 'UNKNOWN',
    labels,
    autoMergeRequest: node.autoMergeRequest ?? null,
    mergeQueueEntry: node.mergeQueueEntry ?? null,
    unresolvedThreads,
    rollupState,
  };
}

/** Fetches open pull requests for `repo` via `gh api graphql` and normalizes them. */
export function fetchOpenPullRequests({ repo = DEFAULT_REPO, exec = execCommand } = {}) {
  const { owner, name } = validateRepo(repo);
  const res = exec('gh', [
    'api',
    'graphql',
    '-F',
    `owner=${owner}`,
    '-F',
    `name=${name}`,
    '-f',
    `query=${OPEN_PRS_GRAPHQL_QUERY}`,
  ]);

  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || res.error?.message || '').trim();
    throw new Error(`GitHub GraphQL query failed (status ${res.status}): ${detail}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(res.stdout);
  } catch (err) {
    throw new Error(`Failed to parse GraphQL response JSON: ${err.message}`);
  }

  if (Array.isArray(parsed?.errors) && parsed.errors.length > 0) {
    const msgs = parsed.errors.map((e) => e?.message ?? JSON.stringify(e)).join('; ');
    throw new Error(`GitHub GraphQL errors: ${msgs}`);
  }

  const nodes = parsed?.data?.repository?.pullRequests?.nodes;
  if (!Array.isArray(nodes)) {
    throw new Error(`Unexpected GraphQL payload: missing repository.pullRequests.nodes for ${repo}`);
  }

  return nodes.map(normalizePullRequestNode);
}
