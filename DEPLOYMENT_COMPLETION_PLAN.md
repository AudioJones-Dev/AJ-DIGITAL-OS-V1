# AJ Digital OS deployment completion plan

Owner directive: PR69 Recovery Authorization and Scope Control, December 1, 2026. This is the fixed recovery sequence, not blanket execution or release authorization. Canonical proposed domain: https://os.ajdigital.app — proposed, not commissioned or registered by this work.

## Completion rules

Use NEXT for one bounded authorized package at a time. Preserve historical branches, PRs, worktrees and evidence; recover scoped changes independently from verified main rather than merging historical stacks. Record exact source identity and distinguish implementation, local validation, hosted qualification, integration and production acceptance.

Current immediate package is Phase3 replacement draft publication and hosted qualification only. Owner authorization is required before merge; original #69 can be closed only after recovered scope is verified on main and the owner approves closure. Deploy and production commissioning are separate gates.

## Ordered phases

| Phase | Outcome and acceptance gates | State |
| --- | --- | --- |
| 0 | Historical repository reconciliation, including #68/#69/#71/#72/#73/#90 and isolation boundaries | Completed |
| 1 | Baseline qualification with synthetic state and explicit exclusions | Completed |
| 2 | Offer approval lifecycle recovery through #156; normalization/API bypass fixes, scoped dependency and timestamp compatibility remediation, integrated-main qualification | Completed at eb59b4ad46eda91c8b3a8db228dd8e29c08a8398 |
| 3 | Claims-only replacement PR; hosted Node20/typecheck/build/full synthetic tests/configured coverage/dashboard/security qualification; owner merge authorization; exact-main verification | In progress; publication/qualification package only |
| 4 | Recover #72 independently: retrieval-path coverage, freshness, conflict detection/visibility, provenance, downstream assistant behavior and safe fallback | Not started in this package |
| 5 | Recover #68 independently: runtime isolation, evaluation idempotence, execution evidence, verdict attribution, coverage and honest success/quality classification | Not started |
| 6 | Extract #71 provider telemetry: actual usage attribution, run/tenant correlation, missing usage, estimated versus invoiced cost, unscoped behavior and ledger durability | Not started |
| 7 | Separate cost enforcement: authoritative records, ceilings, missing-data/ledger-failure behavior, next-call eligibility, approval and exception boundaries | Blocked on qualified telemetry; estimated costs alone cannot establish accurate financial enforcement |
| 8 | Reconcile #90 existing implementation: separate domain contracts, runtime configuration, CLI, migrations, disposable tests and production commissioning | Not started; no production DB changes authorized |
| 9 | Separate communications specification: classification, disclaimers, content-bound durable approvals, expiry/revocation, publish-time revalidation, tenant/destination restrictions | Not included in claims-only recovery |
| 10 | Coordinate with ONTOS: consume approved semantic contracts/physical topology, evaluate the existing AJ DIGITAL OS Neon database, preserve authoritative migration ownership | No replacement database or migration authorized |
| 11 | Qualify actual CLI, assistant, Hermes and dashboards; classify implemented, fixture-backed, disconnected, live and unsupported capabilities | Not started |
| 12 | Qualify dependencies, permissions, tenant isolation, secrets, audit integrity, failure/recovery/rollback and independent ELENCHOS assurance | Not started as application-wide qualification |
| 13 | Register proposed domain with ONTOS, inventory existing deployment resources, align authentication with approved internal identity architecture | Gated; do not create extra Clerk applications/database projects without demonstrated need |
| 14 | Demonstrate actual business workflows, approvals, memory, evaluation, financial controls and authorized access; independent review and operator acceptance | Required before stable release |

## Dependency sequencing

- Functional plane: finish and verify Phase3 before advancing the fixed Phase4→Phase5→Phase6→Phase7 recovery sequence. #69's historical branch base does not make merging #68 a prerequisite for this independently recovered claims patch. Phase6 telemetry and Phase7 enforcement are separate deliverables.
- Data/identity plane: Phases8–10 must consume existing contracts and resource ownership. ONTOS alignment constrains CRM commissioning and Phase13 deployment; do not invent a second schema owner, identity registry or orchestration engine to bypass a dependency.
- Assurance/authority plane: local or hosted green checks do not authorize merge, deployment or stable release. Phase11 capability proof and Phase12 security evidence gate Phase13/14 acceptance. Resource isolation and owner approvals remain independent checks.

3D CHESS was requested for sequencing. No installed matching skill was found in the available Codex/agents/AgentOps/repository skill locations; no 3D CHESS review is claimed. The explicit dependency planes above record the sequencing rationale pending an approved canonical workflow, without installing or simulating one.

## Phase3 controls

Replacement draft: [#162](https://github.com/AudioJones-Dev/AJ-DIGITAL-OS-V1/pull/162). Hosted results are authoritative only for its exact current head.

Exact reviewed implementation is commit 4fef132d8102dcea423c69e43935b1c63be0ff3e: ten files, 674 insertions/nine deletions against eb59b4a. The roadmap/status files are a separate documentation commit; they do not change the reviewed implementation. Local source checks passed 65 focused and 717 full-suite tests with 12 DB skips; independent Standards and Spec reviewers found no remaining blockers.

Standard hosted Release Readiness starts crm-rls-isolation. The owner separately authorized that existing job with disposable PostgreSQL16 exclusively on GitHub-hosted runners: runner-local test credentials, synthetic fixtures, no production secrets or Neon/Supabase/provider connection, non-owner/non-superuser/non-BYPASSRLS application roles, cross-tenant denial and resource teardown. No other DB work is authorized.

Report replacement PR URL/head, hosted results, independent findings, advisories/skips and merge recommendation; stop for owner merge authorization. After any separately approved merge, verify exact-main hosted CI. Preserve PHŌNĒ INCIDENT-001 scope and all existing AgentOps claims.
