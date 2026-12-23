import { readFile, realpath, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { refusal, starterDiagnostic } from '../shared/refusals.ts';

const recheck = 'Repeat the command with the corrected file.';

/** The host start prints the whole message; a command reports the same parts as its finding. */
function fileRefusal(code: string, observed: string, cause: string, fix: string) {
  const error = refusal(code, '/database', observed, cause, fix, recheck);
  error.message = `${code}\nObserved: ${observed}\nCause: ${cause}\nFix: ${fix}\nRecheck: ${recheck}`;
  return starterDiagnostic(code, error);
}

/** Whether the driver itself finds a server and a database here. Without a server it would connect to its default one. */
function namesDatabase(url: string): boolean | 'certificate' {
  // The driver ignores some control characters and encodes others, so the file must not hold any.
  if (/\p{Cc}/u.test(url) || !/^postgres(?:ql)?:\//iu.test(url)) return false;
  const { parse } = createRequire(createRequire(import.meta.url).resolve('pg'))('pg-connection-string') as
    { parse(url: string): { host?: string | null; database?: string | null } };
  try {
    const { host, database } = parse(url);
    return Boolean(host?.trim() && database);
  } catch (error) {
    // While it parses, the driver also reads the certificate files that the URL names.
    return (error as NodeJS.ErrnoException).syscall ? 'certificate' : false;
  }
}

/** Read a runtime connection string from a private file. The host also refuses a file that it would serve. */
export async function readDatabaseUrl(file: string, served: (path: string) => boolean = () => false): Promise<string> {
  const path = await realpath(file).catch(() => undefined);
  if (served(resolve(file)) || (path && served(path))) {
    throw fileRefusal('starter_database_url_file_exposed',
      'The database URL file is inside the static root.', 'Files in the static root can be served over HTTP.',
      'Pass a private file outside the static root to --database-url-file.');
  }
  const info = path && await stat(path).catch(() => undefined);
  const url = path && info && info.isFile() && (await readFile(path, 'utf8').catch(() => '')).trim();
  if (!url) {
    throw fileRefusal('starter_database_url_file_unreadable',
      'The database URL file is missing, unreadable or empty.', 'The command needs a connection string from the supplied file.',
      'Pass a readable private file containing the runtime connection string to --database-url-file.');
  }
  const named = namesDatabase(url);
  if (named === 'certificate') {
    throw fileRefusal('starter_runtime_connection_required',
      'The database URL file names a certificate or key file that cannot be read.', 'The connection needs every certificate and key file that its URL names.',
      'Correct the sslrootcert, sslcert or sslkey path in the private file, or make that file readable for this command.');
  }
  if (!named) {
    throw fileRefusal('starter_runtime_connection_required',
      'The database URL file does not contain a PostgreSQL URL with a server and a database.', 'The command needs a PostgreSQL runtime connection.',
      'Correct the runtime connection string in the private file.');
  }
  return url;
}
