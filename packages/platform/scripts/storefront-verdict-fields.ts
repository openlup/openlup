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
