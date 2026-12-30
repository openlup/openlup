export const up = 'Run `./lifecycle up`.';
export const hostPortFix = 'Pass --port <1024–65535>, or pass --port 0 on a database-less loopback host.';
export const rulesRecheck = 'Run `node --test owned/catalogue-rules.test.cjs`, then `./lifecycle up`.';
export const ownedClientImportRefusalCode = 'starter_owned_client_import_forbidden';
export const ownedClientImportGuidance = {
  cause: 'Store-owned client code must use the starter browser import surface.',
  fix: 'Use an allowed import and read amounts returned by the host.',
  recheck: 'Run `npm test -- test/import-boundary.test.ts` from the starter root.',
};
const upJson = 'Run `./lifecycle up --json`';
const reports = new WeakSet<Error>();
type DiagnosticGuidance = { path: string; fix: string; subject?: string };
const diagnostics = new WeakMap<Error, { code: string; guidance: DiagnosticGuidance | undefined }>();

// Keep the legacy error while recording the local emitter's code and guidance.
export function starterDiagnostic(code: string, error = new Error(code), guidance?: DiagnosticGuidance) {
  diagnostics.set(error, { code, guidance });
  return error;
}

export function readStarterDiagnostic(error: unknown) {
  return error instanceof Error ? diagnostics.get(error) : undefined;
}

export function starterDiagnosticCode(error: unknown) {
  return readStarterDiagnostic(error)?.code;
}

export function refusal(code: string, path: string, observed: string, causeText: string, fix: string, recheck = up, cause?: unknown) {
  const error = Object.assign(code === 'starter_installation_failed' ? new Error(code, { cause }) : new Error(code),
    { code, path, observed, causeText, fix, recheck });
  reports.add(error);
  return error;
}

const databaseFix = 'Use the database that belongs to this configuration. For a local store, start it under a separate Compose project name, or reset a disposable demonstration with the installed starter guide. If you did not expect that database, check COMPOSE_PROJECT_NAME: a value exported in the shell wins over `.env`.';
/** Shared by the errors and by the refusal catalogue of the lifecycle command. */
export const storeGuidance = {
  starter_trial_local_database_required: {
    cause: 'This storefront trial requires a disposable local database.',
    fix: 'Use a loopback PostgreSQL URL or the bundled Compose database without query or fragment.',
    recheck: 'Restart the local trial and repeat application.status.',
  },
  store_marker_missing: {
    cause: 'The database does not carry the marker that the local installer writes for this configuration.',
    fix: databaseFix, recheck: up,
  },
  store_mode_mismatch: {
    cause: 'A demo and each test store use separate databases.',
    fix: databaseFix, recheck: up,
  },
  store_live_not_available: {
    cause: 'This version can start a demo or a test store only.',
    fix: "Use the configuration of a demo or a test store. `mode: 'live'` in `owned/store.config.ts` is not available in this version.", recheck: up,
  },
  payment_test_key_required: {
    cause: 'The host cannot see which key a mounted payment adapter holds, so it cannot confirm a test connection.',
    fix: 'Remove the adapter from ownedPaymentAdapters in owned/payment-rail.ts and from providerBindings.paymentAdapter in owned/host-mount.ts. Remove providerBindings.paymentRailMode there too. Use the payment simulator.',
    recheck: up,
  },
};
const separateStore = 'start it as a new store: create another starter directory. If the shell exports COMPOSE_PROJECT_NAME, unset it. If the directory has no `.env` with that name, set it to a new one. Set OPENLUP_STARTER_PORT to a free port, and run the same command there.';
const briefUp = 'Run `./lifecycle up --brief <file>`.';
/** Refusals of `up --brief` after the brief itself passed its check. */
export const briefGuidance = {
  starter_brief_store_exists: {
    cause: 'A store from a brief has a database with only its own products.',
    fix: `Keep the existing store. For the store in the brief, ${separateStore}`, recheck: briefUp,
  },
  starter_brief_change_refused: {
    cause: 'The installed database keeps the products, prices, stock, plans and market of the first brief. Orders and subscriptions depend on them.',
    fix: `Restore the named fields. You can still change texts, images, colors, delivery prices, warnings and the target. For the changed brief, ${separateStore} To replace a disposable local store instead, first follow “Reset an interrupted first install” in the installed starter guide.`, recheck: briefUp,
  },
  starter_brief_image_changed: {
    cause: 'Another program replaced or removed the image after its check. No file of the store was changed.',
    fix: 'Finish the edit of the image, then repeat the command.', recheck: briefUp,
  },
  starter_brief_configuration_conflict: {
    cause: 'A brief defines the only configuration of its store.', fix: 'Remove `--configuration`.', recheck: briefUp,
  },
  starter_brief_owned_files_missing: {
    cause: 'The brief needs the owned files of a starter that supports it. An upgrade keeps your own files, so it does not add this support.',
    fix: 'Use a new extraction of the starter for a store from a brief.', recheck: briefUp,
  },
  starter_brief_projection_outdated: {
    cause: 'An upgrade preserves owned/brief-store.ts unchanged, so an older storeFromBrief() does not project newer brief fields onto StoreConfig.',
    fix: 'Update storeFromBrief() in owned/brief-store.ts to project the named brief fields (compare against a fresh extraction of the current starter while preserving your edits), or remove those newer fields from the brief.',
    recheck: briefUp,
  },
  starter_brief_providers_unreadable: {
    cause: 'An upgraded brief store whose owned/brief-store.ts omits config.briefProviders must read providers from owned/brief.ts; falling back to local defaults is refused.',
    fix: 'Repair syntax or export errors in owned/brief.ts, or update owned/brief-store.ts to attach briefProviders onto StoreConfig.',
    recheck: up,
  },
  starter_brief_dependencies_missing: {
    cause: 'The check of the brief is part of the installed @openlup packages.', fix: 'Run `npm ci` in the starter directory.', recheck: briefUp,
  },
};

