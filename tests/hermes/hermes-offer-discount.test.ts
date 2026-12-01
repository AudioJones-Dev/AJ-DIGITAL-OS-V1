import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { startHermesApi, stopHermesApi } from "../../src/hermes/hermes-status-api.js";
import { inspectOfferApproval } from "../../src/apps/offer-engine/index.js";
import type { OfferEngineResult } from "../../src/apps/offer-engine/index.js";
import { hashOfferTerms } from "../../src/apps/offer-engine/offer-approval.js";
import { resolveRuntimePath } from "../../src/core/runtime-paths.js";
import { listEntities, NORMALIZATION_PATHS } from "../../src/normalization/normalization-store.js";
import { ApprovalService } from "../../src/security/approvals/approval-service.js";

// Exercise the real auth/body/route callback with no bound socket or live service.
const http = vi.hoisted(() => ({
  listener: undefined as ((req: IncomingMessage, res: ServerResponse) => void) | undefined,
  server: { listen: vi.fn(), close: vi.fn() },
}));
vi.mock("node:http", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:http")>(),
  createServer: vi.fn((listener: (req: IncomingMessage, res: ServerResponse) => void) => {
    http.listener = listener;
    return http.server;
  }),
}));

const KEY = "synthetic-offer-api-key";
const terms = { title: "API Discount Audit", type: "audit", price: 1500, currency: "USD",
  deliverables: ["assessment"], timeline: "4 weeks", createdBy: "synthetic-operator", tenantId: "api-test-tenant" };

beforeEach(() => {
  vi.stubEnv("HERMES_STATUS_API_KEY", KEY);
  vi.stubEnv("AJ_APPROVALS_STORE_PATH", resolveRuntimePath("hermes-offer-test", "approvals.json"));
  rmSync(process.env.AJ_APPROVALS_STORE_PATH!, { force: true });
  rmSync(NORMALIZATION_PATHS.entityFile("offer"), { force: true });
  startHermesApi(0);
});

afterEach(() => {
  stopHermesApi();
  vi.unstubAllEnvs();
});

function request(raw: string, authorized = true): Promise<{ status: number; body: Partial<OfferEngineResult> }> {
  return new Promise((resolve, reject) => {
    let status = 0;
    const req = Object.assign(new EventEmitter(), {
      method: "POST", url: "/apps/offer-engine/create",
      headers: authorized ? { authorization: `Bearer ${KEY}` } : {},
    }) as IncomingMessage;
    const res = {
      setHeader: vi.fn(),
      writeHead(code: number) { status = code; return this; },
      end(body: string) {
        try { resolve({ status, body: JSON.parse(body) as Partial<OfferEngineResult> }); }
        catch (error) { reject(error); }
      },
    } as unknown as ServerResponse;
    http.listener!(req, res);
    const split = Math.floor(raw.length / 2);
    req.emit("data", Buffer.from(raw.slice(0, split)));
    req.emit("data", Buffer.from(raw.slice(split)));
    req.emit("end");
  });
}

async function expectNoWrites() {
  expect(listEntities("offer")).toEqual([]);
  expect(await new ApprovalService().listPendingApprovals()).toEqual([]);
}

describe("Hermes offer discount request path", () => {
  it("persists a supplied discount and creates a bound pending approval", async () => {
    const { status, body } = await request(JSON.stringify({ ...terms, discountPercent: 20 }));
    expect(status).toBe(200);
    expect(body).toMatchObject({ ok: true, offer: { price: 1500, discountPercent: 20, approvalRequired: true } });
    expect(body.approvalId).toBeTruthy();
    const stored = listEntities("offer")[0]!;
    const approval = await new ApprovalService().getApprovalById(body.approvalId!);
    expect(approval).toMatchObject({ approvalType: "offer_approval", status: "pending", target: stored.entityId,
      targetHash: hashOfferTerms(stored), clientId: terms.tenantId, environment: "local" });
    expect(await inspectOfferApproval({ offerId: stored.entityId, tenantId: terms.tenantId }))
      .toMatchObject({ ok: true, canProceed: false, offer: { approval: { status: "pending" } } });
  });

  it("blocks an over-policy discount before persisting an offer or approval", async () => {
    const { status, body } = await request(JSON.stringify({ ...terms, discountPercent: 50 }));
    expect(status).toBe(400);
    expect(body).toMatchObject({ ok: false, governanceStatus: "block" });
    expect(body.blockedReasons?.some((reason) => reason.includes("discountPercent"))).toBe(true);
    await expectNoWrites();
  });

  it.each([undefined, 0, 15])("retains no-discount/auto-tier compatibility: %s", async (discountPercent) => {
    const { status, body } = await request(JSON.stringify({ ...terms, discountPercent }));
    expect(status).toBe(200);
    expect(body.offer).toMatchObject({ price: 1500, discountPercent: discountPercent ?? 0, approvalRequired: false });
    expect(body.approvalId).toBeUndefined();
    expect(await new ApprovalService().listPendingApprovals()).toEqual([]);
  });

  it.each(["20", "", null, true, false, [], [20], {}, { value: 20 }])("rejects a non-numeric discount without writes: %j", async (discountPercent) => {
    const { status, body } = await request(JSON.stringify({ ...terms, discountPercent }));
    expect(status).toBe(400);
    expect(body.ok).toBe(false);
    expect(body.error).toContain("discountPercent");
    await expectNoWrites();
  });

  it.each([-1, 101])("rejects an out-of-range numeric discount without writes: %s", async (discountPercent) => {
    const { status, body } = await request(JSON.stringify({ ...terms, discountPercent }));
    expect(status).toBe(400);
    expect(body.ok).toBe(false);
    expect(body.error).toContain("discountPercent");
    await expectNoWrites();
  });

  it.each(["1e400", "-1e400"])("rejects a JSON numeric overflow without writes: %s", async (literal) => {
    const raw = JSON.stringify({ ...terms, discountPercent: 20 }).replace('"discountPercent":20', `"discountPercent":${literal}`);
    const { status, body } = await request(raw);
    expect(status).toBe(400);
    expect(body.error).toContain("discountPercent");
    await expectNoWrites();
  });

  it("keeps the auth gate in front of the offer request", async () => {
    expect((await request(JSON.stringify({ ...terms, discountPercent: 20 }), false)).status).toBe(401);
    await expectNoWrites();
  });

  it("rejects malformed JSON without writes", async () => {
    expect((await request('{"discountPercent":')).status).toBe(400);
    await expectNoWrites();
  });
});
