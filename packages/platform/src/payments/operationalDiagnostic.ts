/** Runs a diagnostic now and preserves the payment response when it throws or rejects later. */
export function settleDiagnostic(write: () => unknown): void {
  void (async () => {
    try { await write(); }
    catch { /* The diagnostic is lost; the response is not. */ }
  })();
}

/** Writes one line to the server error log. Every value must be a fixed word, a checked code or a row id of this platform,
 * so the line needs no serializer that a host could have extended. */
export function writeDiagnosticLine(name: string, details: Readonly<Record<string, string | null>>): void {
  settleDiagnostic(() => {
    const line = Object.entries(details).map(([key, value]) => `"${key}":${value === null ? "null" : `"${value}"`}`).join(",");
    return console.error(name, `{${line}}`);
  });
}

/** The value if it is a row id of this platform, else null. */
export function rowId(value: unknown): string | null {
  return typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(value) ? value : null;
}
