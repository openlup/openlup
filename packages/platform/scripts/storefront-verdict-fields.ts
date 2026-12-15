import ts from "typescript";

// The one definition of "a field of the storefront verdict": every property of the
// `StorefrontVerdict` type at every depth, read from its declaration with the
// TypeScript compiler. The field-meaning witness and any generated reference read
// the verdict's fields only through this module. It reads text, never a file.

/** One property of `StorefrontVerdict`, at any depth. */
export type StorefrontVerdictField = {
  /** Dotted path from the verdict; an array element's properties are written `steps[].index`. */
  readonly path: string;
  /** The property's TSDoc text with whitespace collapsed, or `""` when it has none. */
  readonly doc: string;
  /** Declared with `?`. */
  readonly optional: boolean;
  /** Declared with a `| null` member. */
  readonly nullable: boolean;
  /** Declared with an open-set `(string & {})` member. */
  readonly open: boolean;
  /** A `Record<…>` property: one path, whatever keys it holds. */
  readonly keyed: boolean;
  /** The declared type without `null` and the open-set member: `object` and `object[]` for a nested property list, else its source text. */
  readonly type: string;
};

const VERDICT_TYPE = "StorefrontVerdict";

/** Every property of `StorefrontVerdict` in declaration order, each parent before its members. */
export function storefrontVerdictFields(source: string, fileName = "storefrontVerdict.ts"): StorefrontVerdictField[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2022, true);
  const alias = file.statements.find((node): node is ts.TypeAliasDeclaration => ts.isTypeAliasDeclaration(node) && node.name.text === VERDICT_TYPE);
  if (alias === undefined || !ts.isTypeLiteralNode(alias.type)) throw new Error(`${fileName} declares no ${VERDICT_TYPE} type literal.`);
  const fields: StorefrontVerdictField[] = [];
  collect(alias.type, "", file, fields);
  return fields;
}

function collect(literal: ts.TypeLiteralNode, prefix: string, file: ts.SourceFile, fields: StorefrontVerdictField[]): void {
  for (const member of literal.members) {
    if (!ts.isPropertySignature(member) || member.type === undefined || !(ts.isIdentifier(member.name) || ts.isStringLiteral(member.name))) {
      throw new Error(`${VERDICT_TYPE} member "${member.getText(file)}" is not a named property with a type.`);
    }
    const path = `${prefix}${member.name.text}`;
    const members = ts.isUnionTypeNode(member.type) ? [...member.type.types] : [member.type];
    const declared = members.filter((node) => !isNull(node) && !isOpenSet(node));
    const only = declared.length === 1 ? declared[0]! : undefined;
    const element = only !== undefined && ts.isArrayTypeNode(only) ? unparenthesized(only.elementType) : undefined;
    const nested = only !== undefined && ts.isTypeLiteralNode(only) ? only : undefined;
    const elements = element !== undefined && ts.isTypeLiteralNode(element) ? element : undefined;
    fields.push({
      path,
      doc: docOf(member),
      optional: member.questionToken !== undefined,
      nullable: members.some(isNull),
      open: members.some(isOpenSet),
      keyed: only !== undefined && ts.isTypeReferenceNode(only) && ts.isIdentifier(only.typeName) && only.typeName.text === "Record",
      type: nested !== undefined ? "object" : elements !== undefined ? "object[]" : declared.map((node) => node.getText(file)).join(" | "),
    });
    if (nested !== undefined) collect(nested, `${path}.`, file, fields);
    if (elements !== undefined) collect(elements, `${path}[].`, file, fields);
  }
}

function unparenthesized(node: ts.TypeNode): ts.TypeNode {
  return ts.isParenthesizedTypeNode(node) ? unparenthesized(node.type) : node;
}

function isNull(node: ts.TypeNode): boolean {
  return ts.isLiteralTypeNode(node) && node.literal.kind === ts.SyntaxKind.NullKeyword;
}

/** `(string & {})`: the member that keeps an open set's known values from closing it. */
function isOpenSet(node: ts.TypeNode): boolean {
  const inner = unparenthesized(node);
  return ts.isIntersectionTypeNode(inner) && inner.types.length === 2
    && inner.types.some((part) => part.kind === ts.SyntaxKind.StringKeyword)
    && inner.types.some((part) => ts.isTypeLiteralNode(part) && part.members.length === 0);
}

function docOf(member: ts.PropertySignature): string {
  return ts.getJSDocCommentsAndTags(member).filter(ts.isJSDoc)
    .map((doc) => ts.getTextOfJSDocComment(doc.comment) ?? "").join(" ").replace(/\s+/gu, " ").trim();
}

