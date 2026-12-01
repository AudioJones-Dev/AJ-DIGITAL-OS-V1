import { z } from "zod";

export const ContextBundleSchema = z.object({
  runId: z.string().min(1),
  taskType: z.string().min(1),
  objective: z.string().min(1),
  clientId: z.string().min(1),
  brandDNA: z.record(z.string(), z.unknown()).default({}),
  sourceMaterials: z.array(z.record(z.string(), z.unknown())).default([]),
  constraints: z.record(z.string(), z.unknown()).default({}),
  metadata: z.record(z.string(), z.unknown()).default({}),
});

export type ContextBundle = z.infer<typeof ContextBundleSchema>;
