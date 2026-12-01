import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveRuntimePath } from "../../src/core/runtime-paths.js";
import { ApiIntegrationRegistry } from "../../src/integrations/api-integration-registry.js";
import { ConversationStore } from "../../src/conversation/conversation-store.js";
import { ProviderProfileSchema } from "../../src/schemas/provider-profile.schema.js";
import { ModelProfileSchema } from "../../src/schemas/model-profile.schema.js";
import { ApiIntegrationProfileSchema } from "../../src/schemas/api-integration-profile.schema.js";
import { IntegrationStatusRecordSchema } from "../../src/schemas/shared-integration.schema.js";
import { ConversationThreadSchema } from "../../src/schemas/conversation-thread.schema.js";
import { ConversationTurnSchema } from "../../src/schemas/conversation-turn.schema.js";
import { ContextSourceMetadataSchema, StitchedContextBundleSchema } from "../../src/schemas/conversation-context.schema.js";
import { AssistantSessionSchema } from "../../src/schemas/assistant-session.schema.js";
import { DeliverableSchema } from "../../src/schemas/deliverable.schema.js";
import { SemanticMemoryChunkSchema } from "../../src/schemas/memory-chunk.schema.js";
import { SemanticMemoryIndexEntrySchema } from "../../src/schemas/memory-index-entry.schema.js";
import { SemanticMemoryEmbeddingSchema } from "../../src/schemas/memory-embedding.schema.js";
import { OntosOrganizationSchema } from "../../src/ontos/contracts.js";

const timestamps = [
  ["minute", "2026-01-01T00:00Z"],
  ["second", "2026-01-01T00:00:12Z"],
  ["millisecond", "2026-01-01T00:00:12.123Z"],
  ["fraction", "2026-01-01T00:00:12.123456789Z"],
] as const;

const provider = (time: string) => ({
  recordType: "provider_profile", profileId: "synthetic-provider", providerKey: "synthetic", displayName: "Synthetic",
  kind: "api", enabled: true, authStrategy: "none", defaultScopes: [], supportedCapabilities: [], secretRefs: [],
  brandIds: [], metadata: {}, createdAt: time, updatedAt: time,
});
const integration = (time: string) => ({
  recordType: "api_integration_profile", profileId: "synthetic-integration", integrationKey: "synthetic", displayName: "Synthetic",
  providerProfileId: "synthetic-provider", enabled: true, brandIds: [], connectorIds: [], channelAdapterIds: [], scopes: [],
  capabilities: [], secretRefs: [], status: { state: "connected", message: "Synthetic", lastCheckedAt: time, lastConnectedAt: time },
  settings: {}, metadata: {}, createdAt: time, updatedAt: time,
});
const model = (time: string) => ({
  recordType: "model_profile", profileId: "synthetic-model", displayName: "Synthetic", provider: "synthetic", baseModel: "synthetic",
  modelReference: "synthetic", enabled: true, brandIds: [], integrationProfileIds: [], taskUsageClasses: [], brandOverrides: [],
  routingPreferences: { advisory: false, workflow: false, coder: false, chat: true, toolReasoning: false },
  taskTypePreferences: {}, metadata: {}, createdAt: time, updatedAt: time,
});
const thread = (time: string) => ({
  threadId: "synthetic-thread", title: "Synthetic", sourceCommand: "assistant", status: "active", createdAt: time,
  updatedAt: time, lastTurnAt: time, turnCount: 1, metadata: {},
});
const turn = (time: string) => ({
  turnId: "synthetic-turn", threadId: "synthetic-thread", createdAt: time, role: "user", sourceCommand: "assistant",
  mode: "synthetic", status: "recorded", content: "Synthetic", metadata: {},
});

