import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { env } from 'node:process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '../..');
const fix = 'Run from a clean checkout with local Docker, no arguments and no store or provider environment.';

export function checkInputs(args: string[], environment: NodeJS.ProcessEnv) {
  if (args.length || environment.NODE_ENV === 'production' || Object.keys(environment).some(key =>
    /^(DOCKER_|PG|DATABASE|POSTGRES|OPENLUP_|SMTP|PAYMENT|STORE_|COMPOSE_)|_(SECRET_KEY|API_KEY|PUBLISHABLE_KEY|WEBHOOK_URL)$/i.test(key))) {
    throw new Error(fix);
  }
}

export function localSocket(endpoint: string) {
  if (!/^unix:\/\/\/[^\s?#]+$/.test(endpoint)) throw new Error(fix);
  return endpoint;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const started = performance.now();
  checkInputs(process.argv.slice(2), env);
  const clean = { HOME: env.HOME, PATH: env.PATH, TMPDIR: env.TMPDIR };
  const read = (file: string, ...args: string[]) =>
    execFileSync(file, args, { cwd: root, env: clean, encoding: 'utf8' }).trim();
  if (['.env', '.env.local', '.env.test', '.env.test.local'].some(file => existsSync(resolve(root, file)))
    || read('git', 'status', '--porcelain', '--ignored', '--untracked-files=all', '--', 'examples/neutral-store')) throw new Error(fix);
  const socket = localSocket(read('docker', 'context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'));
  console.info('Renewal diagnostic', read('git', 'rev-parse', 'HEAD'));
  const run = spawnSync(process.execPath, ['scripts/test-hosted.mjs', 'tests/postgres/neutralStoreBusinessTime.test.ts'],
    { cwd: root, stdio: 'inherit', env: { ...clean, DOCKER_HOST: socket } });
  console.info('Wall time (s)', ((performance.now() - started) / 1000).toFixed(2));
  if (run.status !== 0) {
    console.error('Stopped. Check the first failing step and local Docker, then rerun from scratch.');
    process.exitCode = 1;
  }
}
