import { readFileSync, readdirSync } from "node:fs";
import { join, posix, sep } from "node:path";
import { documentationDigest } from "./documentation-git.ts";

export const HTTP_ENDPOINTS_PATH = "docs/platform/HTTP_ENDPOINTS.md";

const starter = "examples/neutral-store";
const contracts = `${starter}/shared/operation-types.ts`;
const starterHost = `${starter}/host/server.ts`;
const starterClientUnit = `${starter}/client-unit.mjs`;
const starterClientBuilds = `${starter}/host/client-builds.ts`;
const storeMount = `${starter}/host/store-operations.ts`;
const starterFixture = `${starter}/host/fixture-mode.ts`;
const starterFixtureStates = `${starter}/host/fixture-states.ts`;
const native = `${starter}/host/native-composition.ts`;
const reference = "server/runtime/public-reference";
const referenceHost = `${reference}/serve.ts`;
const staticHost = `${reference}/serve-static.ts`;
const subscriptionProfile = `${reference}/subscriptionProfile.ts`;
const communicationsMount = `${reference}/communications.ts`;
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
account.deliveryAlignmentConfirm | Confirm a delivered replacement shipment with matching evidence. The fixture refuses confirmation.
account.deliveryPreference | Read or save delivery preferences
account.invoice | List invoices for an order or download a document
account.support | Request an address or privacy review or read your support receipts
account.invoiceCorrection | Request a correction to an invoice
account.orderDetail | Read detail for a customer order
account.orders | List customer orders or read an owned order
account.paymentMethodSetup | Report saved payment method setup as unconfigured
account.paymentMethods | List saved methods. Unknown card details and default status are null.
account.paymentPreference | Read or save payment preferences
account.profile | Update the customer profile
account.cart | Read or replace the signed-in customer’s saved selection | Native host with a cart pool and savedCartDays enabled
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
operator.adminInvite | Invite a new operator account | Host operator invitation handler
operator.support | Find and record the disposition of customer requests
operator.adminList | List operator accounts and roles
operator.adminRemove | Revoke an operator account and its sessions | Host operator removal handler
operator.bundle | Read one product bundle
operator.bundleCommand | Edit a bundle, its target price or its lifecycle state
operator.bundles | List bundles
operator.cancelFulfillment | Cancel a fulfillment order
operator.cancelUnpaid | Cancel an unpaid order | Commerce operator record
operator.catalogDrafts | Read, write or prepare catalogue drafts | Publication preparation can require the catalogue publication connection
operator.catalogPublication | Read or operate catalogue publication and price setup | Catalogue publication connection
operator.catalogStockList | Read catalogue stock and inventory projections
operator.commsHistory | Inspect redacted customer message history
operator.commsCopy | Request one confirmed copy of a delivered parcel notice
operator.commsOutboxList | Inspect the shared event outbox
operator.commsOutboxReplay | Refuse replay of shared events in the starter
operator.commsPreview | Report that template preview is unavailable in the starter
operator.customer | Read a customer support record | Active communications operator record
operator.customerCorrectEmail | Correct a customer email and revoke active sessions
operator.customerDetail | Read customer summary, orders and subscriptions
operator.customerSearch | Search customer support records | Active communications operator record
operator.customersList | List and filter customer records
operator.delivery | Record a shipment tracking or delivery event
operator.dunningList | List overdue or dunning renewal cases
operator.dunningRetry | Schedule or trigger a dunning payment retry | Host dunning retry rail
operator.externalRefund | Record a refund made outside OpenLup | Commerce operator record
operator.handoff | Record handoff to a carrier
operator.hold | Place a hold on order fulfillment | Commerce operator record
operator.invoice | Read the invoice state for an order
operator.label | Record parcel label information
operator.omsAddNote | Add an internal operator note to an order
operator.omsExportCsv | Export filtered OMS orders as CSV
operator.omsGetOrderDetail | Read detailed OMS order view and notes
operator.omsGroupActivation | Retry pending subscription groups or reserve a paid group for refund | Commerce operator record
operator.exceptionsAssign | Claim a support case, transfer or accept it, or extend its deadline
operator.exceptionsList | Review support exceptions across orders and subscriptions
operator.omsListOrders | List and filter OMS orders
operator.order | Read details for an order
operator.orders | List orders in the operator console
operator.partnerTransition | Move a partner application to another state
operator.partners | List partner applications
operator.prepareShipment | Prepare the first parcel of a paid order
operator.releaseRenewalHold | Release a renewal held by an order that will never be sent
operator.paymentLink | Copy or queue a checkout payment link
operator.privacyApproveExport | Approve a pending personal data export request | Host privacy export approval handler
operator.privacyExecuteErasure | Execute an eligible personal data erasure request | Host privacy erasure execution handler
operator.privacyListRequests | List personal data export and erasure requests
operator.recovery | Issue payment recovery for an eligible failed renewal | Active communications operator record
operator.refundCheck | Look up an unanswered or unconfirmed order refund without sending money
operator.refundOrder | Refund a paid order or a received return in full or by item | Commerce operator record
operator.refundPreview | Show the exact refund amount or the next step when the store cannot send it
operator.release | Release an order fulfillment hold | Commerce operator record
operator.replacement | Request a replacement shipment
operator.returnApprove | Approve a return request | Commerce operator record
operator.returnInspect | Record return inspection details
operator.returnDecideStock | Decide stock disposition for a received return item | Host return stock owner
operator.returnLinkRefund | Confirm that a settled refund paid a received return, without sending money | Commerce operator record
operator.returnIssueRefund | Issue refund settlement for an inspected return | Host return refund settlement rail
operator.returnRecordReceipt | Record parcel receipt for a return request
operator.returnReject | Reject a return request | Commerce operator record
operator.returnsList | List return requests in the operator console
operator.reviewModerate | Publish or hide an order review
operator.reviews | List order reviews
operator.settingsRead | Read active workspace settings values
operator.shipment | Read details for a shipment
operator.shipments | List shipments
operator.subscriptionCancel | Cancel a customer subscription with reason
operator.subscriptionNextDate | Update a subscription's next billing date
operator.subscriptionPause | Pause a customer subscription with reason
operator.subscriptionResume | Resume a paused customer subscription
operator.stockCount | Record the stock that an operator counted for one SKU
operator.systemDiagnostics | Read platform health and diagnostic status
operator.workspaceMetadata | Read workspace capabilities and custom admin actions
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
/api/bff/admin/platform/alerts | Read operational alerts | Requires operations ports, a Host matching \`APP_BASE_URL\` and operator access
/api/bff/admin/platform/pipeline | Read the operational pipeline | Requires operations ports and a Host matching \`APP_BASE_URL\`. The public route policy returns 503 before authorization when mounted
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
/api/cron/carrier-tracking-sweep | Poll undelivered parcels via CarrierTrackingPort | Requires host registration, cron bearer authorization and \`CARRIER_TRACKING_SWEEP_ENABLED\` before sweep work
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
export const EXAMPLE_LISTENER_LINE = `Examples with their own listeners include \`POST /drafts\` in ${link("examples/own-stack/app.mjs", "own-stack")} (${link("examples/own-stack/verify.test.mjs", "witness")}) and temporary \`GET /{id}/start\`, \`GET /{id}/return\` and \`GET /{id}/done\` in the ${link(`${starter}/host/provider-qualification.ts`, "payment qualification tool")}. These listeners belong to the examples.`;
const read = (root: string, path: string) => readFileSync(join(root, path), "utf8");
const methodLiterals = (expression: string) => [...expression.matchAll(/"([A-Z]+)"/gu)].map(([, method]) => method!);

