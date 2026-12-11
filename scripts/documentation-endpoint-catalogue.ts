import { readFileSync, readdirSync } from "node:fs";
import { join, posix, sep } from "node:path";

export const HTTP_ENDPOINTS_PATH = "docs/platform/HTTP_ENDPOINTS.md";

const starter = "examples/neutral-store";
const contracts = `${starter}/shared/operation-types.ts`;
const starterHost = `${starter}/host/server.ts`;
const starterFixture = `${starter}/host/fixture-mode.ts`;
const starterFixtureStates = `${starter}/host/fixture-states.ts`;
const native = `${starter}/host/native-composition.ts`;
const reference = "server/runtime/public-reference";
const referenceHost = `${reference}/serve.ts`;
const staticHost = `${reference}/serve-static.ts`;
const capabilities = "config/public-reference-capability-manifest.json";
const siteRoutes = "config/public-reference-site-routes.json";
const identityPolicy = "server/runtime/auth/referenceIdentityPolicy.ts";

type Note = { purpose: string; condition?: string };
type Route = { address: string; method: string; source: string; declaration?: string; witness?: string };

function notes(text: string): Map<string, Note> {
  const result = new Map<string, Note>();
  for (const line of text.trim().split("\n")) {
    const [name, purpose, condition, extra] = line.split(" | ");
    if (!name || !purpose || extra !== undefined || result.has(name)) throw new Error(`Invalid HTTP catalogue note: ${line}`);
    result.set(name, { purpose, condition });
  }
  return result;
}

const actionNotes = notes(`
account.addresses | List and manage saved delivery and billing addresses
account.billing | List and manage billing profiles
account.consent | Read or withdraw newsletter consent
account.defaults | Read defaults for a checkout kind
account.deliveryPreference | Read or save delivery preferences
account.invoice | List invoices for an order or download a document
account.invoiceCorrection | Request a correction to an invoice
account.orders | List customer orders or read an owned order
account.paymentPreference | Read or save payment preferences
account.profile | Update the customer profile
account.read | Read account, subscription and renewal views
acquisition.submit | Submit a tester-program application
application.status | Report selected host mode and action bindings | Host built-in
auth.callback | Redeem a customer sign-in link
auth.operator | Request or redeem an operator sign-in challenge
auth.request | Request a customer sign-in challenge
auth.signOut | End the current browser session
auth.verify | Verify a customer sign-in challenge
catalogue.demoTarget | Check the database's demonstration marker | Catalogue publication connection
checkout.continuation | Resume or abandon the checkout identified by a command key
checkout.create | Create a checkout order and prepare payment
checkout.inlineRetry | Retry a refused payment in the current checkout | Sandbox payment rail
checkout.payment | Inspect the current attempt, with a compatibility simulation input | Checkout credential or owned order, simulation requires sandbox
checkout.paymentLink | Queue an email with a checkout payment link | Checkout continuation cookie
checkout.paymentSimulate | Supply a test outcome for an existing checkout payment attempt | Sandbox payment rail
checkout.read | Read order and checkout state
checkout.recovery | Inspect or continue a recoverable checkout | Recovery token, recreation and simulation require sandbox
checkout.recoverySimulate | Supply a test outcome for a recreated checkout | Sandbox payment rail
checkout.recoveryStart | Start recovery for an owned order or subscription
checkout.tokenPay | Start payment using a checkout recovery token | Sandbox payment rail
ingest.submit | Order import placeholder | Declared refusal
offer.validate | Validate a cart and quote an offer | Preview estimate or composed quote handler
operator.bundle | Read one product bundle
operator.bundleCommand | Edit a bundle, its target price or its lifecycle state
operator.bundles | List bundles
operator.cancelFulfillment | Cancel a fulfillment order
operator.cancelUnpaid | Cancel an unpaid order | Commerce operator record
operator.catalogDrafts | Read, write or prepare catalogue drafts | Publication preparation can require the catalogue publication connection
operator.catalogPublication | Read or operate catalogue publication and price setup | Catalogue publication connection
operator.customer | Read a customer support record | Active communications operator record
operator.customerSearch | Search customer support records | Active communications operator record
operator.delivery | Record a shipment tracking or delivery event
operator.externalRefund | Record a refund made outside OpenLup | Commerce operator record
operator.handoff | Record handoff to a carrier
operator.hold | Place a hold on order fulfillment | Commerce operator record
operator.invoice | Read the invoice state for an order
operator.label | Record parcel label information
operator.order | Read details for an order
operator.orders | List orders in the operator console
operator.partnerTransition | Move a partner application to another state
operator.partners | List partner applications
operator.paymentLink | Copy or queue a checkout payment link
operator.recovery | Issue payment recovery for an eligible failed renewal | Active communications operator record
operator.release | Release an order fulfillment hold | Commerce operator record
operator.replacement | Request a replacement shipment
operator.returnApprove | Approve a return request | Commerce operator record
operator.returnReject | Reject a return request | Commerce operator record
operator.reviewModerate | Publish or hide an order review
operator.reviews | List order reviews
operator.shipment | Read details for a shipment
operator.shipments | List shipments
partners.submit | Submit a partner inquiry
payment.recover | Read a failed-renewal case or authorize a later retry | Customer session and eligible recovery token
payment.simulate | Start a sandbox attempt and apply a simulated outcome | Sandbox payment rail
research.submit | Research submission placeholder | Declared refusal
return.request | Open a return request for an eligible order
review.read | Read an order review or review form | Valid review access grant
review.submit | Submit an order review | Valid review access grant
storefront.catalogue | Read the starter storefront catalogue
subscription.acceptSaveOffer | Accept a renewal retention offer
subscription.address | Change the subscription delivery destination
subscription.cancelDirect | Cancel a subscription
subscription.cancelFeedback | Record cancellation feedback
subscription.catalog | Read catalogue options for a subscription editor
subscription.command | Apply a lifecycle command or subscription edit
subscription.preview | Preview the result of a subscription edit
subscription.savedAddress | Assign a saved delivery address to a subscription
tracking.read | Public parcel tracking placeholder | Declared refusal
unsubscribe.apply | Communication unsubscribe placeholder | Declared refusal
`);

