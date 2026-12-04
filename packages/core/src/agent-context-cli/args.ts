// CLI argument parsing for openlup-context subcommands.
// Kernel exports never import this file.
import { MAX_HIT_LIMIT, resolveHitLimit } from "./search.js";

export type ParsedSearchArgs = {
  help: boolean;
  root: string;
  task: string;
  json: boolean;
  code: boolean;
  packageCode: boolean;
  limit?: number;
};

export type ParsedImpactArgs = {
  help: boolean;
  root: string;
  from: string;
  to?: string;
  manifestPath?: string;
  rail?: "managed" | "native";
  excludeStarter: boolean;
  includeDormant: boolean;
  format: "json" | "markdown";
};

export type ParsedDoctorArgs = {
  help: boolean;
  root: string;
  receiptPath?: string;
  json: boolean;
};

export type ParsedAgentsSyncArgs = {
  help: boolean;
  root: string;
  check: boolean;
  json: boolean;
};

export function readOptionValue(args: readonly string[], index: number, flag: string): { value: string; nextIndex: number } {
  const arg = args[index]!;
  if (arg.startsWith(`${flag}=`)) {
    const value = arg.slice(flag.length + 1);
    if (!value) throw new Error(`${flag} requires a value`);
    return { value, nextIndex: index };
  }
  const value = args[index + 1];
  if (value === undefined || value.length === 0 || value.startsWith("--") || value === "-h") {
    throw new Error(`${flag} requires a value`);
  }
  return { value, nextIndex: index + 1 };
}

export function parseSearchArgs(args: readonly string[], defaultRoot: string): ParsedSearchArgs {
  let root = defaultRoot;
  let json = false;
  let code = false;
  let packageCode = false;
  let limit: number | undefined;
  let endOfOptions = false;
  const taskParts: string[] = [];

  for (let index = 1; index < args.length; index++) {
    const arg = args[index]!;
    if (endOfOptions) {
      taskParts.push(arg);
      continue;
    }
    if (arg === "--") {
      endOfOptions = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      return { help: true, root, task: "", json, code, packageCode, ...(limit !== undefined ? { limit } : {}) };
    }
    if (arg === "--json") { json = true; continue; }
    if (arg === "--code") { code = true; continue; }
    if (arg === "--package-code") { packageCode = true; continue; }
    if (arg === "--root" || arg.startsWith("--root=")) {
      const read = readOptionValue(args, index, "--root");
      root = read.value;
      index = read.nextIndex;
      continue;
    }
    if (arg === "--limit" || arg.startsWith("--limit=")) {
      let read: { value: string; nextIndex: number };
      try {
        read = readOptionValue(args, index, "--limit");
      } catch {
        throw new Error(`--limit requires a value; Limit must be an integer between 1 and ${MAX_HIT_LIMIT}`);
      }
      if (!/^\d+$/u.test(read.value)) {
        throw new Error(`Limit must be an integer between 1 and ${MAX_HIT_LIMIT}`);
      }
      limit = resolveHitLimit(Number(read.value));
      index = read.nextIndex;
      continue;
    }
    if (arg.startsWith("--")) {
      throw new Error(`Unknown option for search: ${arg}`);
    }
    taskParts.push(arg);
  }

  return {
    help: false,
    root,
    task: taskParts.join(" ").trim(),
    json,
    code,
    packageCode,
    ...(limit !== undefined ? { limit } : {}),
  };
}

export function parseImpactArgs(args: readonly string[], defaultRoot: string): ParsedImpactArgs {
  let root = defaultRoot;
  let from: string | undefined;
  let to: string | undefined;
  let manifestPath: string | undefined;
  let rail: "managed" | "native" | undefined;
  let excludeStarter = false;
  let includeDormant = false;
  let format: "json" | "markdown" = "markdown";

  for (let index = 1; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--help" || arg === "-h") {
      return { help: true, root, from: "", excludeStarter, includeDormant, format };
    }
    if (arg === "--json") { format = "json"; continue; }
    if (arg === "--exclude-starter") { excludeStarter = true; continue; }
    if (arg === "--include-dormant") { includeDormant = true; continue; }
    if (arg === "--from" || arg.startsWith("--from=")) {
      const read = readOptionValue(args, index, "--from");
      from = read.value; index = read.nextIndex; continue;
    }
    if (arg === "--to" || arg.startsWith("--to=")) {
      const read = readOptionValue(args, index, "--to");
      to = read.value; index = read.nextIndex; continue;
    }
    if (arg === "--manifest" || arg.startsWith("--manifest=")) {
      const read = readOptionValue(args, index, "--manifest");
      manifestPath = read.value; index = read.nextIndex; continue;
    }
    if (arg === "--root" || arg.startsWith("--root=")) {
      const read = readOptionValue(args, index, "--root");
      root = read.value; index = read.nextIndex; continue;
    }
    if (arg === "--rail" || arg.startsWith("--rail=")) {
      const read = readOptionValue(args, index, "--rail");
      if (read.value !== "managed" && read.value !== "native") {
        throw new Error("--rail must be managed or native");
      }
      rail = read.value; index = read.nextIndex; continue;
    }
    if (arg === "--format" || arg.startsWith("--format=")) {
      const read = readOptionValue(args, index, "--format");
      if (read.value !== "json" && read.value !== "markdown") {
        throw new Error("--format must be json or markdown");
      }
      format = read.value; index = read.nextIndex; continue;
    }
    throw new Error(`Unknown option for impact: ${arg}`);
  }
  if (!from) throw new Error("impact requires --from <version>");
  return {
    help: false,
    root,
    from,
    ...(to ? { to } : {}),
    ...(manifestPath ? { manifestPath } : {}),
    ...(rail ? { rail } : {}),
    excludeStarter,
    includeDormant,
    format,
  };
}

export function parseDoctorArgs(args: readonly string[], defaultRoot: string): ParsedDoctorArgs {
  let root = defaultRoot;
  let receiptPath: string | undefined;
  let json = false;

  for (let index = 1; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--help" || arg === "-h") {
      return { help: true, root, json };
    }
    if (arg === "--json") { json = true; continue; }
    if (arg === "--root" || arg.startsWith("--root=")) {
      const read = readOptionValue(args, index, "--root");
      root = read.value; index = read.nextIndex; continue;
    }
    if (arg === "--receipt" || arg.startsWith("--receipt=")) {
      const read = readOptionValue(args, index, "--receipt");
      receiptPath = read.value; index = read.nextIndex; continue;
    }
    throw new Error(`Unknown option for doctor: ${arg}`);
  }
  return { help: false, root, ...(receiptPath ? { receiptPath } : {}), json };
}

export function parseAgentsSyncArgs(args: readonly string[], defaultRoot: string): ParsedAgentsSyncArgs {
  let root = defaultRoot;
  let check = false;
  let json = false;

  for (let index = 1; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--help" || arg === "-h") {
      return { help: true, root, check, json };
    }
    if (arg === "--check") { check = true; continue; }
    if (arg === "--json") { json = true; continue; }
    if (arg === "--root" || arg.startsWith("--root=")) {
      const read = readOptionValue(args, index, "--root");
      root = read.value; index = read.nextIndex; continue;
    }
    throw new Error(`Unknown option for agents-sync: ${arg}`);
  }
  return { help: false, root, check, json };
}