export const unboundProviderGuidance = {
  starter_payment_provider_unbound: {
    cause: 'A provider name in the store brief does not bind a payment adapter, and the host never substitutes the local payment simulator.',
    fix: 'Set providers.payments to "simulator" for a local test store, or mount the matching payment adapter in owned/payment-rail.ts or owned/host-mount.ts in a server/provider-qualified configuration.',
    recheck: up,
  },
  starter_tax_provider_unbound: {
    cause: 'A provider name in the store brief does not bind a tax adapter, and the host never substitutes the local test tax table.',
    fix: 'Use tax.mode "us_exclusive_test_table" with providers.tax "local-test-table" for local US test rates, or mount the matching tax adapter in owned/tax-adapter.ts or owned/host-mount.ts in a server/provider-qualified configuration.',
    recheck: up,
  },
} as const;

export type UnboundProviderRefusalCode = keyof typeof unboundProviderGuidance;

export function unboundProviderRefusal(kind: 'payments' | 'tax', requested: string) {
  const code: UnboundProviderRefusalCode = kind === 'payments' ? 'starter_payment_provider_unbound' : 'starter_tax_provider_unbound';
  const { cause, fix, recheck } = unboundProviderGuidance[code];
  const observed = `${kind === 'payments' ? 'Payment' : 'Tax'} provider "${requested}" is configured, but no matching adapter is bound.`;
  return { code, observed, cause, fix, recheck, error: completeRefusal(code, `providers.${kind}`, observed, cause, fix, recheck) };
}

/** A restored database does not know what happened after its backup, so its jobs wait for the operator. */
export const jobsHeldCode = 'starter_jobs_held';
const holdGuide = '“Release held recurring jobs” in node_modules/@openlup/core/docs/guide/how-to/operate/background-jobs.md';
export function jobsHeldGuidance(hold: { heldAt: string; reason: string } | 'unreadable') {
  const stopped = 'No renewal, automatic resume, reminder, order mail or tax posting runs, also not for new orders.';
  return hold === 'unreadable' ? { code: jobsHeldCode, observed: `Recurring jobs are held, because the record of the hold cannot be read. ${stopped}`,
    fix: `Check the database. If the record is damaged, follow ${holdGuide}.` }
    : { code: jobsHeldCode, observed: `Recurring jobs are held since ${hold.heldAt}. ${stopped}${hold.reason === 'replaced'
      ? ' This store was to be replaced by a restore. If that restore never finished, nothing is missing here: release now. Otherwise, orders and changes of the restored store are not in it.' : ''}`,
    fix: 'See `./lifecycle jobs`.' };
}
export const jobsReleaseGuidance = {
  time: (heldAt: string) => ({ code: 'starter_jobs_release_time', observed: `The jobs are held since ${heldAt}, not since the given time. Nothing was released.`,
    fix: 'Read `./lifecycle jobs` again. Then use the command that it shows.' }),
  payments: (count: number) => ({ code: 'starter_jobs_release_payments_open',
    observed: `${count} renewal ${count === 1 ? 'payment has' : 'payments have'} no final result yet. Nothing was released.`,
    fix: 'Leave the store running. It asks the payment provider by itself every few minutes. Then repeat the command.' }),
  differences: (count: number) => ({ code: 'starter_jobs_release_differences',
    observed: `${count} ${count === 1 ? 'case' : 'cases'} in a previous database can charge a customer wrongly here, or miss an erasure. Nothing was released.`,
    fix: `For each case, follow ${holdGuide}. Where nothing else removes the case of a subscription, pause the subscription here without an end, or cancel it. Then repeat the command.` }),
};

