import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import axios from "axios";
import { z } from "zod";
import { describe, expect, it } from "vitest";
import { ContextBundleSchema } from "../../src/schemas/context-bundle.schema.js";
import { ModelProfileSchema } from "../../src/schemas/model-profile.schema.js";
import { exportJsonSchema, registerSchema, validateSchema } from "../../src/core/schemas/schema-registry.js";

describe("patched production dependency compatibility", () => {
  it("preserves context defaults and arbitrary string-keyed metadata", () => {
    const minimal = { runId: "synthetic-run", taskType: "test", objective: "test", clientId: "synthetic" };
    expect(ContextBundleSchema.parse(minimal)).toEqual({ ...minimal, brandDNA: {}, sourceMaterials: [], constraints: {}, metadata: {} });
    const metadata = { label: "value", count: 2, nested: { enabled: true }, empty: null };
    expect(ContextBundleSchema.parse({ ...minimal, metadata, sourceMaterials: [metadata] })).toMatchObject({ metadata, sourceMaterials: [metadata] });
    expect(ContextBundleSchema.safeParse({ ...minimal, metadata: [] }).success).toBe(false);
    expect(ContextBundleSchema.safeParse({ ...minimal, sourceMaterials: [null] }).success).toBe(false);
  });

  it("keeps model task preferences string-valued", () => {
    const preferences = ModelProfileSchema.shape.taskTypePreferences;
    expect(preferences.parse({ chat: "synthetic-model" })).toEqual({ chat: "synthetic-model" });
    expect(preferences.safeParse({ chat: 42 }).success).toBe(false);
  });

  it("preserves nested JSON schema export and rejects invalid envelopes", () => {
    registerSchema("DependencyCompatibility", "1.0.0", z.object({
      name: z.string(), count: z.number(), enabled: z.boolean(), kind: z.literal("synthetic"),
      status: z.enum(["pending", "approved"]), items: z.array(z.object({ id: z.string() })),
      note: z.string().optional(), nullable: z.string().nullable(), metadata: z.record(z.string(), z.unknown()),
      choice: z.union([z.string(), z.number()]),
    }));
    expect(exportJsonSchema("DependencyCompatibility")).toEqual({
      $schema: "http://json-schema.org/draft-07/schema#", title: "DependencyCompatibility", type: "object",
      properties: {
        name: { type: "string" }, count: { type: "number" }, enabled: { type: "boolean" }, kind: { const: "synthetic" },
        status: { type: "string", enum: ["pending", "approved"] },
        items: { type: "array", items: { $schema: "http://json-schema.org/draft-07/schema#", title: "item", type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
        note: { type: "string" }, nullable: { type: "string" }, metadata: { type: "object", additionalProperties: true },
        choice: { anyOf: [{ type: "string" }, { type: "number" }] },
      }, required: ["name", "count", "enabled", "kind", "status", "items", "nullable", "metadata", "choice"],
    });
    const invalid = validateSchema("CommandEnvelope", { commandId: 12 });
    expect(invalid.valid).toBe(false);
    expect(invalid.errors?.some((error) => error.startsWith("commandId:"))).toBe(true);
    expect(validateSchema("CommandEnvelope", {
      commandId: "synthetic", idempotencyKey: "synthetic", commandType: "test", actorId: "synthetic", actorType: "user",
      environment: "local", payload: { nested: { enabled: true } }, createdAt: "2026-01-01T00:00:00Z",
    })).toEqual({ valid: true });
  });

  it("rejects oversized constrained collections before parsing their elements", () => {
    let visited = 0;
    const element = z.unknown().superRefine(() => { visited += 1; });
    for (const [schema, input] of [
      [z.array(element).max(2), [1, 2, 3]],
      [z.set(element).max(2), new Set([1, 2, 3])],
      [z.map(z.string(), element).max(2), new Map([["a", 1], ["b", 2], ["c", 3]])],
    ] as const) {
      const result = schema.safeParse(input);
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.issues).toHaveLength(1);
    }
    expect(visited).toBe(0);
  });

  it("preserves axios JSON requests, redirects, and redirect limits on a test-owned server", async () => {
    const server = createServer((request, response) => {
      if (request.url === "/redirect" || request.url === "/loop") {
        response.writeHead(302, { location: request.url === "/loop" ? "/loop" : "/json" }).end();
      } else {
        let body = "";
        request.on("data", (chunk) => { body += chunk; });
        request.on("end", () => {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ method: request.method, body: body ? JSON.parse(body) : null }));
        });
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const client = axios.create({ baseURL, proxy: false, timeout: 2000 });
    try {
      expect((await client.get("/redirect")).data).toEqual({ method: "GET", body: null });
      expect((await client.post("/json", { message: "synthetic" })).data).toEqual({ method: "POST", body: { message: "synthetic" } });
      await expect(client.get("/loop", { maxRedirects: 1 })).rejects.toMatchObject({ code: "ERR_FR_TOO_MANY_REDIRECTS" });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});
