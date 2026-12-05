import { z } from 'zod';

export const needsYouRowSchema = z.object({
  issue: z.number(),
  state: z.enum(['parked', 'held', 'awaiting-review']),
  reason: z.string().nullable(),
  prNumber: z.number().nullable(),
});

export type NeedsYouRow = z.infer<typeof needsYouRowSchema>;
