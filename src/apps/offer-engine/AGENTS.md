# Offer engine instructions

This module owns offer creation and local operator approval workflows. Parent source and root safety rules apply.

- `discountPercent` is a finite percentage from 0 through 100. It feeds the existing governance tiers; it does not calculate another price reduction. Store the supplied price and discount terms without contacting a billing provider.
- Persist the offer before requesting approval. An approval-required offer remains pending if request creation or linking fails. Report an error rather than treating that offer as approved.
- The approval store is authoritative. The offer's approval link is a durable projection, reconciled by `offer-inspect` and `offer-approval`. Generic approval decisions become visible on the next reconciliation, including after process restart. Do not authorize work from the projection alone.
- Bind approvals to type, offer ID, tenant, environment and a hash of the normalized offer terms. Missing, mismatched, expired, denied, cancelled or unreadable approvals never satisfy the gate. Legacy untyped approvals do not authorize an offer.
- Generic offer normalization rejects lifecycle-field input and refuses to overwrite existing Offer Engine records, including when the caller omits those fields. A rejected round trip must leave the original offer unchanged. Use the Offer Engine workflow for governed records; never import approval projections as trusted authority.
- Auto-approval requires an explicit persisted `approvalRequired: false` and current governance agreement. Missing lifecycle metadata (including legacy or previously stripped records) fails closed until reconciled through an explicit approval request.
- `offer-approval --decision request|approve|deny|cancel` is an operator-only local CLI surface, using the existing approval service. It adds no HTTP authorization or remote identity claim. All mutations require an actor ID. Non-local offers must retain their explicit tenant/environment scope on inspection and decisions.
- Denied, expired and cancelled requests remain retained evidence. A fresh request requires the explicit `request` operation. Repeating `request` for unchanged valid pending/approved terms returns the same approval.
- Cancellation may revoke a granted approval as well as cancel a pending request. Approve/deny operations accept pending requests only.
- `canProceed` means offer-governance/approval satisfaction, not permission to publish, bill or execute a workflow. Other application enforcement remains required.
- File stores retain their existing single-operator concurrency limitation. Do not claim multi-process transaction safety or production readiness from synthetic tests.
- Tests use `AJ_RUNTIME_DIR` and per-test approval paths; never delete real runtime state. Verify discount parsing, persistence across fresh service instances, decisions, exact-deadline expiry, scope/hash mismatch, and storage failures.

Validation: focused offer/CLI tests, root typecheck, full synthetic suite, build and compiled CLI smoke. No service, database or inference calls are needed. Preserve manifests and lockfiles.