describe("persisted timestamp compatibility", () => {
  it.each(timestamps)("retains persisted %s-precision provider, integration and model profiles", async (label, time) => {
    const profiles = resolveRuntimePath("timestamp-fixtures", label, "profiles");
    const models = resolveRuntimePath("timestamp-fixtures", label, "models");
    await mkdir(profiles, { recursive: true });
    await mkdir(models, { recursive: true });
    const records = [provider(time), integration(time), model(time)];
    const files = [join(profiles, "provider.json"), join(profiles, "integration.json"), join(models, "model.json")];
    const originals = records.map((record) => JSON.stringify(record));
    await Promise.all(files.map((file, index) => writeFile(file, originals[index], "utf8")));
    const snapshot = await new ApiIntegrationRegistry(profiles, models).snapshot();
    expect(snapshot.providerProfiles).toEqual([records[0]]);
    expect(snapshot.integrationProfiles).toEqual([records[1]]);
    expect(snapshot.modelProfiles).toEqual([records[2]]);
    expect(await Promise.all(files.map((file) => readFile(file, "utf8")))).toEqual(originals);
  });

  it.each(timestamps)("reads persisted %s-precision conversation threads and turns without rewriting them", async (label, time) => {
    const threads = resolveRuntimePath("timestamp-conversations", label, "threads");
    const turns = resolveRuntimePath("timestamp-conversations", label, "turns");
    await mkdir(threads, { recursive: true });
    await mkdir(turns, { recursive: true });
    const threadFile = join(threads, "synthetic-thread.json");
    const turnFile = join(turns, "synthetic-turn.json");
    const originalThread = JSON.stringify(thread(time));
    const originalTurn = JSON.stringify(turn(time));
    await writeFile(threadFile, originalThread, "utf8");
    await writeFile(turnFile, originalTurn, "utf8");
    const store = new ConversationStore(threads, turns, resolveRuntimePath("timestamp-context", label));
    expect(await store.getThread("synthetic-thread")).toEqual(thread(time));
    expect(await store.listThreads()).toEqual([thread(time)]);
    expect(await store.listTurns({ threadId: "synthetic-thread" })).toEqual([turn(time)]);
    expect(await readFile(threadFile, "utf8")).toBe(originalThread);
    expect(await readFile(turnFile, "utf8")).toBe(originalTurn);
  });

  it("keeps malformed persisted profiles filtered and malformed conversation threads unreadable", async () => {
    const profiles = resolveRuntimePath("timestamp-invalid", "profiles");
    const models = resolveRuntimePath("timestamp-invalid", "models");
    const threads = resolveRuntimePath("timestamp-invalid", "threads");
    await mkdir(profiles, { recursive: true });
    await mkdir(threads, { recursive: true });
    await writeFile(join(profiles, "invalid.json"), JSON.stringify(provider("2025-02-29T00:00Z")), "utf8");
    await writeFile(join(threads, "synthetic-thread.json"), JSON.stringify(thread("not-a-timestamp")), "utf8");
    expect(await new ApiIntegrationRegistry(profiles, models).listProviderProfiles()).toEqual([]);
    expect(await new ConversationStore(threads).getThread("synthetic-thread")).toBeUndefined();
  });

  it("preserves precision and UTC-only validation across every persisted datetime field", () => {
    const fields = [
      ProviderProfileSchema.shape.createdAt, ProviderProfileSchema.shape.updatedAt,
      ApiIntegrationProfileSchema.shape.createdAt, ApiIntegrationProfileSchema.shape.updatedAt,
      ModelProfileSchema.shape.createdAt, ModelProfileSchema.shape.updatedAt,
      IntegrationStatusRecordSchema.shape.lastCheckedAt, IntegrationStatusRecordSchema.shape.lastConnectedAt,
      ConversationThreadSchema.shape.createdAt, ConversationThreadSchema.shape.updatedAt, ConversationThreadSchema.shape.lastTurnAt,
      ConversationTurnSchema.shape.createdAt, ContextSourceMetadataSchema.shape.createdAt, StitchedContextBundleSchema.shape.createdAt,
      AssistantSessionSchema.shape.timestamp, DeliverableSchema.shape.createdAt, DeliverableSchema.shape.updatedAt,
      DeliverableSchema.shape.approvedAt, DeliverableSchema.shape.publishedAt,
      SemanticMemoryChunkSchema.shape.createdAt, SemanticMemoryChunkSchema.shape.updatedAt,
      SemanticMemoryIndexEntrySchema.shape.createdAt, SemanticMemoryIndexEntrySchema.shape.updatedAt, SemanticMemoryEmbeddingSchema.shape.createdAt,
    ];
    const invalid = ["", "2026-01-01", "2026-01-01T00:00", "2026-01-01T00:00+02:00", "2025-02-29T00:00Z",
      "2026-04-31T00:00Z", "2026-01-01T24:00Z", "2026-01-01T00:60Z", "2026-01-01T00:00:60Z", "2026-01-01T00:00.Z", null, 42];
    for (const field of fields) {
      for (const [, time] of timestamps) expect(field.parse(time)).toBe(time);
      expect(field.parse("2024-02-29T23:59Z")).toBe("2024-02-29T23:59Z");
      for (const value of invalid) expect(field.safeParse(value).success).toBe(false);
    }
    expect(ConversationThreadSchema.shape.lastTurnAt.parse(undefined)).toBeUndefined();
    expect(ProviderProfileSchema.shape.createdAt.safeParse(undefined).success).toBe(false);
  });

  it("preserves valid offset and compact-offset timestamps only on offset-enabled ONTOS fields", () => {
    const fields = [OntosOrganizationSchema.shape.created_at, OntosOrganizationSchema.shape.updated_at,
      OntosOrganizationSchema.shape.provenance.shape.recorded_at];
    for (const field of fields) {
      for (const time of ["2026-01-01T00:00Z", "2026-01-01T00:00+02:30", "2026-01-01T00:00-0530",
        "2026-01-01T00:00:12+0230", "2026-01-01T00:00:12.123-05:30"]) expect(field.parse(time)).toBe(time);
      for (const time of ["2026-01-01T00:00", "2026-02-30T00:00+02:30", "2026-01-01T00:00+24:00",
        "2026-01-01T00:00+02:60", "2026-01-01T00:00+02", "not-a-timestamp"]) expect(field.safeParse(time).success).toBe(false);
    }
  });
});