const referenceNotes = notes(`
/api/bff/catalog/items | Read the reference catalogue
/api/bff/commerce/checkouts | Create a checkout in the captured local payment profile
/api/bff/customers/magic-link | Request a customer sign-in challenge
/api/bff/customers/reconcile-account | Reconcile the signed-in identity with its customer account
/api/bff/customers/me | Read the current customer identity
/api/bff/customers/account | Read the customer account and subscriptions
/api/bff/customers/subscriptions/action | Change the next renewal date
/api/bff/reference-journey/operator/subscription-readback | Read the reference subscription journey for an operator
/api/bff/customers/verify-otp | Verify a customer challenge
/api/bff/admin/platform/magic-link | Request an operator sign-in challenge
/api/bff/admin/platform/verify-otp | Verify an operator challenge
/api/bff/admin/platform/me | Read the current operator and role
/api/bff/admin/platform/admin-users/invite | Invite an operator
/api/bff/admin/platform/admin-users/remove | Remove operator access
/api/bff/admin/identity/privacy/export | Request personal data export
/api/bff/admin/identity/privacy/erase | Request personal data erasure
/api/bff/admin/platform/alerts | Read operational alerts | Requires operations ports and operator access
/api/bff/admin/platform/pipeline | Read the operational pipeline | The public route policy returns 503 before authorization when mounted
`);