function methodList(literals: string | undefined): string[] {
  return literals && /^\s*"[A-Z]+"(?:\s*,\s*"[A-Z]+")*\s*,?\s*$/u.test(literals) ? methodLiterals(literals) : [];
}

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

function staticReferenceMethods(source: string): string[] {
  const gate = /if \(((?:request\.method === "[A-Z]+"(?:\s*\|\|\s*)?)+)\) return true;/u.exec(source)?.[1];
  return methodLiterals(gate ?? "");
}

function staticReferenceRows(root: string): string[] {
  const { capabilities: declared } = JSON.parse(read(root, capabilities)) as {
    capabilities: { id: string; methods: string[]; routes: string[] }[];
  };
  const site = JSON.parse(read(root, siteRoutes)) as { routes: { path: string }[] };
  const source = read(root, staticHost);
  const healthPath = /if \(pathname === "([^"]+)"\) \{\s+const body = health\(current\.env\)/u.exec(source)?.[1];
  const methods = staticReferenceMethods(source);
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

function operationsRoutes(source: string) {
  const block = /const operationsRead = ([\s\S]+?)\bvoid observed\(/u.exec(source)?.[1] ?? "";
  const routes = [...block.matchAll(/pathname === "(\/api\/[^"]+)" \? options\.operations\?\.\w+/gu)]
    .map(([, address]) => address!);
  const [, dispatchPrefix, alternatives] = /pattern: \/\^((?:\\\/[a-z-]+)+)\\\/\(\?:([a-z|-]+)\)\$\//u.exec(block) ?? [];
  const dispatchPaths = alternatives?.split("|").map((name) => dispatchPrefix!.replaceAll("\\/", "/") + "/" + name);
  const predicate = /if \(((?:req\.method !== "[A-Z]+"(?:\s*&&\s*)?)+)\) return sendMethodNotAllowed\(decorated, \[([^\]]+)\]\);/u.exec(block);
  const methods = methodLiterals(predicate?.[1] ?? "").sort().join(", ");
  const allow = methodList(predicate?.[2]).sort().join(", ");
  if (!routes.length || routes.toSorted().join() !== dispatchPaths?.sort().join() || !methods || methods !== allow) {
    throw new Error(`HTTP catalogue operations paths, method predicate or Allow disagree in ${referenceHost}`);
  }
  return routes.map((address) => ({ address, method: methods }));
}

