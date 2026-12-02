# src Agent Instructions

## Purpose

This folder owns AJ Digital OS application source code, CLI commands, runtime modules, Hermes surfaces, BEL/MCP execution layers, security, services, providers, and UI source modules.

## Ownership

- Keep implementation aligned with existing TypeScript patterns and module boundaries.
- Protected runtime/core areas include Hermes core logic, model-router logic, BEL/runtime execution logic, MCP policy, approval enforcement, attribution behavior, and existing API route behavior.
- Source changes must be backed by focused validation from `.codex/validation.json`.

## Local Contracts

- Read relevant source signatures before editing.
- Do not refactor broad modules, change protected execution behavior, or add new architecture without explicit approval.
- Preserve TypeScript strictness and existing public contracts.
- Do not introduce secret handling or credential reads without explicit approval and a secret-safe plan.

## Work Guidance

- Match local naming, exports, error handling, and test patterns.
- Keep patches small and reversible.
- Add or update tests when behavior changes.
- Persisted datetime schemas use `schemas/compatible-datetime.schema.ts` to retain minute, second and fractional precision across the Zod upgrade without rewriting values. UTC-only fields must keep rejecting offsets and local times; offset-enabled contracts may also accept valid compact offsets. Verify persisted registry and conversation reads with synthetic fixtures.
- Hermes `POST /apps/offer-engine/create` must forward an explicitly supplied finite JSON-number `discountPercent` to the Offer Engine. Reject supplied non-numeric/null/overflow values with HTTP 400; omission preserves the engine default. The engine owns range and discount-tier approval/block rules. Verify the real request callback with synthetic state without starting a live service.
- Prefer additive integration points over modifying core execution paths.
- File-backed runtime stores must resolve paths through `src/core/runtime-paths.ts`
  (`resolveRuntimePath` for `runtime/`, `resolveLogsPath` for `logs/`) instead
  of hard-coding `process.cwd()` paths, so tests and smoke runs can isolate
  state with `AJ_RUNTIME_DIR`.

- Outbound local publication uses the claims-only helper in `governance/deliverable-governance.ts`. Scan every written workflow asset (and transcript summary), and every materialized artifact before moves. Unavailable/incomplete/unsupported scans block submit/publication; preserve warning-only findings through caller results. Reuse legal-v1 patterns without full-governance brand attribution. Audit reasons/attribution contain patterns/counts, never content. This gate does not classify claim domains or grant comms approvals. Materialized scans trust the current stage output root, reject symlinks/escapes, and enforce complete UTF-8 text scanning within exported byte/file/depth limits. File-backed publication retains its single-operator assumption; concurrent external file edits are not supported.

- Claims telemetry preserves separate run and deliverable identities; linked events use the real run ID. Successful publication remains successful if only registry refresh fails: return existing warnings plus `deliverable_registry_refresh_unavailable`, omit stale deliverable metadata, and never republish. Auto-submit warnings must reach assistant/operator output, including assistant-start aggregation.

## Verification

- For source changes, use the applicable `.codex/validation.json` set.
- Default app validation is `npm run typecheck`, `npm test`, and `npm run build` unless scope supports a smaller targeted check.
- Report any skipped validation and why.

## Child DOX Index

- `apps/offer-engine/` - offer creation, discount validation, and durable approval links and reconciliation.
- `intelligence/founder-opportunity-engine/` - Founder Opportunity Engine website analysis, runtime-only Places-derived signals, scoring, compliance, and CRM-ready opportunity output.
- `crm/` - tenant-native CRM foundation types, tenant context guards, and tenant-scoped stores.

Other source domains are not yet subdivided by child `AGENTS.md` files. Before editing, inspect the nearest module files and tests for local conventions.
