# tests Agent Instructions

## Purpose

This folder owns AJ Digital OS automated tests, fixtures, and validation coverage for runtime, policy, security, connectors, dashboards, and workflows.

## Ownership

- Tests should document expected behavior, policy enforcement, and regression coverage.
- Fixtures must avoid real secrets, client data, or production credentials.

## Local Contracts

- Root safety and approval gates apply to tests.
- Do not weaken or delete tests to make validation pass unless the user explicitly approves the behavioral change.
- Do not add brittle tests that depend on local machine state unless the test is clearly marked and scoped.

## Work Guidance

- Add focused tests near the changed behavior.
- Prefer deterministic fixtures and explicit assertions.
- Keep test names descriptive enough for handoff.
- If a test exposes an existing bug, report the bug rather than hiding the failure.
- Tests that touch file-backed runtime or log stores should use the exported
  source path helpers and the shared `AJ_RUNTIME_DIR` isolation from
  `tests/setup/test-env.ts`; do not hard-code `<cwd>/runtime` or `<cwd>/logs`
  cleanup paths.

- Claims-gate tests must cover real publisher and materialized/run-backed lifecycle paths before any writes/moves, warning propagation and accurate claims-only attribution. Exercise unavailable policy, incomplete scans, directory contents, byte/file/depth limits, invalid text and path/symlink rejection using synthetic state. Passing claims checks must not bypass existing action enforcement or imply comms approval.

- Verify claims run/deliverable/tenant correlation, success-with-warning after post-publication registry failure, and recorder-to-assistant CLI/shell/web warning delivery. No duplicate publication or stale refreshed metadata is allowed.

## Verification

- Run targeted tests when available.
- For broad source changes, run `npm test` plus any required typecheck/build commands from `.codex/validation.json`.

## Child DOX Index

- `intelligence-layer/founder-opportunity-engine/` - compliance, scoring, website-analysis, and store-boundary tests for Founder Opportunity Engine.
- `crm/` - tests for CRM tenant context resolution and cross-tenant isolation.

Other test domains are not yet subdivided by child `AGENTS.md` files.
