import { spawn, spawnSync } from 'node:child_process';
import { delimiter, resolve } from 'node:path';
import { env } from 'node:process';
import { pathToFileURL } from 'node:url';
import { admitApplicationClient, applicationRoot as root, clientRefusal, managedRoot, readClientUnit, runClientTask } from './client-unit.mjs';
import { parseHostArguments } from './shared/config.ts';

const isManagedLayout = managedRoot !== root;
const devScript = isManagedLayout ? '_managed/dev.mjs' : 'dev.mjs';
const viteConfig = resolve(managedRoot, 'vite.config.ts');

const rawArgs = process.argv.slice(2);
if (!['darwin', 'linux'].includes(process.platform)) throw clientRefusal('starter_dev_platform_unsupported',
  'This operating system is outside the starter development recipe.', 'The recipe manages process groups on macOS and Linux.',
  'Use the starter on macOS or Linux.');
function registerHostCrashDiagnostics() {
  process.once('uncaughtException', error => {
    console.error(`starter_dev_host_crash: uncaughtException: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    process.exit(1);
  });
  process.once('unhandledRejection', reason => {
    console.error(`starter_dev_host_crash: unhandledRejection: ${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}`);
    process.exit(1);
  });
}

if (rawArgs[0] === '--serve-host') {
  registerHostCrashDiagnostics();
  // On macOS, Node watch mode watches the directory of each loaded module and later widens to
  // a recursive watch of an ancestor, closing the narrower watchers. The host graph loads the
  // root client-unit.mjs after host/, shared/, owned/ and dependency directories; we observed
  // that late widening leave the root watch silent, so edits stopped restarting the host.
  // Entering through this root file makes the application root the first watched directory.
  const hostServeArgs = rawArgs.slice(1);
  // host/server.ts applies the mounted-credential refusals only when it is the entry itself.
  const { runtimeMounted } = await import('./host/runtime-database.ts');
  parseHostArguments(hostServeArgs, true, runtimeMounted());
  process.argv = [process.argv[0], process.argv[1], ...hostServeArgs];
  const { startHostApplication } = await import('./host/server.ts');
  await startHostApplication();
} else if (rawArgs[0] === '--serve-single-port') {
  registerHostCrashDiagnostics();
  const hostServeArgs = rawArgs.slice(1);
  process.argv = [process.argv[0], process.argv[1], ...hostServeArgs];
  // In single-port mode, host/server.ts owns fixture banner placement; keep Vite's two-port banner transform off.
  env.OPENLUP_DEV_DATA_MODE = 'preview';
  const currentUnit = readClientUnit(root);
  const tools = admitApplicationClient(root, currentUnit);
  const { startHostApplication } = await import('./host/server.ts');
  await startHostApplication(async ({ server, allowedHosts }) => {
    const { createServer: createViteServer } = await import(tools ? pathToFileURL(tools.viteModule).href : 'vite');
    const devRoot = currentUnit?.directory ?? root;
    const vite = await createViteServer({
      root: devRoot,
      ...(tools ? { configLoader: 'runner' } : {}),
      appType: 'custom',
      server: {
        middlewareMode: true,
        hmr: { server },
        allowedHosts,
      },
    });
    return {
      root: devRoot,
      middlewares: (request, response, next) => { vite.middlewares(request, response, next); },
      transformIndexHtml: (url, html) => vite.transformIndexHtml(url, html),
      ssrLoadModule: id => vite.ssrLoadModule(id),
      close: () => vite.close(),
    };
  });
} else {
const args = rawArgs;
const allowedDevFlags = ['--configuration', '--port', '--data-mode', '--public-origin', '--fixture-frame-ancestor', '--fixture-default-state', '--single-port'];
const hostArgs = [];
let singlePortRequested = false;
for (let index = 0; index < args.length;) {
  const flag = args[index++];
  if (!allowedDevFlags.includes(flag)) throw clientRefusal('starter_argument_unknown',
    'An unsupported dev option was supplied.', 'The development loop starts a loopback host.',
    'Use --configuration <id>, --port <1024–65535>, --data-mode fixture, --public-origin <url>, --fixture-frame-ancestor <url>, --fixture-default-state <id>, or --single-port.');
  if (flag === '--single-port') { singlePortRequested = true; continue; }
  hostArgs.push(flag);
  if (index < args.length) hostArgs.push(args[index++]);
}
const unit = readClientUnit(root);
const development = unit?.development;
const preliminary = parseHostArguments(hostArgs, true);
const useSinglePort = singlePortRequested || Boolean(preliminary.publicOrigins?.length)
  || preliminary.fixtureFrameAncestor !== undefined;
if (!useSinglePort && development) hostArgs.push('--dev-origin', development.origin);
const options = parseHostArguments(hostArgs, true);
if (!useSinglePort && development && !options.port) throw clientRefusal('starter_dev_origin_invalid',
  'A development proxy was requested with host port 0.', 'The dev server needs a fixed proxy target.', 'Use --port <1024–65535>.');

let watcher;
let child;
let developmentChild;
let shuttingDown = false;
let successfulBundle = false;
let cycleFailed = false;

function groupExists(child) {
  if (!child?.pid) return false;
  try { process.kill(-child.pid, 0); return true; } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}
function signalGroup(child, signal) {
  if (!child?.pid) return;
  try { process.kill(-child.pid, signal); } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}
async function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await watcher?.close();
    const children = [child, developmentChild];
    for (const process of children) signalGroup(process, 'SIGTERM');
    const deadline = Date.now() + 2000;
    while (children.some(groupExists) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
    for (const process of children.filter(groupExists)) signalGroup(process, 'SIGKILL');
  } catch (error) {
    console.error(error);
    code = 1;
  }
  process.exitCode = code;
}
process.on('SIGINT', () => void shutdown(0));
process.on('SIGTERM', () => void shutdown(0));
try {
  const tools = admitApplicationClient(root, unit);
  let status = runClientTask(root, 'build', unit);
  if (!status && useSinglePort && (!unit || unit.paths !== 'all')) {
    const [file, buildArgs] = tools
      ? [process.execPath, [tools.vite, 'build', '--config', viteConfig, '--configLoader', 'runner']]
      : ['npm', ['run', 'build']];
    status = spawnSync(file, buildArgs, { cwd: root, stdio: 'inherit' }).status ?? 1;
  }
  if (!status && options.dataMode === 'fixture') {
    const [file, buildArgs] = tools
      ? [process.execPath, [tools.vite, 'build', '--config', viteConfig, '--mode', 'fixture', '--configLoader', 'runner']]
      : ['npm', ['run', 'build:fixture']];
    status = spawnSync(file, buildArgs, { cwd: root, stdio: 'inherit' }).status ?? 1;
  }
  if (status !== 0) process.exit(status);
  if (useSinglePort) {
    child = spawn(process.execPath, ['--watch', '--watch-preserve-output', '--experimental-strip-types', devScript, '--serve-single-port', ...hostArgs], {
      cwd: root, detached: true, stdio: 'inherit', env: { ...env, OPENLUP_DEV_DATA_MODE: 'preview' },
    });
    child.on('error', error => { console.error(error); void shutdown(1); });
    child.on('exit', (code, signal) => {
      if (!shuttingDown) { console.error(`starter_dev_watch_exit: ${code ?? signal}`); void shutdown(1); }
    });
  } else {
    const { build } = await import(tools ? pathToFileURL(tools.viteModule).href : 'vite');
    watcher = await build({ root: managedRoot, configFile: viteConfig, ...(tools ? { configLoader: 'runner' } : {}),
      build: { watch: { chokidar: { usePolling: true, interval: 100 } } } });
    if (shuttingDown) {
      await watcher.close();
    } else {
      watcher.on('close', () => {
        if (!shuttingDown) { console.error('starter_dev_watcher_closed'); void shutdown(1); }
      });
      watcher.on('event', event => {
        if (event.code === 'START') { successfulBundle = false; cycleFailed = false; }
        if (event.code === 'BUNDLE_END') successfulBundle = true;
        if (event.code === 'ERROR') {
          cycleFailed = true;
          console.error(event.error);
        }
        if (event.code === 'END' && successfulBundle && !cycleFailed && !child && !shuttingDown) {
          child = spawn(process.execPath, ['--watch', '--watch-preserve-output', '--experimental-strip-types', devScript, '--serve-host', ...hostArgs], {
            cwd: root, detached: true, stdio: 'inherit',
          });
          if (development) {
            const childEnv = { ...env, OPENLUP_DEV_HOST: `http://127.0.0.1:${options.port}`,
              OPENLUP_DEV_DATA_MODE: options.dataMode ?? 'preview' };
            developmentChild = tools
              ? spawn(process.execPath, [tools.vite, '--configLoader', 'runner'], {
                cwd: unit.directory, detached: true, stdio: 'inherit', env: childEnv,
              })
              : spawn(development.command, [], { cwd: unit.directory, detached: true, shell: true, stdio: 'inherit',
                env: { ...childEnv, PATH: [resolve(unit.directory, 'node_modules/.bin'), env.PATH].join(delimiter) } });
            developmentChild.once('error', error => { console.error(error); void shutdown(1); });
            developmentChild.once('exit', (code, signal) => {
              if (!shuttingDown) {
                console.error(`starter_dev_client_exit: code=${code ?? 'null'} signal=${signal ?? 'null'}`);
                void shutdown(1);
              }
            });
          }
          child.on('error', error => { console.error(error); void shutdown(1); });
          child.on('exit', (code, signal) => {
            if (!shuttingDown) { console.error(`starter_dev_watch_exit: ${code ?? signal}`); void shutdown(1); }
          });
        }
      });
    }
  }
} catch (error) {
  console.error(error);
  await shutdown(1);
}
}
