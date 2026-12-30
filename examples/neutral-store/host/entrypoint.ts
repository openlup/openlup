import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { env as processEnv } from 'node:process';
import { fileURLToPath } from 'node:url';
import { readStarterDiagnostic, starterDiagnostic } from '../shared/refusals.ts';

export type EntrypointRole = 'all' | 'web' | 'worker' | 'install';

export interface EntrypointInvocation {
  readonly role: EntrypointRole;
  readonly target: string;
  readonly args: readonly string[];
  readonly port?: number;
}

const VALID_ROLES = new Set<string>(['all', 'web', 'worker', 'install']);
const ROLE_FIX = 'Set OPENLUP_ROLE to all, web, worker, or install (or unset it for all).';
const PORT_FIX = 'Set PORT to an integer from 1 to 65535, or unset it to use 4319.';

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function normalizeBaseUrl(baseDirUrl: string | URL): URL {
  const url = baseDirUrl instanceof URL ? new URL(baseDirUrl.href) : new URL(baseDirUrl);
  if (!url.pathname.endsWith('/') && !/\.[cm]?[jt]s$/u.test(url.pathname)) {
    url.pathname = `${url.pathname}/`;
  }
  return url;
}

function parseEntrypointPort(raw: string | undefined): number | undefined {
  const trimmed = nonEmpty(raw);
  if (trimmed === undefined) return undefined;
  const numeric = Number(trimmed);
  if (!/^[1-9]\d{0,4}$/u.test(trimmed) || numeric < 1 || numeric > 65535) {
    throw starterDiagnostic('starter_port_invalid', new Error('starter_port_invalid'), { path: 'PORT', fix: PORT_FIX });
  }
  return numeric;
}

/** Resolve the child process invocation for `OPENLUP_ROLE` from the current host module location. */
export function resolveEntrypointInvocation(
  sourceEnv: Readonly<Record<string, string | undefined>> = processEnv,
  argv: readonly string[] = [],
  baseDirUrl: string | URL = import.meta.url,
): EntrypointInvocation {
  const rawRole = nonEmpty(sourceEnv.OPENLUP_ROLE) ?? 'all';
  if (!VALID_ROLES.has(rawRole)) {
    throw starterDiagnostic('starter_entrypoint_role_invalid', new Error('starter_entrypoint_role_invalid'), {
      path: 'OPENLUP_ROLE',
      fix: ROLE_FIX,
    });
  }
  const role = rawRole as EntrypointRole;
  const base = normalizeBaseUrl(baseDirUrl);
  if (role === 'all' || role === 'web') {
    if (role === 'web' && argv.includes('--worker')) {
      throw starterDiagnostic('starter_entrypoint_role_invalid', new Error('starter_entrypoint_role_invalid'), {
        path: 'OPENLUP_ROLE',
        fix: 'Remove --worker when OPENLUP_ROLE=web, or set OPENLUP_ROLE=all.',
      });
    }
    const port = argv.includes('--port') ? undefined : parseEntrypointPort(sourceEnv.PORT);
    const target = fileURLToPath(new URL('./server.ts', base));
    const listenArgs = argv.includes('--listen') ? [] : ['--listen', '0.0.0.0'];
    const workerArgs = role === 'all' && !argv.includes('--worker') ? ['--worker'] : [];
    return {
      role,
      target,
      args: ['--experimental-strip-types', target, ...listenArgs, ...workerArgs, ...argv],
      ...(port !== undefined ? { port } : {}),
    };
  }
  if (role === 'worker') {
    const target = fileURLToPath(new URL('./worker.ts', base));
    const standaloneArgs = argv.includes('--standalone') ? [] : ['--standalone'];
    const renewalEvery = !argv.includes('--renewal-every-seconds') ? nonEmpty(sourceEnv.OPENLUP_RENEWAL_EVERY_SECONDS) : undefined;
    const renewalArgs = renewalEvery !== undefined ? ['--renewal-every-seconds', renewalEvery] : [];
    return {
      role,
      target,
      args: ['--experimental-strip-types', target, ...standaloneArgs, ...renewalArgs, ...argv],
    };
  }
  const target = fileURLToPath(new URL('../lifecycle.mjs', base));
  const jsonArgs = argv.includes('--json') ? [] : ['--json'];
  return {
    role,
    target,
    args: ['--experimental-strip-types', target, 'install', ...jsonArgs, ...argv],
  };
}

function writeFailure(code: string, fix: string): void {
  process.stderr.write(`${JSON.stringify({ state: 'failed', code, fix })}\n`);
}

function signalExitCode(signal: NodeJS.Signals): number {
  if (signal === 'SIGINT') return 130;
  if (signal === 'SIGTERM') return 143;
  return 1;
}

/** Dispatch the selected role as a managed child process with clean signal forwarding. */
export async function runEntrypoint(
  sourceEnv: Readonly<Record<string, string | undefined>> = processEnv,
  argv: readonly string[] = process.argv.slice(2),
  baseDirUrl: string | URL = import.meta.url,
): Promise<number> {
  let invocation: EntrypointInvocation;
  try {
    invocation = resolveEntrypointInvocation(sourceEnv, argv, baseDirUrl);
  } catch (error) {
    const diagnostic = readStarterDiagnostic(error);
    writeFailure(diagnostic?.code ?? 'starter_entrypoint_invalid', diagnostic?.guidance?.fix ?? ROLE_FIX);
    return 1;
  }
  return await new Promise<number>(done => {
    const child = spawn(process.execPath, invocation.args, {
      stdio: 'inherit',
      env: sourceEnv as NodeJS.ProcessEnv,
    });
    const forward = (signal: NodeJS.Signals) => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill(signal);
      }
    };
    const onSigint = () => forward('SIGINT');
    const onSigterm = () => forward('SIGTERM');
    const cleanup = () => {
      process.removeListener('SIGINT', onSigint);
      process.removeListener('SIGTERM', onSigterm);
    };
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);
    child.once('error', () => {
      cleanup();
      writeFailure('starter_entrypoint_launch_failed', 'Verify Node.js and starter runtime files in the container image.');
      done(1);
    });
    child.once('exit', (code, signal) => {
      cleanup();
      done(signal ? signalExitCode(signal) : (code ?? 1));
    });
  });
}

const canonicalEntryPath = (path: string): string => {
  try { return realpathSync(resolve(path)); }
  catch { return resolve(path); }
};
const entrypointModulePath = canonicalEntryPath(fileURLToPath(import.meta.url));

if (process.argv[1] && canonicalEntryPath(process.argv[1]) === entrypointModulePath) {
  process.exitCode = await runEntrypoint(processEnv, process.argv.slice(2), import.meta.url);
}
