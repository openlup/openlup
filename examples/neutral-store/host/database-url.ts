import { readFile, realpath, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fixtureRefusal, fixtureStartupError } from '../shared/config.ts';

const recheck = 'Repeat the command with the corrected file.';

/** Whether the driver itself finds a server and a database here. Without a server it would connect to its default one. */
function namesDatabase(url: string): boolean {
  if (!/^postgres(?:ql)?:\//iu.test(url)) return false;
  const { parse } = createRequire(createRequire(import.meta.url).resolve('pg'))('pg-connection-string') as
    { parse(url: string): { host?: string | null; database?: string | null } };
  // The driver also reads the certificate files that a URL names. The connection reports a missing one by its code.
  for (const text of [url, url.replace(/(?<=[?&])ssl(?:root)?(?:cert|key)=[^&#]*/gu, '')]) {
    try {
      const { host, database } = parse(text);
      return Boolean(host?.trim() && database);
    } catch { /* Try without the certificate files, then refuse. */ }
  }
  return false;
}

/** Read a runtime connection string from a private file. The host also refuses a file that it would serve. */
export async function readDatabaseUrl(file: string, served: (path: string) => boolean = () => false): Promise<string> {
  const path = await realpath(file).catch(() => undefined);
  if (served(resolve(file)) || (path && served(path))) {
    throw fixtureStartupError(fixtureRefusal('starter_database_url_file_exposed',
      'The database URL file is inside the static root.', 'Files in the static root can be served over HTTP.',
      'Pass a private file outside the static root to --database-url-file.', recheck));
  }
  const info = path && await stat(path).catch(() => undefined);
  const url = path && info && info.isFile() && (await readFile(path, 'utf8').catch(() => '')).trim();
  if (!url) {
    throw fixtureStartupError(fixtureRefusal('starter_database_url_file_unreadable',
      'The database URL file is missing, unreadable or empty.', 'The command needs a connection string from the supplied file.',
      'Pass a readable private file containing the runtime connection string to --database-url-file.', recheck));
  }
  if (!namesDatabase(url)) {
    throw fixtureStartupError(fixtureRefusal('starter_runtime_connection_required',
      'The database URL file does not contain a PostgreSQL URL with a server and a database.', 'The command needs a PostgreSQL runtime connection.',
      'Correct the runtime connection string in the private file.', recheck));
  }
  return url;
}
