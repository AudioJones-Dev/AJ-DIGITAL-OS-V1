import { z } from "zod";

/** Keep persisted ISO timestamps readable after the Zod 3 -> 4 upgrade. */
export function compatibleDateTime(options: { offset?: boolean } = {}) {
  const formats = z.union([
    z.iso.datetime(options),
    z.iso.datetime({ ...options, precision: -1 }),
  ]);
  return z.string().refine((value) => {
    // Zod 3 also accepted compact offsets. Normalize only for validation;
    // the parsed value must retain the original stored representation.
    const candidate = options.offset
      ? value.replace(/([+-]\d{2})(\d{2})$/, "$1:$2")
      : value;
    return formats.safeParse(candidate).success;
  }, { error: "Invalid ISO datetime" });
}