const entryNotes = notes(`
/api/auth-send-email | Consume a signed Supabase Auth email hook
/api/bff-router | Rewrite the request for catch-all dispatch
/api/bff/[...path] | Dispatch BFF paths against the public route table, which is empty
/api/cron/abandoned-cart-reminder | Process abandoned cart reminders
/api/cron/accounting-invoice-corrections | Process invoice corrections
/api/cron/accounting-invoice-delivery | Process delivery of issued invoices
/api/cron/accounting-invoices | Process invoice issuance
/api/cron/accounting-ksef-status | Read invoice processing status from KSeF
/api/cron/channel-order-pull | Pull orders from a sales channel
/api/cron/checkout-recovery-dispatch | Dispatch checkout recovery communications
/api/cron/commerce-payment-event-sweep | Clean up stale payment events
/api/cron/commerce-reservation-auto-expiry | Automatically expire eligible reservations and retry holds
/api/cron/commerce-reservation-sweep | Expire stale stock reservations in batches
/api/cron/communication-sync-dispatch | Dispatch queued communication updates
/api/cron/communication-sync-reconcile | Reconcile communication synchronization state
/api/cron/customer-diagnostic-prune | Prune expired customer diagnostics
/api/cron/email-health-watchdog | Check email delivery system health
/api/cron/outbox-prune | Prune old outbox records
/api/cron/payment-provider-reconciliation | Reconcile unresolved provider payment outcomes
/api/cron/promotion-claim-sweep | Expire stale promotion claims
/api/cron/reorder-reminder | Process reorder reminders
/api/cron/review-request | Queue requests for order reviews
/api/cron/subscription-auto-resume | Resume eligible subscriptions after a scheduled pause
/api/cron/subscription-sweep | Close stale provisional subscriptions and release associated resources | Requires host registration, cron bearer authorization and \`COMMERCE_SUBSCRIPTION_SWEEP_ENABLED\` before sweep work
/api/csp-report | Receive content security policy violation reports
/api/ops/cron-audit | Read cron execution history
/api/ops/platform-watchdog | Evaluate platform alerts and optionally record or notify
/api/robots | Provide robots.txt content when the application binds the handler
/api/unsubscribe | Apply a communication unsubscribe link
`);

const starterExtras = notes(`
GET / | Redirect a visitor without a fixture session into the initial fixture state | Fixture
GET /api/config | Read browser configuration and probe the starter HTTP listener
GET /api/payment-element.js | Load the browser payment form module, or an empty export when no module is supplied
POST /api/webhooks/{provider} | Receive payment events | PostgreSQL composition with a provider payment rail
GET /api/fixtures/states | List test states | Fixture
POST /api/fixtures/state | Select a test state for the browser session | Fixture
GET /api/fixtures/state/{id} | Open a test state | Fixture
GET /api/fixtures/scenario/{id} | Open a complete test scenario | Fixture
POST /api/fixtures/outcome | Supply a scripted outcome | Fixture
POST /api/fixtures/resolve | Resolve a scripted action | Fixture
GET /api/fixtures/observer | Read fixture evidence for a test subject | Fixture
`);

const relativeLink = (path: string) => posix.relative(posix.dirname(HTTP_ENDPOINTS_PATH), path) + (path.endsWith("/") ? "/" : "");
const link = (path: string, label = "source") => `[${label}](${relativeLink(path)})`;
const read = (root: string, path: string) => readFileSync(join(root, path), "utf8");
const methodLiterals = (expression: string) => [...expression.matchAll(/"([A-Z]+)"/gu)].map(([, method]) => method!);

function inventoryRows<T>(entries: T[], key: (entry: T) => string, metadata: Map<string, Note>, render: (entry: T, note: Note) => string): string[] {
  const seen = new Set<string>();
  const rows = entries.map((entry) => {
    const name = key(entry);
    const note = metadata.get(name);
    if (!note || seen.has(name)) throw new Error(`Missing or duplicate HTTP catalogue entry: ${name}`);
    seen.add(name);
    return render(entry, note);
  });
  const missing = [...metadata.keys()].filter((name) => !seen.has(name));
  if (missing.length) throw new Error(`Stale HTTP catalogue notes: ${missing.join(", ")}`);
  return rows;
}

function staticReferenceRows(root: string): string[] {
  const { capabilities: declared } = JSON.parse(read(root, capabilities)) as {
    capabilities: { id: string; methods: string[]; routes: string[] }[];
  };
  const site = JSON.parse(read(root, siteRoutes)) as { routes: { path: string }[] };
  const source = read(root, staticHost);
  const healthPath = /if \(pathname === "([^"]+)"\) \{\s+const body = health\(current\.env\)/u.exec(source)?.[1];
  const gate = /if \(((?:request\.method === "[A-Z]+"(?:\s*\|\|\s*)?)+)\) return true;/u.exec(source)?.[1];
  const methods = methodLiterals(gate ?? "");
  const witness = `${link(staticHost)} · ${link(`${reference}/serve.test.ts`, "test")}`;
  return inventoryRows(declared, (entry) => entry.id, notes(`
reference-catalog | Serve the built HTML page
runtime-health | Report liveness
`), (entry, note) => {
    const addresses = entry.id === "runtime-health" ? [healthPath] : site.routes.map((route) => route.path);
    if (!methods.length || !addresses.every(Boolean)
      || JSON.stringify([...entry.routes].sort()) !== JSON.stringify(addresses.sort())
      || JSON.stringify([...entry.methods].sort()) !== JSON.stringify([...methods].sort())) {
      throw new Error(`Public reference capability ${entry.id} disagrees with ${staticHost} or ${siteRoutes}`);
    }
    return entry.routes.flatMap((address) => entry.methods.map((method) => {
      const body = method === "HEAD" ? " with headers only" : entry.id === "runtime-health" ? " with a JSON body" : "";
      return `| \`${method} ${address}\` | ${note.purpose}${body} | Public OCI ${witness} |`;
    })).join("\n");
  });
}

