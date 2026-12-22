import type { imageIo } from './ci-image-pull.mjs';
export const FIXTURE_PARTS: readonly ['managed', 'owned'];
export type FixturePart = (typeof FIXTURE_PARTS)[number];
export const FIXTURE_PART_PHASES: Readonly<Record<FixturePart, readonly string[]>>;
export interface BrowserOptions { manifest: string; commit: string; localImage?: string; tier?: 'fixture'; fixturePart?: 'all' | FixturePart }
export function parseArguments(args: string[]): BrowserOptions;
export function resolveBrowserImage(io?: typeof imageIo, localImage?: string): Promise<string>;
export function withCleanup<T>(work: (defer: (release: () => unknown | Promise<unknown>) => void) => Promise<T>): Promise<T>;
export function withConnectionCleanup<T>(work: (defer: (release: () => unknown | Promise<unknown>) => void, guard: <C extends { on(event: 'error', listener: (error: Error) => void): unknown }>(connection: C) => C, recordLoss: (code: string) => void) => Promise<T>): Promise<T>;
export function scanPrivateOutput(output: string, privateValues?: string[]): void;
export function browserContainerArguments(app: string, reference: string, name: string, localImage?: string, mounts?: string[]): string[];
export function browserArguments(app: string, reference: string, name: string, localImage?: string): string[];
type CandidateCommand = (file: string, args: string[], cwd?: string) => string;
export function proveIncompleteStarterLock(application: string, prepare: (run: CandidateCommand) => unknown, run: CandidateCommand): void;
export function runStarterBrowser(options: BrowserOptions): Promise<void>;
export function acquireStarterPostgres(defer: (release: () => Promise<unknown>) => void, io?: {
  start: typeof import('../tests/helpers/postgresContainer.ts').runPostgresContainer;
  ready: typeof import('../tests/helpers/postgresContainer.ts').waitForPostgresTcpReady;
}): Promise<import('../tests/helpers/postgresContainer.ts').PostgresContainer & { password: string }>;
export function capturePrivateValues(message: Record<string, unknown>): string[];
export interface CareBrowserFixture { id: string; baseURL: string; ownerUrl: string; runtimeUrl: string; state: string }
export function writeBrowserFixtures(app: string, entries: CareBrowserFixture[]): Promise<void>;
export function watchStarterHost(child: import('node:child_process').ChildProcess, configuration: string,
  defer: (release: () => Promise<void>) => void, recordLoss: (code: string) => void): () => boolean;

export const fixtureStateTests: readonly string[];
export const ownedExclusiveReviewTests: readonly string[];
export function runRequiredBrowserWitness(options: {
  label: string; report: string; run: () => Promise<unknown>; recheck: string; privateValues: string[];
  requiredTitles: readonly string[]; count?: number;
}): Promise<void>;

export function assertDatabaseQuoteParity(tests: readonly { title: string; status: string; project: string }[],
  projects: readonly string[], witness?: 'storefront proof price parity' | 'commerce expectations'): void;
export function assertCommerceExpectations(tests: readonly { title: string; status: string; project: string; evidence?: string[] }[],
  projects: readonly string[], source: string): void;
