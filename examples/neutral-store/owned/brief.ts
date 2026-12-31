import type { StoreBrief } from '@openlup/platform/lifecycle/contracts';

/** `./lifecycle up --brief <file>` writes this file. Change the brief and run that command again. */
export const hasBrief: boolean = false;
export const brief: StoreBrief | null = null;
/** The digest of the fields that the database keeps. It is part of the database marker. */
export const briefKey: string = '';