function referenceRows(root: string): string[] {
  const profiles = [
    { name: "Subscription", source: `${reference}/subscriptionProfile.ts`, witness: `${reference}/subscriptionProfile.test.ts`,
      pattern: /\["(\/api\/bff\/[^"]+)", \{ method: "(\w+)"/gu },
    { name: "Identity", source: identityPolicy, witness: "server/runtime/auth/identityReadiness.test.ts",
      pattern: /\["(\/api\/bff\/[^"]+)", "(\w+)"\]/gu },
    { name: "Operations", source: referenceHost, witness: `${reference}/m14OperationsBinding.test.ts`,
      pattern: /pathname === "(\/api\/bff\/[^"]+)" \? options\.operations\?\.(\w+)/gu },
  ];
  const entries = new Map<string, Route & { mounts: string[] }>();
  for (const profile of profiles) {
    for (const [, address, method] of read(root, profile.source).matchAll(profile.pattern)) {
      const httpMethod = profile.name === "Operations" ? "GET" : method!;
      const mount = `${profile.name} ${link(profile.source, "source")} · ${link(profile.witness, "test")}`;
      const entry = entries.get(address!);
      if (entry && entry.method !== httpMethod) throw new Error(`Reference methods differ for ${address}`);
      if (entry) entry.mounts.push(mount);
      else entries.set(address!, { source: profile.source, address: address!, method: httpMethod, mounts: [mount] });
    }
  }
  return inventoryRows([...entries.values()], (route) => route.address, referenceNotes, (route, note) =>
    `| \`${route.method} ${route.address}\` | ${note.purpose}${note.condition ? `. ${note.condition}.` : ""} | ${route.mounts.join("<br>")} |`);
}