function optionalReferencePageRows(root: string, host: string): string[] {
  const sharedMethods = staticReferenceMethods(read(root, staticHost));
  const sharedGate = host.indexOf("if (!allowStaticMethod(request, res)) return;");
  const rows = new Map<string, string[]>();
  const add = (path: string, methods: string[], mount: string) => {
    for (const method of methods) {
      const key = `${method} ${path}`;
      const mounts = rows.get(key) ?? [];
      mounts.push(mount);
      rows.set(key, mounts);
    }
  };
  const sharedProfiles = [
    { name: "Identity", variable: "IDENTITY_PAGES", selection: "identity", source: identityPolicy,
      admission: "Selected disposable identity profile, owned startup admission, matching Host and identity build",
      witness: "server/runtime/auth/referenceIdentity.test.ts" },
    { name: "Subscription", variable: "SUBSCRIPTION_PAGES", selection: "subscription", source: subscriptionProfile,
      admission: "Selected disposable subscription profile, startup admission, matching Host and subscription build",
      witness: `${reference}/browserIdentity.test.ts` },
  ];
  for (const profile of sharedProfiles) {
    const branch = host.indexOf(`if (${profile.selection} && ${profile.variable}.has(pathname))`);
    const declaration = read(root, profile.source).split("\n").find((line) => line.startsWith(`export const ${profile.variable} = new Set([`));
    const paths = [...(declaration ?? "").matchAll(/"(\/[^"]*)"/gu)].map(([, path]) => path!);
    if (!paths.length || !sharedMethods.length || sharedGate === -1 || branch <= sharedGate) {
      throw new Error(`Missing HTTP catalogue mount for ${profile.variable} in ${profile.source} or ${referenceHost}`);
    }
    const mount = `${profile.name}: ${profile.admission}. ${link(profile.source, "page set")} · ${link(staticHost, "method guard")} · ${link(profile.witness, "test")}`;
    for (const path of paths) add(path, sharedMethods, mount);
  }
  const communicationsPath = /return Object\.freeze\(\{[^\n]*\bpage:\s*"(\/[^"]+)"/u.exec(read(root, communicationsMount))?.[1];
  const communicationsMethods = methodList(/if\s*\(pathname\s*===\s*communications\.page\)\s*\{\s*if\s*\(!\[([^\]]+)\]\.includes\(request\.method\s*\?\?\s*""\)\)/u.exec(host)?.[1] ?? "");
  if (!communicationsPath || !communicationsMethods.length) {
    throw new Error(`Missing HTTP catalogue communications page in ${communicationsMount} or ${referenceHost}`);
  }
  add(communicationsPath, communicationsMethods,
    `Communications: Selected profile, current module admission, matching Host and communications build. ${link(communicationsMount, "mount")} · ${link(`${reference}/communications.test.ts`, "admission test")}`);
  return [...rows].map(([route, mounts]) => `| \`${route}\` | ${mounts.join("<br>")} |`);
}

