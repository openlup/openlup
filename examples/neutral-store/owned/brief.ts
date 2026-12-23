import type { StoreBrief } from '@openlup/platform/lifecycle';

/** `./lifecycle up --brief <file>` writes this file. Change the brief and run that command again. */
export const hasBrief: boolean = false;
export const brief: StoreBrief | null = null;