function starterRows(root: string): string[] {
  const source = read(root, contracts);
  const declarations = [...source.matchAll(/^ {2}\['([\w.]+)', checked(?:AtBinding)?\('([\w]+)'/gmu)]
    .map(([, action, admission]) => ({ action: action!, admission: admission! }));
  const files = readdirSync(join(root, starter, "host")).filter((file) => file.endsWith(".ts")).sort()
    .map((file) => `${starter}/host/${file}`);
  const producers = files.filter((file) => ![starterHost, starterFixture, `${starter}/host/fixture-actions.ts`].includes(file))
    .map((file) => ({ file, source: read(root, file) }));
  const fixture = read(root, `${starter}/host/fixture-actions.ts`);
  return inventoryRows(declarations, (entry) => entry.action, actionNotes, ({ action, admission }, note) => {
    const producer = producers.find(({ source }) => source.includes(`actions['${action}'] =`) || source.includes(`'${action}': `));
    const owner = action === "application.status" ? starterHost
      : action === "storefront.catalogue" ? native
      : producer?.file ?? `${starter}/host/bindings.ts`;
    const availability = [note.condition ?? "PostgreSQL binding", ...(fixture.includes(`actions['${action}'] =`) || action === "application.status" ? ["Fixture"] : [])].join(" · ");
    return `| \`/api/actions/${action}\` | ${note.purpose} | ${admission} | ${availability} | ${link(owner)} |`;
  });
}

function starterExtraRows(root: string): string[] {
  const hostSource = read(root, starterHost);
  const fixtureSource = read(root, starterFixture);
  const entries: Route[] = [];
  const apiPaths = new Map([...hostSource.matchAll(/^const (\w+) = ['"](\/api\/[^'"]+)['"];/gmu)]
    .map(([, name, path]) => [name!, path!]));
  const methodAndPath = /url\.pathname === (?:['"](\/api\/[^'"]+)['"]|(\w+))\s*&&\s*request\.method === ['"]([A-Z]+)['"]|request\.method === ['"]([A-Z]+)['"]\s*&&\s*url\.pathname === (?:['"](\/api\/[^'"]+)['"]|(\w+))/gu;
  for (const branch of hostSource.matchAll(methodAndPath)) {
    const [, literal, name, method, reversedMethod, reversedLiteral, reversedName] = branch;
    const address = literal ?? reversedLiteral ?? apiPaths.get((name ?? reversedName)!);
    if (address) entries.push({ address, method: (method ?? reversedMethod)!, source: starterHost });
  }
  entries.sort((left, right) => left.address.localeCompare(right.address, "en"));
  for (const [, path] of read(root, native).matchAll(/path: `(\/api\/webhooks\/\$\{[^}]+\})`/gu)) {
    entries.push({ address: path!.replace(/\$\{[^}]+\}/u, "{provider}"), method: "POST", source: native });
  }
  const fixturePrefix = /^const prefix = '([^']+)';/mu;
  const prefix = fixturePrefix.exec(fixtureSource)?.[1];
  if (!prefix) throw new Error("Missing fixture route prefix in HTTP catalogue");
  const initial = /if \(request\.method === '([A-Z]+)' && url\.pathname === '([^']+)' && !readSession\(/u.exec(fixtureSource);
  if (initial) {
    entries.push({ address: initial[2]!, method: initial[1]!, source: starterFixture, witness: `${starter}/test/fixture-host.test.ts` });
  }
  for (const [, path, method] of fixtureSource.matchAll(/if \(url\.pathname === `\$\{prefix\}([\w-]+)`\) \{\s+if \(request\.method !== '(\w+)'\)/gu)) {
    entries.push({ address: prefix + path, method: method!, source: starterFixture });
  }
  const readMethod = /if \(request\.method !== '([A-Z]+)'\) \{\s+response\.writeHead\(405, [^\n]+\n\s+return true;\s+\}\s+const path = url\.pathname\.slice\(prefix\.length\);/u.exec(fixtureSource)?.[1];
  if (!readMethod) throw new Error(`Missing HTTP catalogue fixture route method in ${starterFixture}`);
  for (const [, path] of fixtureSource.matchAll(/if \(id && extra\.length === 0 && kind === '(state|scenario)'\)/gu)) {
    entries.push({ address: `${prefix}${path}/{id}`, method: readMethod, source: starterFixture });
  }
  const stateSource = read(root, starterFixtureStates);
  const observer = /export const fixtureObserverAddress = `\$\{prefix\}([^`]+)`/u.exec(stateSource)?.[1];
  if (observer && fixtureSource.includes("if (url.pathname === fixtureObserverAddress)")) {
    if (fixturePrefix.exec(stateSource)?.[1] !== prefix) {
      throw new Error(`HTTP catalogue fixture route prefix in ${starterFixtureStates} disagrees with ${starterFixture}`);
    }
    entries.push({ address: prefix + observer, method: readMethod, source: starterFixture, declaration: starterFixtureStates });
  }
  return inventoryRows(entries, (entry) => `${entry.method} ${entry.address}`, starterExtras, (entry, note) => {
    const declaration = entry.declaration ? ` · ${link(entry.declaration, "address declaration")}` : "";
    const witness = entry.witness ? ` · ${link(entry.witness, "test")}` : "";
    return `| \`${entry.method} ${entry.address}\` | ${note.purpose} | ${note.condition ?? "Standard starter"} | ${link(entry.source)}${declaration}${witness} |`;
  });
}

const delegatedMethodGuards = new Map([
  ["/api/auth-send-email", "packages/platform/src/communications/authSendEmailHook.ts"],
  ["/api/ops/cron-audit", "server/ops/cronAudit.ts"],
  ["/api/ops/platform-watchdog", "server/ops/platformWatchdog.ts"],
]);

const deniedMethodGuard = /\bif \(((?:req\.method !== "[A-Z]+"\s*&&\s*)*req\.method !== "[A-Z]+")\)/u;