/**
 * Where the storefront runner gets the value of a verdict field:
 *
 * - `checked`: the runner checks the value before writing it; the meaning says how.
 * - `derived`: the runner computes the value from the scenario, the run or its own constants.
 * - `caller`: the runner copies the value from its options, the adapter, the proof file or the page
 *   handle without verifying it; the meaning is exactly "<what it holds>, as supplied by the caller; not
 *   verified[, else <default>]." and says nothing of what the runner does with the value.
 * - `observer`: the runner copies the value from the observer without verifying it; the meaning says
 *   "as the observer reports" and "not verified".
 */
export type StorefrontVerdictProvenance = "checked" | "derived" | "caller" | "observer" | "upgrade";

/**
 * Every verdict field's provenance, with the runner expression it comes from (`runStorefrontScenario` in
 * `src/storefront/testing/runner.ts`). Internal: the field-meaning witness reads it; it is not packed.
 */
export const storefrontVerdictProvenance: Readonly<Record<string, readonly [StorefrontVerdictProvenance, string]>> = {
  formatVersion: ["derived", "verdictOf: the constant 1"],
  upgrade: ["upgrade", "The starter upgrade proof supplies the version transition."],
  "upgrade.from": ["upgrade", "The starter upgrade proof reads the predecessor version from the store origin."],
  "upgrade.to": ["upgrade", "The starter upgrade proof records the target version it exercises."],
  purchaseEvidence: ["checked", "Optional PostgreSQL checkout proof checked by hasStorefrontPurchaseEvidence."],
  "purchaseEvidence.schemaVersion": ["checked", "The version identifying the selected line contract."],
  "purchaseEvidence.client": ["checked", "The client serving the observed checkout, identified from the installed surface."],
  "purchaseEvidence.purchaseMode": ["checked", "The subscription mode read from the validated quote."],
  "purchaseEvidence.lines": ["checked", "The items in the validated selection, without buyer or provider data."],
  "purchaseEvidence.lines[].lineKey": ["checked", "The source key of the observed checkout line."],
  "purchaseEvidence.lines[].mode": ["checked", "The purchase mode of the observed checkout line."],
  "purchaseEvidence.lines[].sku": ["checked", "The catalogue SKU from the quote."],
  "purchaseEvidence.lines[].quantity": ["checked", "The positive integer quantity for this SKU."],
  "purchaseEvidence.cadenceDays": ["checked", "The positive initial interval in days returned by the quote."],
  "purchaseEvidence.currency": ["checked", "The three-letter currency in which all observed totals must agree."],
  "purchaseEvidence.quotedMinor": ["checked", "The total returned by the server, in minor units."],
  "purchaseEvidence.displayedMinor": ["checked", "The matching total confirmed against the visible payable amount."],
  "purchaseEvidence.consentRequired": ["checked", "Whether checkout required explicit consent to the displayed terms."],
  "purchaseEvidence.previousQuotedMinor": ["checked", "The total before the price change, in minor units."],
  "purchaseEvidence.previousDisplayedMinor": ["checked", "The previous payable amount confirmed on the page before consent."],
  "purchaseEvidence.submittedMinor": ["checked", "The expected amount on the actual order request, in minor units."],
  "purchaseEvidence.orderMinor": ["checked", "The order total read back from PostgreSQL, in minor units."],
  "purchaseEvidence.settledMinor": ["checked", "The settled intent amount read back from PostgreSQL, in minor units."],
  "purchaseEvidence.pendingCaptures": ["checked", "The number of captured payments before activation completed."],
  "purchaseEvidence.completedCaptures": ["checked", "The number of captured payments after the original activation was repaired."],
  "purchaseEvidence.activations": ["checked", "The number of active subscriptions attached to the original order after repair."],
  "purchaseEvidence.acceptances": ["checked", "The number of acceptances for the order, client and activated subscription after repair."],
  "purchaseEvidence.termsMatch": ["checked", "The accepted disclosure and confirmed schedule, including amounts and intervals for mixed orders."],
  "purchaseEvidence.renewals": ["checked", "The two renewal orders required after a mixed checkout."],
  "purchaseEvidence.renewals[].cycle": ["checked", "The second or third delivery in sequence."],
  "purchaseEvidence.renewals[].lines": ["checked", "The exact recurring items in the renewal order."],
  "purchaseEvidence.renewals[].lines[].sku": ["checked", "The recurring SKU on the renewal order."],
  "purchaseEvidence.renewals[].lines[].quantity": ["checked", "The quantity of that recurring SKU."],
  "purchaseEvidence.renewals[].quotedMinor": ["checked", "The amount disclosed before the initial purchase."],
  "purchaseEvidence.renewals[].settledMinor": ["checked", "The amount settled on this cycle."],
  "purchaseEvidence.renewals[].captures": ["checked", "Exactly one capture for this renewal."],
  "purchaseEvidence.renewals[].cadenceDays": ["checked", "The interval checked against the buyer's confirmed plan."],
  runId: ["checked", "options.runId, refused unless it matches RUN_ID"],
  completedAt: ["derived", "utcInstant(clock.now()) in finish, which refuses a reading outside integer milliseconds"],
  scenario: ["checked", "resolveScenario: a catalogue id, or a scenario object scenarioProblem accepts"],
  tier: ["caller", "options.tier"],
  profile: ["caller", "options.profile"],
  channel: ["caller", "options.channel ?? \"browser_ui\""],
  width: ["checked", "options.width: a positive integer equal to page.width() for browser_ui; copied otherwise"],
  result: ["derived", "finish: the first judged finding's result, else passed or safety_only"],
  control: ["derived", "effectiveControl"],
  "control.kind": ["derived", "effectiveControl"],
  "control.action": ["derived", "effectiveControl: omit_action only"],
  "control.negates": ["derived", "effectiveControl: the scenario's negates, or the other policy's state"],
  "control.applied": ["derived", "applied: from the control run's record"],
  stimulus: ["derived", "clean.matched"],
  steps: ["derived", "records.flatMap(record => record.steps)"],
  "steps[].index": ["derived", "the step loop's index"],
  "steps[].run": ["derived", "runOnce(run)"],
  "steps[].phase": ["derived", "phase: settle, control, arrange, observe or stimulus"],
  "steps[].action": ["derived", "the act step's action unless skipped"],
  "steps[].expectedAnchor": ["derived", "progressOf(step, policy)"],
  "steps[].observedAnchors": ["caller", "page.anchors(locators)"],
  "steps[].path": ["caller", "page.path()"],
  "steps[].elapsedMs": ["derived", "elapsed(begin) after sampling"],
  "steps[].commands": ["derived", "decide: the interceptor's matched requests"],
  "steps[].commands[].operation": ["derived", "decide: create matcher first, then read"],
  "steps[].commands[].ordinal": ["derived", "decide: the run's ordinal counter"],
  "steps[].commands[].key": ["derived", "decide"],
  "steps[].commands[].key.present": ["derived", "decide: request.header(keyHeader)"],
  "steps[].commands[].key.sameAs": ["derived", "decide: the run's key map"],
  "steps[].ledger": ["observer", "observer.ledger(subject) after the step"],
  "steps[].ledger.orders": ["observer", "observer.ledger(subject)"],
  "steps[].ledger.payableOrders": ["observer", "observer.ledger(subject)"],
  "steps[].ledger.holds": ["observer", "observer.ledger(subject)"],
  "steps[].ledger.attempts": ["observer", "observer.ledger(subject)"],
  "steps[].ledger.captures": ["observer", "observer.ledger(subject)"],
  findings: ["derived", "finish: judged findings in judgement order"],
  "findings[].code": ["derived", "add(code, …)"],
  "findings[].run": ["derived", "add(…, run, …)"],
  "findings[].step": ["derived", "add(…, step, …)"],
  "findings[].field": ["derived", "add(…, field)"],
  "findings[].observed": ["derived", "findingText(code, cause, facts).observed"],
  "findings[].cause": ["derived", "findingText(code, cause, facts).cause"],
  "findings[].fix": ["derived", "findingText(code, cause, facts).fix"],
  "findings[].recheck": ["caller", "adapter.recheck ?? proofFile.recheck, else a sentence"],
  build: ["caller", "options.build"],
  "build.source": ["caller", "options.build.source ?? \"claimed\""],
  "build.packages": ["caller", "options.build.packages"],
  "build.packages[].name": ["caller", "options.build.packages"],
  "build.packages[].version": ["caller", "options.build.packages"],
  "build.packages[].integrity": ["caller", "options.build.packages"],
  "build.clients": ["caller", "options.build.clients"],
  "build.clients[].name": ["caller", "options.build.clients"],
  "build.clients[].digest": ["caller", "options.build.clients"],
  "build.proofFile": ["caller", "options.build.proofFile"],
  harness: ["derived", "verdictOf: harness"],
  "harness.runnerVersion": ["caller", "options.harness.runnerVersion"],
  "harness.catalogueVersion": ["derived", "CATALOGUE_VERSION"],
  "harness.adapter": ["derived", "verdictOf: default or custom"],
  "harness.adapter.kind": ["derived", "adapter === undefined"],
  "harness.adapter.fields": ["derived", "adapterFields: defined own enumerable keys projected by adapterVerdictFields, deduplicated and sorted"],
  "harness.adapter.digest": ["caller", "options.harness.adapterDigest ?? null"],
  "harness.autoProgress": ["caller", "adapter.autoProgress ?? proofFile.autoProgress ?? []"],
  "harness.observer": ["observer", "observer.kind"],
  "harness.declaredOutcomes": ["checked", "outcomes.capabilities, each refused unless a name, sorted"],
  durations: ["derived", "finish"],
  "durations.totalMs": ["derived", "finish: clock.now() minus the first reading"],
  "durations.byPhase": ["derived", "byPhase: elapsedMs summed per phase"],
};
