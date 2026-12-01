import { describe, expect, it } from "vitest";
import {
  adaptOrganizationToOntosEvent,
  getOntosReleasePin,
  OntosOrganizationSchema,
  validateOntosConsumerManifest,
  type OntosOrganization,
} from "../../src/ontos/contracts.js";

function sampleOrganization(): OntosOrganization {
  return {
    schema_version: "0.2.0",
    id: "018f0000-0000-7000-8000-000000000001",
    concept_id: "ontos:organization",
    display_name: "Northstar Logistics LLC",
    legal_name: "Northstar Logistics Limited Liability Company",
    status: "active",
    classification: "internal",
    owner_system: "aj-digital-os",
    created_at: "2026-12-01T20:00:00Z",
    updated_at: "2026-12-01T20:00:00Z",
    provenance: {
      source_system: "aj-digital-os",
      actor_id: "018f0000-0000-7000-8000-000000000020",
      recorded_at: "2026-12-01T20:00:00Z",
      evidence_ref: "crm:synthetic-001",
    },
  };
}

describe("ONTOS v0.2.0 TypeScript Consumer Pilot (AJ-DIGITAL-OS-V1)", () => {
  it("validates packaged ontos.consumer.json and release pin metadata", () => {
    const manifest = validateOntosConsumerManifest();
    expect(manifest.ontos.application_id).toBe("aj-digital-os");
    expect(manifest.ontos.version).toBe("0.2.0");
    expect(manifest.ontos.compatibility_policy).toBe("pinned");

    const pin = getOntosReleasePin();
    expect(pin.repository).toBe("AudioJones-Dev/ontos");
    expect(pin.release_tag).toBe("v0.2.0");
    expect(pin.bundle_sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("adapts a canonical organization to a valid CloudEvents 1.0 envelope with tenant-scoped deterministic ID", () => {
    const baseParams = {
      organization: sampleOrganization(),
      tenantId: "018f0000-0000-7000-8000-000000000010",
      actorId: "018f0000-0000-7000-8000-000000000020",
      correlationId: "018f0000-0000-7000-8000-000000000030",
      occurredAt: "2026-12-01T20:00:00Z",
    };

    const first = adaptOrganizationToOntosEvent(baseParams);
    const retry = adaptOrganizationToOntosEvent(baseParams);
    expect(first.specversion).toBe("1.0");
    expect(first.source).toBe("urn:aj:aj-digital-os");
    expect(first.type).toBe("com.aj.identity.organization.registered.v1");
    expect(first.id).toBe(retry.id);

    const updatedOrg = { ...sampleOrganization(), status: "inactive" as const };
    const reevaluated = adaptOrganizationToOntosEvent({ ...baseParams, organization: updatedOrg });
    expect(reevaluated.id).not.toBe(first.id);

    const otherTenant = adaptOrganizationToOntosEvent({
      ...baseParams,
      tenantId: "018f0000-0000-7000-8000-000000000011",
    });
    expect(otherTenant.id).not.toBe(first.id);

    const withUndefinedOptional = {
      ...baseParams,
      organization: {
        ...sampleOrganization(),
        legal_name: undefined,
        provenance: {
          source_system: "aj-digital-os",
          actor_id: "018f0000-0000-7000-8000-000000000020",
          recorded_at: "2026-12-01T20:00:00Z",
          evidence_ref: undefined,
        },
      },
    };
    const beforeRoundtrip = adaptOrganizationToOntosEvent(withUndefinedOptional);
    const afterRoundtrip = adaptOrganizationToOntosEvent(
      JSON.parse(JSON.stringify(withUndefinedOptional)) as typeof withUndefinedOptional,
    );
    expect(beforeRoundtrip.id).toBe(afterRoundtrip.id);
    expect(beforeRoundtrip.data["organization_fingerprint"]).toBe(
      afterRoundtrip.data["organization_fingerprint"],
    );
  });

  it("rejects undocumented extra fields and invalid UUIDs", () => {
    expect(() =>
      OntosOrganizationSchema.parse({
        ...sampleOrganization(),
        undocumented_field: true,
      }),
    ).toThrow();

    expect(() =>
      adaptOrganizationToOntosEvent({
        organization: sampleOrganization(),
        tenantId: "not-a-uuid",
        actorId: "018f0000-0000-7000-8000-000000000020",
        correlationId: "018f0000-0000-7000-8000-000000000030",
      }),
    ).toThrow();
  });
});