function standaloneMethods(root: string, address: string, sourcePath: string): string {
  const owner = delegatedMethodGuards.get(address) ?? sourcePath;
  const source = read(root, owner);
  const guard = deniedMethodGuard.exec(source)?.[1];
  if (guard) return methodLiterals(guard).join(", ");
  if (owner !== sourcePath || ["/api/csp-report", "/api/unsubscribe", "/api/cron/promotion-claim-sweep"].includes(address)) {
    throw new Error(`Missing HTTP catalogue method guard in ${owner}`);
  }
  if (!address.startsWith("/api/cron/")) return "Host-defined";
  if (source.includes("runManagedSweepCron")) {
    const runner = "api/_cron/managedSweepCron.ts";
    const allowed = /allowedMethods:\s*\[([^\]]+)\]/u.exec(source)?.[1]
      ?? /const allowedMethods = options\.allowedMethods \?\? \[([^\]]+)\]/u.exec(read(root, runner))?.[1];
    const methods = methodLiterals(allowed ?? "");
    if (methods.length) return methods.join(", ");
    throw new Error(`Missing HTTP catalogue method list in ${sourcePath} or ${runner}`);
  }
  if (source.includes("runAccountingCron")) {
    const runner = "api/_cron/accountingJobRunner.ts";
    const kind = /runAccountingCron\(req, "([^"]+)"\)/u.exec(source)?.[1];
    const policy = /const methodAllowed = kind === "([^"]+)"\s*\? ([^\n]+)\s*:\s*([^;]+);/u.exec(read(root, runner));
    if (kind && policy) {
      const methods = methodLiterals((kind === policy[1] ? policy[2] : policy[3])!);
      if (methods.length) return methods.join(", ");
    }
    throw new Error(`Missing HTTP catalogue accounting method policy in ${sourcePath} or ${runner}`);
  }
  const cronGuard = "packages/platform/src/scheduler/cronGuard.ts";
  const cronMethods = deniedMethodGuard.exec(read(root, cronGuard))?.[1];
  if (!cronMethods) throw new Error(`Missing HTTP catalogue method guard in ${cronGuard}`);
  return methodLiterals(cronMethods).join(", ");
}

// Keep adapter-specific names in their owning source files. The documentation
// describes those entrypoints by purpose, and checkout search can open the file
// from its exact request path.
const adapterEntryNotes = notes(`
tracking | Refresh carrier shipment tracking | GET, POST
dispatch | Send fulfillment work to an external provider | GET, POST
product-sync | Sync products with a fulfillment provider | GET, POST
reconciliation | Reconcile fulfillment with its provider | GET, POST
stock-sync | Sync stock levels with a fulfillment provider | GET, POST
delivery-reconciliation | Reconcile email delivery state with its transport | GET, POST
webhook | Receive delivery events from an email transport | POST, OPTIONS
`);

function sourceInventory(root: string) {
  const files = readdirSync(join(root, "api"), { recursive: true, encoding: "utf8" })
    .map(file => file.replaceAll(sep, "/"));
  const entries = files
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && !file.split("/").some((part) => part.startsWith("_")))
    .sort()
    .map((file) => ({ address: `/api/${file.slice(0, -3)}`, source: `api/${file}`, witness: `api/${file.slice(0, -3)}.test.ts` }));
  const filesByPath = new Set(files.map((file) => `api/${file}`));
  const direct = entries.filter((entry) => entryNotes.has(entry.address));
  const sourceRows = inventoryRows(direct, (entry) => entry.address, entryNotes, (entry, note) => {
    const evidence = filesByPath.has(entry.witness) ? ` · ${link(entry.witness, "test")}` : "";
    const methods = standaloneMethods(root, entry.address, entry.source);
    return `| \`${entry.address}\` | ${methods} | ${note.purpose}${note.condition ? `. ${note.condition}.` : ""} | ${link(entry.source)}${evidence} |`;
  });
  const adapterEntries = entries.filter((entry) => !entryNotes.has(entry.address)).map(({ address }) => {
    const suffix = [...adapterEntryNotes.keys()].filter((name) => address.endsWith(`-${name}`))
      .sort((left, right) => right.length - left.length)[0];
    if (!suffix) throw new Error(`Missing HTTP catalogue note for source entrypoint: ${address}`);
    return { suffix, parent: `${posix.dirname(address).slice(1)}/` };
  });
  const adapterRows = inventoryRows(adapterEntries, (entry) => entry.suffix, adapterEntryNotes,
    (entry, note) => `| ${note.purpose} | ${note.condition} | ${link(entry.parent, "Source directory")} |`);
  return { sourceRows, adapterRows };
}