export type StoreRefusalCode = keyof typeof storeGuidance;

/** Carry all parts in the message too, so an uncaught error and the container log show the complete refusal. */
export function completeRefusal(code: string, path: string, observed: string, causeText: string, fix: string, recheck = up) {
  const error = Object.assign(new Error(`${code}\nObserved: ${observed}\nCause: ${causeText}\nFix: ${fix}\nRecheck: ${recheck}`),
    { code, path, observed, causeText, fix, recheck });
  reports.add(error);
  return starterDiagnostic(code, error, { path, fix }) as typeof error;
}

export function storeRefusal(code: StoreRefusalCode, path: string, observed: string) {
  const { cause, fix, recheck } = storeGuidance[code];
  return completeRefusal(code, path, observed, cause, fix, recheck);
}

export function isInstallationRefusal(error: unknown): error is ReturnType<typeof refusal> {
  return error instanceof Error && reports.has(error);
}

const unusedSeam = (mount: string, file: string, effect: string) => ({
  cause: `The starter host does not call this seam yet, so ${effect}.`,
  fix: `Remove the provider from providerBindings.${mount} in owned/host-mount.ts and from ${file}. The starter host does not call this seam yet, so ${effect}. To use its adapter now, call it from your own storeOperations or storeJobs.`,
  recheck: up,
});
/** One code per seam, so a surface that forwards only the code still names the seam. */
export const unusedSeamGuidance = {
  starter_fulfillment_provider_unused: unusedSeam('fulfillmentAdapters', 'owned/fulfillment-adapter.ts', 'no shipment would reach the provider'),
  starter_email_provider_unused: unusedSeam('emailTransport', 'owned/email-transport.ts', 'no order or account email would reach the provider'),
  starter_invoice_provider_unused: unusedSeam('invoiceProvider', 'owned/invoice-provider.ts', 'no invoice would reach the provider'),
};
export const unusedSeamCodes = {
  fulfillment: 'starter_fulfillment_provider_unused', email: 'starter_email_provider_unused', invoicing: 'starter_invoice_provider_unused',
} as const;

export const buildGuidance = {
  starter_catalogue_build_missing: {
    cause: 'This host needs a verified rules build for the exact declared type version.',
    fix: 'For a declared type version, rebuild and run the demonstration installer with the matching declaration and rules. If the retained build conflicts, restore the original inputs or use the installed migration for an intentional new pack version. To author with an undeclared version, restore its matching declaration and rules, or select an installed type version in a new draft.',
    recheck: upJson + ', then repeat the draft action with the exact version.',
  },
  starter_catalogue_pack_invalid: {
    cause: 'The demonstration stores each pack version in a single file component.',
    fix: 'Use a pack ID that forms a supported filename. For an existing install, treat a changed pack ID as a new identity and reconcile its references.',
    recheck: 'Run `npm run catalogue:check:source`, then `./lifecycle up --json`.',
  },
  starter_catalogue_install_receipt_invalid: {
    cause: 'The receipt identity, manifest or type evidence disagrees with the installed declaration.',
    fix: 'Verify the qualified package and schema pair and correct the mismatch before replaying the unchanged declaration.',
    recheck: upJson + ' after restoring the qualified pair.',
  },
  starter_catalogue_build_conflict: {
    cause: 'A published pack build is immutable for its pack identity.',
    fix: 'Restore the original declaration and rules. For an intentional change, issue a new pack version and new versions of affected definitions when their installed identity changes. If storage is damaged, follow the installed guide for rebuilding a disposable demo.',
    recheck: upJson + ', then repeat the exact draft action.',
  },
};

export function buildRefusal(code: keyof typeof buildGuidance, path: string, observed: string) {
  const { cause, fix, recheck } = buildGuidance[code];
  return refusal(code, path, observed, cause, fix, recheck);
}

export function packBuildFilename(id: string, version: number) {
  const name = `${id}@${version}.json`;
  return /[/\\]/u.test(id) || id.includes('\0') || Buffer.byteLength(name) > 255 ? undefined : name;
}

export function installationFinding(error: unknown) {
  if (!isInstallationRefusal(error)) return;
  const { code, path, observed, causeText: cause, fix, recheck } = error;
  return { code, path, observed, cause, fix, recheck };
}

