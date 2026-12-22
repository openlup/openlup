import { z } from 'zod';

// The pristine proof runner can validate this wire without loading the store's locale or operation registry.
const id = z.string().min(1);
export const statusWire = z.object({ artifact: z.literal('local-candidate'), installation: z.literal('unknown'), risk: z.literal('off'),
  dataMode: z.enum(['preview', 'fixture', 'database']), clients: z.array(z.object({ name: id, digest: id })),
  bindings: z.array(z.object({ operation: id, declared: z.literal(true), bound: z.boolean(), checked: z.literal(false), path: id.optional() })) });
