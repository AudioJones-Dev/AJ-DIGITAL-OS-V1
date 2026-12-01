import { createHash } from "node:crypto";
import { z } from "zod";
import { compatibleDateTime } from "../schemas/compatible-datetime.schema.js";
import consumerManifestJson from "./ontos.consumer.json" with { type: "json" };
import releaseMetadataJson from "./ontos-release.json" with { type: "json" };

const uuidString = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

const semverString = z.string().regex(/^[0-9]+\.[0-9]+\.[0-9]+$/);
const conceptIdString = z.string().regex(/^ontos:[a-z][a-z0-9_]*$/);
const kebabIdString = z.string().regex(/^[a-z][a-z0-9-]*$/);
const isoDateTimeString = compatibleDateTime({ offset: true });

export const OntosClassificationSchema = z.enum([
  "public",
  "internal",
  "confidential",
  "restricted",
]);
export type OntosClassification = z.infer<typeof OntosClassificationSchema>;

export const OntosConsumerManifestSchema = z
  .object({
    ontos: z
      .object({
        application_id: kebabIdString,
        version: z.string().regex(/^(\^|~)?[0-9]+\.[0-9]+\.[0-9]+$/),
        domains: z
          .array(
            z.enum([
              "identity",
              "business",
              "work",
              "agents",
              "governance",
              "assurance",
              "knowledge",
              "integration",
              "infrastructure",
            ]),
          )
          .min(1)
          .refine((items) => new Set(items).size === items.length, "domains must be unique"),
        owned_entities: z
          .array(conceptIdString)
          .refine((items) => new Set(items).size === items.length, "owned_entities must be unique"),
        consumed_entities: z
          .array(conceptIdString)
          .refine(
            (items) => new Set(items).size === items.length,
            "consumed_entities must be unique",
          ),
        compatibility_policy: z.enum(["pinned", "minor_compatible"]),
      })
      .strict(),
  })
  .strict();
export type OntosConsumerManifest = z.infer<typeof OntosConsumerManifestSchema>;

export const OntosOrganizationSchema = z
  .object({
    schema_version: semverString,
    id: uuidString,
    concept_id: z.literal("ontos:organization"),
    display_name: z.string().min(1).max(200),
    legal_name: z.string().min(1).max(250).nullable().optional(),
    status: z.enum(["prospect", "active", "inactive", "archived"]),
    classification: OntosClassificationSchema,
    owner_system: kebabIdString,
    created_at: isoDateTimeString,
    updated_at: isoDateTimeString,
    provenance: z
      .object({
        source_system: z.string().min(1),
        actor_id: uuidString,
        recorded_at: isoDateTimeString,
        evidence_ref: z.string().min(1).nullable().optional(),
      })
      .strict(),
  })
  .strict();
export type OntosOrganization = z.infer<typeof OntosOrganizationSchema>;

export const OntosEventEnvelopeSchema = z
  .object({
    specversion: z.literal("1.0"),
    id: uuidString,
    source: z.string().regex(/^urn:aj:[a-z0-9][a-z0-9._:-]*$/),
    type: z.string().regex(/^com\.aj\.[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+\.v[1-9][0-9]*$/),
    subject: z.string().min(1).max(256),
    time: isoDateTimeString,
    datacontenttype: z.literal("application/json"),
    tenantid: uuidString,
    actorid: uuidString,
    correlationid: uuidString,
    causationid: uuidString.nullable().optional(),
    classification: OntosClassificationSchema,
    data: z
      .record(z.string(), z.unknown())
      .refine((obj) => Object.keys(obj).length >= 1, "Event data must have at least one property"),
  })
  .strict();
export type OntosEventEnvelope = z.infer<typeof OntosEventEnvelopeSchema>;

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function deterministicUuidV5(namespace: string, value: string): string {
  const digest = createHash("sha256").update(`${namespace}:${value}`, "utf8").digest();
  const bytes = Uint8Array.from(digest.subarray(0, 16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Buffer.from(bytes).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function getOntosReleasePin(): typeof releaseMetadataJson {
  return releaseMetadataJson;
}

export function validateOntosConsumerManifest(
  manifest: unknown = consumerManifestJson,
): OntosConsumerManifest {
  return OntosConsumerManifestSchema.parse(manifest);
}

export function adaptOrganizationToOntosEvent(params: {
  organization: OntosOrganization;
  tenantId: string;
  actorId: string;
  correlationId: string;
  occurredAt?: string;
}): OntosEventEnvelope {
  const org = OntosOrganizationSchema.parse(params.organization);
  const fingerprint = createHash("sha256").update(canonicalJson(org), "utf8").digest("hex");
  const eventId = deterministicUuidV5(
    "urn:aj:aj-digital-os:organization",
    `${params.tenantId}:${fingerprint}`,
  );

  return OntosEventEnvelopeSchema.parse({
    specversion: "1.0",
    id: eventId,
    source: "urn:aj:aj-digital-os",
    type: "com.aj.identity.organization.registered.v1",
    subject: `organization/${org.id}`,
    time: params.occurredAt ?? org.updated_at,
    datacontenttype: "application/json",
    tenantid: params.tenantId,
    actorid: params.actorId,
    correlationid: params.correlationId,
    causationid: null,
    classification: org.classification,
    data: {
      canonical_entity_id: org.id,
      display_name: org.display_name,
      status: org.status,
      owner_system: org.owner_system,
      organization_fingerprint: fingerprint,
    },
  });
}
