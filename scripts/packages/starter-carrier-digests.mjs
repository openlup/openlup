/** Generate the platform package's trust pins from the committed starter carrier inputs. */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SYSTEM_GIT } from './system-git.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const carriers = join(root, 'examples/neutral-store/release-inputs');
const manifest = join(root, 'packages/platform/package.json');
const sha256 = value => createHash('sha256').update(value).digest('hex');
const block = /^<!-- BEGIN:openlup-agent-rules -->$[\s\S]*?^<!-- END:openlup-agent-rules -->$/mu;
const current = JSON.parse(readFileSync(manifest, 'utf8'));
const pins = {};
for (const tag of readdirSync(carriers).sort()) {
  const snapshot = readFileSync(join(carriers, tag, 'snapshot.json'));
  const { version } = JSON.parse(snapshot);
  if (tag !== `openlup-core-v${version}` || !/^\d+\.\d+\.\d+$/u.test(version)) throw new Error(`Invalid starter carrier ${tag}`);
  const guide = execFileSync(SYSTEM_GIT, ['tag', '--list', tag], { cwd: root, encoding: 'utf8' }).trim()
    ? execFileSync(SYSTEM_GIT, ['show', `${tag}:examples/neutral-store/AGENTS.template.md`], { cwd: root, encoding: 'utf8' })
    : readFileSync(join(root, 'examples/neutral-store/AGENTS.template.md'), 'utf8');
  const rules = block.exec(guide)?.[0];
  if (!rules) throw new Error(`${tag} has no managed agent rules`);
  pins[version] = { snapshot: sha256(snapshot), rules: sha256(rules) };
}
if (process.argv[2] === '--check') {
  if (JSON.stringify(current.openlupStarterSnapshots) !== JSON.stringify(pins))
    throw new Error('Refresh starter carrier digests with node scripts/packages/starter-carrier-digests.mjs');
} else {
  current.openlupStarterSnapshots = pins;
  writeFileSync(manifest, JSON.stringify(current, null, 2) + '\n');
}
