export type Status = "PASS" | "WARN" | "SKIP" | "FAIL";
export type CheckResult = { check: string; status: Status; detail: string; notes?: string[] };
export type Change = { path: string; deleted: boolean };
export type AddedLine = { path: string; line: number; text: string };
export type Finding = AddedLine & { reason: string };
export type Outcome = { code: number | null; stdout: string; output: string; missing: boolean; timedOut: boolean; seconds: number };
export type SeparateTest = { path: string; command: string };
export type FanOutCulprit = { path: string; testCount: number; postgresCount: number };
export type AffectedSelectionMeta = {
  totalAffectedFiles: number;
  narrowed: boolean;
  narrowedReason?: string;
  deferredFiles: string[];
  deferredPostgresFiles: string[];
  culprits: FanOutCulprit[];
  estimatedWallMs: number;
  fullEstimatedWallMs: number;
  highRiskDurableChange: boolean;
};
export type TestSelection = { files: string[]; separate: SeparateTest[]; unknown: string[]; affectedMeta?: AffectedSelectionMeta };
export type ForkChanges = { base: string; untrackedPaths: string[]; changes: Change[] };
export type CheckTiming = { name: string; milliseconds: number };
export type TimedCheck = CheckTiming & { outcome: CheckResult[] };
export type CheckSpec = Readonly<Parameters<typeof runTimedCheck>>;

export function formatCheckLine({ status, check, detail }: CheckResult): string {
  return `${status} ${check}: ${detail}`;
}

export const tail = (output: string, count = 30): string[] => output.split("\n").filter((line) => line.trim()).slice(-count);
export const lastLine = (output: string): string => tail(output, 1)[0]?.trim() ?? "";
export const findingNotes = (findings: readonly Finding[]): string[] => findings.map(({ path, line, reason, text }) => `${path}:${line}: ${reason}: ${text.trim().slice(0, 120)}`);

export const elapsed = (started: number) => performance.now() - started;
export const seconds = (milliseconds: number) => `${(milliseconds / 1000).toFixed(2)} s`;

export function print(result: CheckResult): void {
  console.log(formatCheckLine(result));
  const notes = result.notes ?? [];
  for (const note of notes.slice(0, 40)) console.log(`    ${note}`);
  if (notes.length > 40) console.log(`    ... ${notes.length - 40} more`);
}

export function formatFailureDigest(results: readonly CheckResult[], maxLines = 10): string[] {
  const failed = results.filter((result) => result.status === "FAIL");
  if (failed.length === 0) return [];
  const lines = [`preflight: failure digest (${failed.length} failed check${failed.length === 1 ? "" : "s"}):`];
  for (const result of failed) {
    const firstSignal = (result.notes ?? []).find((note) =>
      /^\s*(?:FAIL\b|×\s|❯\s|AssertionError:|Error:|TypeError:)|(?:^|\s)error TS\d+:/u.test(note),
    );
    const suffix = firstSignal ? ` | ${firstSignal.trim().slice(0, 140)}` : "";
    lines.push(`  - ${result.check}: ${result.detail}${suffix}`);
    if (lines.length >= maxLines) break;
  }
  return lines;
}

export function printTimings(started: number, timings: readonly CheckTiming[]): void {
  const checks = timings.map(({ name, milliseconds }) => `${name} ${seconds(milliseconds)}`).join(", ");
  console.log(`preflight: wall time ${seconds(elapsed(started))} total; ${checks}`);
}

export async function runTimedCheck(name: string, work: () => Promise<CheckResult | CheckResult[]> | CheckResult | CheckResult[]): Promise<TimedCheck> {
  const started = performance.now();
  try {
    const result = work();
    const outcome = [result instanceof Promise ? await result : result].flat();
    return { name, milliseconds: elapsed(started), outcome };
  } catch (error) {
    const detail = (error as Error).message;
    return { name, milliseconds: elapsed(started), outcome: [{ check: name, status: "FAIL", detail, notes: tail(detail) }] };
  }
}