function parseIpv4Quad(host: string): readonly [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/u.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    nums.push(value);
  }
  return nums as unknown as [number, number, number, number];
}

function isLocalOrPrivateIpv4(quad: readonly [number, number, number, number]): boolean {
  const [a, b, c] = quad;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && c === 0) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  return a >= 224;
}

function parseIpv6Groups(raw: string): readonly number[] | null {
  const withoutZone = raw.split('%')[0] ?? '';
  const lower = withoutZone.toLowerCase();
  if (!lower.includes(':')) return null;
  let headStr = lower;
  let embedded: readonly [number, number] | null = null;
  const lastColon = lower.lastIndexOf(':');
  const tail = lower.slice(lastColon + 1);
  if (tail.includes('.')) {
    const quad = parseIpv4Quad(tail);
    if (!quad) return null;
    embedded = [(quad[0] << 8) | quad[1], (quad[2] << 8) | quad[3]];
    headStr = lower.slice(0, lastColon);
    if (headStr.endsWith(':')) headStr += ':';
  }
  const halves = headStr.split('::');
  if (halves.length > 2) return null;
  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const parts = side.split(':');
    const out: number[] = [];
    for (const part of parts) {
      if (!/^[0-9a-f]{1,4}$/u.test(part)) return null;
      out.push(Number.parseInt(part, 16));
    }
    return out;
  };
  const left = parseSide(halves[0] ?? '');
  const right = halves.length === 2 ? parseSide(halves[1] ?? '') : [];
  if (!left || !right) return null;
  const targetGroups = embedded ? 6 : 8;
  const filled = halves.length === 2 ? targetGroups - (left.length + right.length) : 0;
  if (filled < 0 || (halves.length === 1 && left.length !== targetGroups)) return null;
  const groups = [...left, ...Array<number>(filled).fill(0), ...right, ...(embedded ?? [])];
  return groups.length === 8 ? groups : null;
}

function isLocalOrPrivateIpv6(groups: readonly number[]): boolean {
  const isAllZero = groups.every(group => group === 0);
  if (isAllZero) return true;
  const isLoopback = groups.slice(0, 7).every(group => group === 0) && groups[7] === 1;
  if (isLoopback) return true;
  const first = groups[0]!;
  if ((first & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((first & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
  if ((first & 0xff00) === 0xff00) return true; // multicast ff00::/8
  const isIpv4Mapped = groups.slice(0, 5).every(group => group === 0) && groups[5] === 0xffff;
  const isIpv4Compatible = groups.slice(0, 6).every(group => group === 0) && (groups[6] !== 0 || groups[7]! > 1);
  if (isIpv4Mapped || isIpv4Compatible) {
    const hi = groups[6]!;
    const lo = groups[7]!;
    return isLocalOrPrivateIpv4([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]);
  }
  return false;
}

/** Reports whether a resolved IP or literal target host points to loopback, link-local, or private network space. */
export function isLocalOrPrivateTargetHost(hostname: string): boolean {
  const unbracketed = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  const normalized = unbracketed.toLowerCase().replace(/\.+$/u, '');
  if (!normalized || normalized === 'localhost' || normalized.endsWith('.localhost') || normalized.endsWith('.local') || normalized.endsWith('.internal')) {
    return true;
  }
  const quad = parseIpv4Quad(normalized);
  if (quad) return isLocalOrPrivateIpv4(quad);
  const v6 = parseIpv6Groups(normalized);
  return v6 ? isLocalOrPrivateIpv6(v6) : false;
}

/** Validates a canonical `--target-url` HTTP/HTTPS origin and rejects private/loopback targets unless opted in. */
export function parseTargetOriginUrl(
  value: string,
  { allowLocal = false }: { allowLocal?: boolean } = {},
): { ok: true; origin: string; hostname: string; isIpLiteral: boolean } | { ok: false; reason: 'invalid' | 'local_or_private' } {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password
    || url.pathname !== '/' || url.search || url.hash) {
    return { ok: false, reason: 'invalid' };
  }
  const unbracketed = url.hostname.startsWith('[') && url.hostname.endsWith(']') ? url.hostname.slice(1, -1) : url.hostname;
  const isIpLiteral = Boolean(parseIpv4Quad(unbracketed) || parseIpv6Groups(unbracketed));
  if (!allowLocal && isLocalOrPrivateTargetHost(url.hostname)) {
    return { ok: false, reason: 'local_or_private' };
  }
  return { ok: true, origin: url.origin, hostname: unbracketed, isIpLiteral };
}