function referenceRows(root: string, host: string): string[] {
  const profiles = [
    { name: "Subscription", source: subscriptionProfile, witness: `${reference}/subscriptionProfile.test.ts`,
      routes: [...read(root, subscriptionProfile).matchAll(/\["(\/api\/bff\/[^"]+)", \{ method: "(\w+)"/gu)]
        .map(([, address, method]) => ({ address: address!, method: method! })) },
    { name: "Identity", source: identityPolicy, witness: "server/runtime/auth/identityReadiness.test.ts",
      routes: [...read(root, identityPolicy).matchAll(/\["(\/api\/bff\/[^"]+)", "(\w+)"\]/gu)]
        .map(([, address, method]) => ({ address: address!, method: method! })) },
    { name: "Operations", source: referenceHost, witness: `${reference}/m14OperationsBinding.test.ts`,
      routes: operationsRoutes(host) },
  ];
  const entries = new Map<string, Map<string, string[]>>();
  for (const profile of profiles) {
    for (const { address, method } of profile.routes) {
      const byMethod = entries.get(address) ?? new Map<string, string[]>();
      const mounts = byMethod.get(method) ?? [];
      mounts.push(`${profile.name} ${link(profile.source, "source")} · ${link(profile.witness, "test")}`);
      byMethod.set(method, mounts);
      entries.set(address, byMethod);
    }
  }
  return inventoryRows([...entries], ([address]) => address, referenceNotes, ([address, byMethod], note) =>
    [...byMethod].map(([method, mounts]) =>
      `| \`${method} ${address}\` | ${note.purpose}${note.condition ? `. ${note.condition}.` : ""} | ${mounts.join("<br>")} |`).join("\n"));
}

function starterActionDispatch(root: string, source: string) {
  const paths = read(root, `${starter}/shared/action-path.ts`);
  const [, clientPrefix, version] = /const actionsRoot = '([^']+)';\s*export const storefrontV1Root = actionsRoot \+ '(v1\/)';/u.exec(paths) ?? [];
  const [, prefix, method, slicePrefix] = /if \(url\.pathname\.startsWith\('([^']+)'\)\) \{\s*if \(request\.method !== '([A-Z]+)'\) \{[^\n]+\}\s*const versioned = url\.pathname\.startsWith\(storefrontV1Root\);\s*const operation = versioned \? url\.pathname\.slice\(storefrontV1Root\.length\) : url\.pathname\.slice\('([^']+)'\.length\);/u.exec(source) ?? [];
  if (!prefix || !method || prefix !== slicePrefix || prefix !== clientPrefix || !version) {
    throw new Error(`HTTP catalogue starter action prefix, dispatch slice or method disagree in ${starterHost}`);
  }
  return { prefix, method, trialPrefix: prefix + version };
}

function starterRows(root: string, actionPrefix: string): string[] {
  const source = read(root, contracts);
  const declarations = [...source.matchAll(/^ {2}\['([\w.]+)', checked(?:AtBinding)?\('([\w]+)'/gmu)]
    .map(([, action, admission]) => ({ action: action!, admission: admission! }));
  const files = readdirSync(join(root, starter, "host")).filter((file) => file.endsWith(".ts")).sort()
    .map((file) => `${starter}/host/${file}`);
  const producers = files.filter((file) => ![starterHost, starterFixture, `${starter}/host/storefront-v1.ts`, `${starter}/host/fixture-actions.ts`].includes(file))
    .map((file) => ({ file, source: read(root, file) }));
  const fixture = read(root, `${starter}/host/fixture-actions.ts`);
  return inventoryRows(declarations, (entry) => entry.action, actionNotes, ({ action, admission }, note) => {
    const producer = producers.find(({ source }) => source.includes(`actions['${action}'] =`) || source.includes(`'${action}': `));
    const owner = action === "application.status" ? starterHost
      : action === "storefront.catalogue" ? native
      : producer?.file ?? `${starter}/host/bindings.ts`;
    const availability = [note.condition ?? "PostgreSQL binding", ...(fixture.includes(`actions['${action}'] =`) || action === "application.status" ? ["Fixture"] : [])].join(" · ");
    return `| \`${actionPrefix}${action}\` | ${note.purpose} | ${admission} | ${availability} | ${link(owner)} |`;
  });
}

function starterExtraRows(root: string, hostSource: string): string[] {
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

function starterWebhookRows(root: string, host: string): string[] {
  const method = /async function readWebhookBuffer\([^\n]+\{\s*if \(request\.method !== '([A-Z]+)'\)/u.exec(host)?.[1];
  const paymentPath = /path: `(\/[^`]*\$\{activePaymentRail\.provider\})`/u.exec(read(root, native))?.[1];
  const mount = read(root, storeMount);
  const mountPath = /readonly path: `(\/[^\x60]*\$\{string\})`/u.exec(mount)?.[1];
  const validatedPrefix = /const webhookPathPattern = \/\^((?:\\\/[a-z-]+)+\\\/)/u.exec(mount)?.[1]?.replaceAll("\\/", "/");
  if (!method || !paymentPath || !mountPath || mountPath.replace("${string}", "") !== validatedPrefix
    || !host.includes("const customWebhook = providerWebhookRoutes.find(route => route.path === parsedUrl.pathname);")
    || !/if \(customWebhook\) \{\s*const rawBody = await readWebhookBuffer\(request, response\);/u.test(host)
    || !/if \(bindings\.paymentWebhook && parsedUrl\.pathname === bindings\.paymentWebhook\.path\) \{\s*const rawBody = await readWebhookBuffer\(request, response\);/u.test(host)) {
    throw new Error(`Missing HTTP catalogue webhook path or dispatch guard in ${starterHost}, ${native} or ${storeMount}`);
  }
  return [
    `| \`${method} ${paymentPath.replace("${activePaymentRail.provider}", "{provider}")}\` | Receive payment events | PostgreSQL composition with a provider payment rail | ${link(native, "path")} · ${link(starterHost, "dispatch")} |`,
    `| \`${method} ${mountPath.replace("${string}", "<provider>")}\` | Dispatch an adopter-supplied webhook with the raw body | Adopter's \`owned/host-mount.ts\` exports \`providerWebhookRoutes\` | ${link(storeMount, "mount and validation")} · ${link(starterHost, "dispatch")} · ${link(`${starter}/test/provider-slot.test.ts`, "test")} |`,
  ];
}

function starterBrowserRows(root: string, host: string): string[] {
  const gate = /if \(url\.pathname\.startsWith\('\/api\/'\)\) \{[^\n]+return; \}\s*if \(((?:request\.method !== '[A-Z]+'\s*&&\s*)*request\.method !== '[A-Z]+')\) \{\s*sendJson\(response, 405,/u.exec(host)?.[1];
  const unit = read(root, starterClientUnit);
  const builds = read(root, starterClientBuilds);
  const proofPath = /^export const proofPath = '([^']+)';/mu.exec(unit)?.[1];
  const assetPrefix = /^export const ownedAssetPrefix = '(\/[^']+)';/mu.exec(unit)?.[1];
  const hostSelection = /const name = [^\n]+clientForPath\(unit, path\);\s*const build = clientBuilds\.find\(item => item\.name === name\);/u;
  const unitSelection = /export function clientForPath\([^\n]+\{\s*return clientServes\(unit, path\) \|\| \(unit && matchesClientPrefix\(path, ownedAssetPrefix\)\) \? 'owned' : 'managed';/u;
  const pagePolicy = /^export function clientServes\(unit, path\) \{\s*return unit\?\.paths === 'all' \|\| Boolean\(unit\?\.paths\.some\(prefix => matchesClientPrefix\(path, prefix\)\)\);\s*\}/mu;
  const prefixPolicy = /^const exactClientPaths = new Set\(\['\/', '\/pl', '\/account', '\/konto'\]\);\s*export function matchesClientPrefix\(path, prefix\) \{\s*const clean = path\.length > 1 \? path\.replace\(\/\\\/\+\$\/u, ''\) : path;\s*if \(exactClientPaths\.has\(prefix\)\) return clean === prefix;\s*return clean === prefix \|\| clean\.startsWith\(prefix \+ '\/'\);\s*\}/mu;
  if (!gate || !proofPath || !assetPrefix || !hostSelection.test(host) || !unitSelection.test(builds)
    || !pagePolicy.test(unit) || !prefixPolicy.test(unit)) {
    throw new Error(`Missing HTTP catalogue browser method guard or client selection in ${starterHost}, ${starterClientUnit} or ${starterClientBuilds}`);
  }
  const methods = [...gate.matchAll(/'([A-Z]+)'/gu)].map(([, method]) => method);
  const evidence = `${link(starterHost, "dispatch and method guard")} · ${link(starterClientUnit, "client declaration")} · ${link(starterClientBuilds, "build selection")} · ${link(`${starter}/test/extract.test.ts`, "extraction test")}`;
  return [
    ...methods.map((method) => `| \`${method} /<page>\` | Serve pages from the adopter-owned client on configured non-API paths | Build \`owned/client/\` and set \`host.client.outputDirectory\` in \`${proofPath}\`. Set \`host.client.paths\` to \`"all"\` or to a list of path prefixes. Other page paths use the managed client. | ${evidence} |`),
    ...methods.map((method) => `| \`${method} ${assetPrefix}/<asset>\` | Serve assets from the adopter-owned client build | The selected owned build serves this asset prefix when \`host.client\` is configured, independently of its page paths. | ${evidence} |`),
  ];
}

const delegatedMethodGuards = new Map([
  ["/api/auth-send-email", "packages/platform/src/communications/authSendEmailHook.ts"],
  ["/api/ops/cron-audit", "server/ops/cronAudit.ts"],
  ["/api/ops/platform-watchdog", "server/ops/platformWatchdog.ts"],
]);

const deniedMethodGuard = /\bif \(((?:req\.method !== "[A-Z]+"\s*&&\s*)*req\.method !== "[A-Z]+")\)/u;

type ReadSource = (path: string) => string;

function managedSweepOptionEntries(options: string): string[] | undefined {
  // Split only top-level commas. Keep callback bodies, comments and literals opaque.
  const tokens = /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|\x60(?:\\[\s\S]|\$\{[A-Za-z_$][\w$]*\}|[^\x60\\$]|\$(?!\{))*\x60|[()[\]{},/"'\x60]/gu;
  const closers: string[] = [];
  const entries: string[] = [];
  let start = 0;
  for (const { 0: token, index } of options.matchAll(tokens)) {
    const opening = "([{".indexOf(token);
    if (opening !== -1) closers.push(")]}"[opening]!);
    else if (")]}".includes(token)) {
      if (closers.pop() !== token) return undefined;
    } else if (token.length === 1 && token !== ",") {
      // The token pattern left a quote, backtick or slash it could not read.
      return undefined;
    } else if (token === "," && !closers.length) {
      entries.push(options.slice(start, index).trim());
      start = index + 1;
    }
  }
  const last = options.slice(start).trim();
  if (last) entries.push(last);
  return closers.length ? undefined : entries;
}

function managedSweepMethods(readSource: ReadSource, sourcePath: string, source: string): string[] | undefined {
  if (!/\brunManagedSweepCron\b/u.test(source)) return undefined;
  const runner = importedAdapterOwner(source, sourcePath, "runManagedSweepCron", "../_cron/managedSweepCron");
  // The publication check runs on bare Node. Read the returned options block
  // for both call forms and require review when its method policy is indirect.
  const [, , options] = /^([ \t]*)return\s+runManagedSweepCron\s*(?:<[\s\S]+?>\s*)?\(\s*\{([\s\S]+?)^\1\}\s*\);/mu.exec(source) ?? [];
  const calls = [...source.matchAll(/\brunManagedSweepCron\s*[<(]/gu)].length;
  if (calls !== 1 || !options) {
    throw new Error(`Missing or unsupported HTTP catalogue managed sweep call in ${sourcePath}`);
  }
  const entries = managedSweepOptionEntries(options);
  const property = /^([A-Za-z_$][\w$]*|"allowedMethods"|'allowedMethods')\s*(?::[\s\S]+)?$/u;
  const names = entries?.map((entry) => property.exec(entry)?.[1]?.replace(/["']/gu, ""));
  if (!entries || !names?.every((name) => name && name !== "__proto__")
    || new Set(names).size !== names.length) {
    throw new Error(`Missing or unsupported HTTP catalogue managed sweep method list in ${sourcePath}`);
  }
  const override = entries[names.indexOf("allowedMethods")];
  const implementation = readSource(runner);
  const policy = /const allowedMethods\s*=\s*options\.allowedMethods\s*\?\?\s*\[([^\]]+)\];\s*if\s*\(!options\.req\.method\s*\|\|\s*!allowedMethods\.includes\(options\.req\.method as "[A-Z]+"(?:\s*\|\s*"[A-Z]+")*\)\)\s*\{\s*return \{ status: 405, headers: \{ allow: allowedMethods\.join\(", "\) \}/u.exec(implementation);
  const defaults = methodList(policy?.[1]);
  if (!defaults.length) throw new Error(`Missing HTTP catalogue managed sweep default or guard in ${runner}`);
  if (override === undefined) return defaults;
  const methods = methodList(/^[^:]+:\s*\[([^\]]+)\]$/u.exec(override)?.[1]);
  if (!methods.length) {
    throw new Error(`Missing or unsupported HTTP catalogue managed sweep method list in ${sourcePath}`);
  }
  return methods;
}

function standaloneMethods(root: string, address: string, sourcePath: string): string {
  const owner = delegatedMethodGuards.get(address) ?? sourcePath;
  const source = read(root, owner);
  const sweep = managedSweepMethods(path => read(root, path), owner, source);
  if (sweep) return sweep.join(", ");
  const guard = deniedMethodGuard.exec(source)?.[1];
  if (guard) return methodLiterals(guard).join(", ");
  if (owner !== sourcePath || ["/api/csp-report", "/api/unsubscribe", "/api/cron/promotion-claim-sweep"].includes(address)) {
    throw new Error(`Missing HTTP catalogue method guard in ${owner}`);
  }
  if (!address.startsWith("/api/cron/")) return "Host-defined";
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

// Published notes use roles. Exact entrypoint names stay in the source tree.
const adapterEntryNotes = notes(`
tracking | Refresh carrier shipment tracking
dispatch | Send fulfillment work to an external provider
product-sync | Sync products with a fulfillment provider
reconciliation | Reconcile fulfillment with its provider
stock-sync | Sync stock levels with a fulfillment provider
delivery-reconciliation | Reconcile email delivery state with its transport
webhook | Receive delivery events from an email transport
`);

function importedAdapterOwner(source: string, entry: string, symbol: string | undefined, directory: string): string {
  const imports = [...source.matchAll(/import\s*\{([^{}]+)\}\s*from "([.][^"]+)\.js";/gu)];
  const relative = imports.find(([, names, path]) => path?.startsWith(directory)
    && names?.split(",").some((name) => name.trim() === symbol))?.[2];
  if (!relative) throw new Error(`Missing HTTP catalogue method owner in ${entry}`);
  return posix.join(posix.dirname(entry), relative + ".ts");
}

function providerWebhookMethods(readSource: ReadSource, entry: string, witness: string, source: string) {
  const factory = /const handle = (create\w+WebhookHandler)\(\{/u.exec(source)?.[1];
  const owner = importedAdapterOwner(source, entry, factory, "../server/domains/communications/");
  const routeEarly = /if \(req\.method === "([A-Z]+)"\) return send\(res, 200, "ok"\);/u.exec(source)?.[1];
  const handler = readSource(owner);
  const handlerEarly = /if \(request\.method === "([A-Z]+)"\) return \{ status: 200, body: "ok" \};/u.exec(handler)?.[1];
  const delivery = /Object\.assign\(req, \{ method: "([A-Z]+)", headers: \{/u.exec(readSource(witness))?.[1];
  if (!routeEarly || !handlerEarly || !delivery || [routeEarly, handlerEarly].includes(delivery)
    || [...source.matchAll(/\breq\.method\b/gu)].length !== 2 || [...handler.matchAll(/\brequest\.method\b/gu)].length !== 1
    || !/await handle\(\{\s*method: req\.method,/u.test(source)) {
    throw new Error(`Missing or inconsistent HTTP catalogue webhook methods in ${entry}, ${owner} or ${witness}`);
  }
  return { delivery, routeEarly, handlerEarly };
}

function adapterCronMethods(readSource: ReadSource, entry: string, source: string): string[] {
  const sweep = managedSweepMethods(readSource, entry, source);
  if (sweep) return sweep.sort();
  const runner = /const result = await (run\w+Cron)\(req\);/u.exec(source)?.[1];
  const owner = importedAdapterOwner(source, entry, runner, "../_cron/");
  const declaration = readSource(owner).split(`export async function ${runner}(`)[1] ?? "";
  const firstStatement = /^\): Promise<[^\n]+> \{\s*([^\n]+)/mu.exec(declaration)?.[1] ?? "";
  const methodGuard = deniedMethodGuard.exec(firstStatement)?.[1];
  const methods = methodLiterals(methodGuard ?? "").sort();
  if (!methods.length) throw new Error(`Missing HTTP catalogue method guard in ${owner}`);
  return methods;
}

export function isSourceEntrypoint(file: string): boolean {
  return file.startsWith("api/") && file.endsWith(".ts") && !file.endsWith(".test.ts")
    && !file.split("/").some(part => part.startsWith("_"));
}

function sourceEntrypoints(files: string[]) {
  return files
    .filter(isSourceEntrypoint)
    .sort()
    .map(source => ({ address: `/${source.slice(0, -3)}`, source, witness: `${source.slice(0, -3)}.test.ts` }));
}

function providerEntries(entries: ReturnType<typeof sourceEntrypoints>, readSource: ReadSource) {
  return entries.filter(entry => !entryNotes.has(entry.address)).map(({ address, source, witness }) => {
    const suffix = [...adapterEntryNotes.keys()].filter(name => address.endsWith(`-${name}`))
      .sort((left, right) => right.length - left.length)[0];
    if (!suffix) throw new Error(`Missing HTTP catalogue note for source entrypoint: ${address}`);
    const implementation = readSource(source);
    const parent = `${posix.dirname(address).slice(1)}/`;
    if (suffix === "webhook") {
      const semantics = providerWebhookMethods(readSource, source, witness, implementation);
      const methods = `${semantics.delivery} witnessed for delivery · ${semantics.routeEarly} early response at entrypoint · ${semantics.handlerEarly} early response in handler`;
      return { address, suffix, parent, methods, semantics };
    }
    const semantics = adapterCronMethods(readSource, source, implementation);
    return { address, suffix, parent, methods: semantics.join(", "), semantics };
  });
}

function providerDigest(entries: ReturnType<typeof providerEntries>): string {
  // Entry paths and cron method lists are already in canonical order.
  return documentationDigest(JSON.stringify(entries.map(({ address, semantics }) => [address, semantics])));
}

export function checkedProviderMethod(address: string, method: string, files: string[], readSource: ReadSource): string | undefined {
  const expected = /^<!-- Provider entrypoint path and method inventory: (sha256-[a-f0-9]{64}) -->$/mu.exec(readSource(HTTP_ENDPOINTS_PATH))?.[1];
  if (!expected) return undefined;
  const entries = providerEntries(sourceEntrypoints(files), readSource);
  if (providerDigest(entries) !== expected) return undefined;
  const entry = entries.find(candidate => candidate.address === address);
  if (!entry) return undefined;
  const { semantics } = entry;
  if (Array.isArray(semantics)) return semantics.includes(method) ? "listed in the cron method guard" : undefined;
  if (method === semantics.delivery) return "witnessed for webhook delivery";
  const early = [method === semantics.routeEarly ? "entrypoint" : "", method === semantics.handlerEarly ? "handler" : ""].filter(Boolean);
  return early.length ? `early webhook response at ${early.join(" and ")}` : undefined;
}

function sourceInventory(root: string) {
  const files = readdirSync(join(root, "api"), { recursive: true, encoding: "utf8" })
    .map(file => `api/${file.replaceAll(sep, "/")}`);
  const entries = sourceEntrypoints(files);
  const filesByPath = new Set(files);
  const direct = entries.filter(entry => entryNotes.has(entry.address));
  const sourceRows = inventoryRows(direct, entry => entry.address, entryNotes, (entry, note) => {
    const evidence = filesByPath.has(entry.witness) ? ` · ${link(entry.witness, "test")}` : "";
    const methods = standaloneMethods(root, entry.address, entry.source);
    return `| \`${entry.address}\` | ${methods} | ${note.purpose}${note.condition ? `. ${note.condition}.` : ""} | ${link(entry.source)}${evidence} |`;
  });
  const adapterEntries = providerEntries(entries, path => read(root, path));
  const roles = [...adapterEntryNotes.keys()];
  const rowsByRole = adapterEntries.toSorted((left, right) => roles.indexOf(left.suffix) - roles.indexOf(right.suffix));
  const adapterRows = inventoryRows(rowsByRole, (entry) => entry.suffix, adapterEntryNotes,
    (entry, note) => `| ${note.purpose} | ${entry.methods} | ${link(entry.parent, "Source directory")} |`);
  return { sourceRows, adapterRows, adapterDigest: providerDigest(adapterEntries) };
}

export function renderHttpEndpointCatalogue(root: string): string {
  const current = read(root, HTTP_ENDPOINTS_PATH);
  const start = "<!-- http-endpoints:start -->";
  const end = "<!-- http-endpoints:end -->";
  const [before, content] = current.split(start);
  const [generated, after] = content?.split(end) ?? [];
  if (generated === undefined || after === undefined || current.split(start).length !== 2 || current.split(end).length !== 2)
    throw new Error(`Expected one HTTP catalogue region in ${HTTP_ENDPOINTS_PATH}`);
  const host = read(root, starterHost);
  const { prefix: actionPrefix, method: actionMethod, trialPrefix } = starterActionDispatch(root, host);
  const actions = starterRows(root, actionPrefix);
  const referenceSource = read(root, referenceHost);
  const { sourceRows, adapterRows, adapterDigest } = sourceInventory(root);
  const lines = [
    "## Public reference and optional profiles", "",
    `The public OCI rows come from the ${link(capabilities, "capability manifest")} and ${link(siteRoutes, "site route manifest")}. The ${link(`${reference}/serve.test.ts`, "static-host tests")} exercise HTML, health and excluded API paths.`,
    "The BFF rows below are opt-in. For the disposable subscription and identity hosts, selection uses `OPENLUP_REFERENCE_PROFILE` and the profile's startup admission. Operations takes host-supplied bindings. Communications takes routes from its supplied admission object.", "",
    "| HTTP route | Purpose and conditions | Profile and witness |", "| --- | --- | --- |",
    ...staticReferenceRows(root),
    ...referenceRows(root, referenceSource), "",
    "### Optional browser pages", "",
    `The ${link(referenceHost, "reference host")} serves these pages only for the selected profile.`, "",
    "| HTTP route | Profile, conditions and witness |", "| --- | --- |",
    ...optionalReferencePageRows(root, referenceSource), "",
    "## Starter actions", "",
    `The registry declares **${actions.length}** managed actions.`, "",
    `Use ${actionMethod} for the starter paths below. The general admission class comes from the ${link(contracts, "action registry")}. The named handler can impose narrower conditions. With configured data, the starter's ${link(native, "PostgreSQL composition")} and ${link(`${starter}/browser/native-intake-contract.ts`, "binding witness")} expose the runtime bindings. The ${link(`${starter}/test/bindings.test.ts`, "action contract tests")} cover request and response behavior. The ${link(`${starter}/test/fixture-host.test.ts`, "fixture host tests")} exercise local scenarios.`, "",
    `| ${actionMethod} path | Purpose | Admission class | Availability | Handler or dispatch |`, "| --- | --- | --- | --- | --- |",
    ...actions, "",
    "### Other starter routes", "",
    "| Method and path | Purpose | Availability | Host |", "| --- | --- | --- | --- |",
    `| \`${actionMethod} ${actionPrefix}<operation>\` | Dispatch an adopter-supplied \`store.*\` operation | Declared in the adopter's \`owned/host-mount.ts\`. The mount selects public, customer or operator admission. | ${link(starterHost, "dispatch")} · ${link(`${starter}/docs/customization.md#add-a-store-operation`, "mount guide")} · ${link(`${starter}/host/store-operations.ts`, "mount and admission")} · ${link(`${starter}/test/store-operations.test.ts`, "test")} |`,
    `| \`${actionMethod} ${trialPrefix}<operation>\` | Experimental storefront subset with resume and inspection only for continuation and payment | Explicit local US database Sandbox. Use the versioned status first. | ${link(`${starter}/host/storefront-v1.ts`, "allowed operations")} · ${link(`${starter}/docs/ownership.md#local-storefront-http-trial`, "trial conditions")} · ${link(`${starter}/test/store-brief.test.ts`, "test")} |`,
    ...starterWebhookRows(root, host),
    ...starterExtraRows(root, host),
    ...starterBrowserRows(root, host), "",
    EXAMPLE_LISTENER_LINE, "",
    "## Standalone source entrypoints", "",
    "These paths identify source entrypoints. The default OCI does not mount them. Read the handler for its allowed methods, job gates and authorization. Cron schedule selection belongs to the host.", "",
    "| Source path | Methods | Purpose | Handler and adjacent witness |", "| --- | --- | --- | --- |",
    ...sourceRows, "",
    "### Provider-specific source entrypoints", "",
    "These source entrypoints require explicit host binding. Find the exact request path in the linked source directory.", "",
    "| Purpose | Methods | Source inventory |", "| --- | --- | --- |",
    ...adapterRows, "",
    `<!-- Provider entrypoint path and method inventory: ${adapterDigest} -->`, "",
  ];
  return `${before}${start}\n${lines.join("\n")}\n${end}${after}`;
}
