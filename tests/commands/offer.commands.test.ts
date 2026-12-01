import { beforeEach, describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import { main } from "../../src/cli.js";
import { listEntities, NORMALIZATION_PATHS } from "../../src/normalization/normalization-store.js";
import { resolveRuntimePath } from "../../src/core/runtime-paths.js";

beforeEach(() => {
  process.env.AJ_APPROVALS_STORE_PATH = resolveRuntimePath("offer-cli-test", "approvals.json");
  rmSync(process.env.AJ_APPROVALS_STORE_PATH, { force: true });
  rmSync(NORMALIZATION_PATHS.entityFile("offer"), { force: true });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

const create = ["offer-create", "--title", "CLI Audit", "--type", "audit", "--price", "1500", "--currency", "USD",
  "--deliverables", "assessment", "--timeline", "4 weeks", "--tenantId", "cli-tenant", "--createdBy", "operator", "--json"];
const scope = ["--tenantId", "cli-tenant", "--environment", "local", "--json"];

describe("offer CLI", () => {
  it("threads the discount and exposes a durable approval in JSON", async () => {
    expect(await main([...create, "--discountPercent", "20"])).toBe(0);
    const offer = listEntities("offer")[0]!;
    expect(offer).toMatchObject({ discountPercent: 20, governanceStatus: "pending", approval: { status: "pending" } });
    expect(JSON.stringify(vi.mocked(console.log).mock.calls)).toContain(offer.approval!.approvalId!);
    expect(await main(["offer-approval", "--offerId", offer.entityId, "--decision", "approve", "--actorId", "reviewer", ...scope])).toBe(0);
    expect(await main(["offer-inspect", "--offerId", offer.entityId, ...scope])).toBe(0);
    expect(listEntities("offer")[0]?.approval?.status).toBe("approved");
  });

  it.each(["-1", "101", "NaN", "Infinity", "bad", ""])("rejects invalid CLI discounts without storing an offer: %s", async (value) => {
    expect(await main([...create, "--discountPercent", value])).toBe(1);
    expect(listEntities("offer")).toHaveLength(0);
  });

  it("rejects a missing discount value and a policy-blocked discount", async () => {
    expect(await main([...create, "--discountPercent"])).toBe(1);
    expect(await main([...create, "--discountPercent", "50"])).toBe(1);
    expect(listEntities("offer")).toHaveLength(0);
  });

  it("rejects invalid environment input instead of silently using local", async () => {
    expect(await main([...create, "--environment", "prod"])).toBe(1);
    expect(await main([...create, "--environment"])).toBe(1);
    expect(listEntities("offer")).toHaveLength(0);
  });

  it("requires decision identity and original scope", async () => {
    await main([...create, "--discountPercent", "20"]);
    const offer = listEntities("offer")[0]!;
    expect(await main(["offer-approval", "--offerId", offer.entityId, "--decision", "approve", ...scope])).toBe(1);
    expect(await main(["offer-approval", "--offerId", offer.entityId, "--decision", "approve", "--actorId", "reviewer", "--json"])).toBe(1);
    expect(await main(["offer-approval", "--offerId", offer.entityId, "--decision", "unknown", "--actorId", "reviewer", ...scope])).toBe(1);
    expect(listEntities("offer")[0]?.approval?.status).toBe("pending");
  });

  it("supports inline discounts and rejects a missing tenant value", async () => {
    expect(await main([...create, "--discountPercent=20"])).toBe(0);
    expect(listEntities("offer")[0]?.discountPercent).toBe(20);
    expect(await main([...create, "--tenantId"])).toBe(1);
  });
});
