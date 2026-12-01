import { z } from "zod";
import { compatibleDateTime } from "./compatible-datetime.schema.js";

export const SemanticMemoryEmbeddingSchema = z.object({
  chunkId: z.string().min(1),
  model: z.literal("local-hash-v1"),
  dimensions: z.number().int().positive(),
  values: z.array(z.number()),
  norm: z.number().nonnegative(),
  createdAt: compatibleDateTime(),
});

export type SemanticMemoryEmbeddingRecord = z.infer<typeof SemanticMemoryEmbeddingSchema>;
