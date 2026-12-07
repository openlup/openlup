import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { clientRefusal } from '../client-unit.mjs';

const path = 'owned/host-policy.json';
const directives = ['font-src', 'img-src', 'style-src', 'connect-src', 'media-src'] as const;
type Directive = typeof directives[number];

export async function readHostPolicy(root: string): Promise<Partial<Record<Directive, string[]>>> {
  const file = join(root, path);
  const invalid = (observed: string) => clientRefusal('starter_host_policy_invalid', observed,
    'The starter accepts additional origins for a fixed set of CSP directives.',
    `Use only ${directives.join(', ')} in ${path}, with arrays of canonical HTTPS or loopback HTTP origins.`,
    'Restart the host and inspect its Content-Security-Policy header.');
  let value: unknown;
  try { value = JSON.parse(await readFile(file, 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !await lstat(file).then(() => true, () => false)) return {};
    throw invalid(`${path} could not be read as JSON.`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid(`${path} must contain a JSON object.`);
  const result: Partial<Record<Directive, string[]>> = {};
  for (const [directive, sources] of Object.entries(value)) {
    if (!directives.includes(directive as Directive)) throw invalid(`Directive ${JSON.stringify(directive)} is outside the owned policy.`);
    if (!Array.isArray(sources) || sources.some(source => {
      const origin = typeof source === 'string' ? URL.parse(source) : null;
      return !origin || origin.origin !== source || !(origin.protocol === 'https:' && /^[a-z0-9.-]+$/u.test(origin.hostname)
        || origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname));
    })) throw invalid(`Directive "${directive}" contains an invalid origin.`);
    if (sources.length) result[directive as Directive] = [...new Set<string>(sources)];
  }
  return result;
}

export function addHostPolicy(base: string, additions: Awaited<ReturnType<typeof readHostPolicy>>): string {
  const policy = new Map(base.split('; ').map(entry => [entry.split(' ')[0]!, entry]));
  for (const [directive, sources] of Object.entries(additions)) {
    const current = (policy.get(directive) ?? `${directive} 'self'`).split(' ');
    const hasData = current.includes('data:');
    const leading = hasData ? current.filter(token => token !== 'data:') : current;
    policy.set(directive, [...new Set([...leading, ...sources, ...(hasData ? ['data:'] : [])])].join(' '));
  }
  return [...policy.values()].join('; ');
}