export function renderHttpEndpointCatalogue(root: string): string {
  const current = read(root, HTTP_ENDPOINTS_PATH);
  const start = "<!-- http-endpoints:start -->";
  const end = "<!-- http-endpoints:end -->";
  const [before, content] = current.split(start);
  const [generated, after] = content?.split(end) ?? [];
  if (generated === undefined || after === undefined || current.split(start).length !== 2 || current.split(end).length !== 2)
    throw new Error(`Expected one HTTP catalogue region in ${HTTP_ENDPOINTS_PATH}`);
  const actions = starterRows(root);
  const { sourceRows, adapterRows } = sourceInventory(root);
  const lines = [
    "## Public reference and optional profiles", "",
    `The public OCI rows come from the ${link(capabilities, "capability manifest")} and ${link(siteRoutes, "site route manifest")}. The ${link(`${reference}/serve.test.ts`, "static-host tests")} exercise HTML, health and excluded API paths.`,
    "The BFF rows below are opt-in. For the disposable subscription and identity hosts, selection uses `OPENLUP_REFERENCE_PROFILE` and the profile's startup admission. Operations takes host-supplied bindings. Communications takes routes from its supplied admission object.", "",
    "| HTTP route | Purpose and conditions | Profile and witness |", "| --- | --- | --- |",
    ...staticReferenceRows(root),
    ...referenceRows(root), "",
    "## Starter actions", "",
    `The registry declares **${actions.length}** managed actions.`, "",
    `Use POST for the starter paths below. The general admission class comes from the ${link(contracts, "action registry")}. The named handler can impose narrower conditions. With configured data, the starter's ${link(native, "PostgreSQL composition")} and ${link(`${starter}/browser/native-intake-contract.ts`, "binding witness")} expose the runtime bindings. The ${link(`${starter}/test/bindings.test.ts`, "action contract tests")} cover request and response behavior. The ${link(`${starter}/test/fixture-host.test.ts`, "fixture host tests")} exercise local scenarios.`, "",
    "| POST path | Purpose | Admission class | Availability | Handler or dispatch |", "| --- | --- | --- | --- | --- |",
    ...actions, "",
    "### Other starter routes", "",
    "| Method and path | Purpose | Availability | Host |", "| --- | --- | --- | --- |",
    `| \`POST /api/actions/<operation>\` | Dispatch an adopter-supplied \`store.*\` operation | Declared in the adopter's \`owned/host-mount.ts\`. The mount selects public, customer or operator admission. | ${link(starterHost, "dispatch")} · ${link(`${starter}/docs/customization.md#add-a-store-operation`, "mount guide")} · ${link(`${starter}/host/store-operations.ts`, "mount and admission")} · ${link(`${starter}/test/store-operations.test.ts`, "test")} |`,
    ...starterExtraRows(root), "",
    `Examples with their own listeners include \`POST /drafts\` in ${link("examples/own-stack/app.mjs", "own-stack")} (${link("examples/own-stack/verify.test.mjs", "witness")}) and temporary \`GET /{id}/start\`, \`GET /{id}/return\` and \`GET /{id}/done\` in the ${link(`${starter}/host/provider-qualification.ts`, "payment qualification tool")}. These listeners belong to the examples.`, "",
    "## Standalone source entrypoints", "",
    "These paths identify source entrypoints. The default OCI does not mount them. Read the handler for its allowed methods, job gates and authorization. Cron schedule selection belongs to the host.", "",
    "| Source path | Methods | Purpose | Handler and adjacent witness |", "| --- | --- | --- | --- |",
    ...sourceRows, "",
    "### Provider-specific source entrypoints", "",
    "These source entrypoints also require explicit host binding. Their exact names live in the source files. Search an exact request path with `openlup-context repo search` to open its handler, or inspect the linked directory.", "",
    "| Purpose | Methods | Source inventory |", "| --- | --- | --- |",
    ...adapterRows, "",
  ];
  return `${before}${start}\n${lines.join("\n")}\n${end}${after}`;
}
