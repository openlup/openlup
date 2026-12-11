export interface ClientUnit {
  directory: string;
  output: string;
  outputPath: string;
  paths: 'all' | readonly string[];
  buildCommand: string;
  dependencyMode?: 'application';
  development?: { origin: string; command: string };
}

export const managedRoot: string;
export const applicationRoot: string;
export const proofPath: string;
export const ownedAssetPrefix: string;
export function clientRefusal(code: string, observed: string, cause: string, fix: string, recheck?: string): Error & {
  code: string; observed: string; causeText: string; fix: string; recheck: string;
};
export function readClientUnit(root?: string): ClientUnit | undefined;
export function parseClientUnit(value: unknown, root: string): ClientUnit | undefined;
export function isWithin(root: string, path: string): boolean;
export function matchesClientPrefix(path: string, prefix: string): boolean;
export function clientServes(unit: ClientUnit | undefined, path: string): boolean;
export function admitApplicationClient(root: string, unit: ClientUnit | undefined): {
  tsc: string; vite: string; viteModule: string;
} | undefined;
export function checkClientInstall(unit: ClientUnit, install?: boolean): number;
export function runClientTask(root: string, task: 'install' | 'typecheck' | 'build', unit?: ClientUnit): number;
