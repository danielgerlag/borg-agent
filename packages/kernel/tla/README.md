# Kernel TLA+ Specifications

Formal TLA+ models for the concurrency-, crash-recovery-, and information-flow-critical protocols in `@borg-agent/kernel`.

## Running the model checker

```sh
corepack pnpm verify:tla
```

`scripts/verify-tla.mjs` verifies all `*.tla` / `*.cfg` pairs in this directory with TLC (`tla2tools.jar` `v1.8.0`, SHA-256 verified and cached under `.cache/tla/`). It runs via local `java` when available on `PATH`, or falls back to `docker`/`podman` with `eclipse-temurin:21-jre-alpine` (`TLA_JAVA_IMAGE` overrides the image; `TLA2TOOLS_JAR` overrides the jar path).

## Specifications

### `ModelGatewayProtocol.tla`

Models `packages/kernel/src/model-gateway.ts`, `packages/kernel/src/execution-security.ts` (`commitIfCurrent`), and `packages/kernel/src/trust-authorizer.ts` across concurrent callers, classification raises, provider revocation, caller aborts, and crash/restart recovery.

**Checked invariants and properties:**

- `TypeOK` — all durable, volatile, and ghost state variables stay within their domains.
- `SingleProviderExecution` — at most one provider generation executes per `(executionId, operationKey)`.
- `UsageRecordedAtMostOnce` — `CostLedger.record` runs at most once per operation.
- `DigestPreserved` — once the durable journal records a `requestDigest`, concurrent callers cannot overwrite it with a conflicting request.
- `NoUnauthorizedEgress` — every committed dispatch (`dispatched`, `output-pending`, `released`) was authorized at the exact committed `classificationRevision`.
- `NoRawOutputLeak` — raw model output never leaks before durable `released`, and never persists or delivers on `denied`.
- `AtMostOnePromptPerStage` — each caller triggers at most one interactive prompt per stage (`model_input`, `model_output`), including across revision-mismatch retries.
- `ReleasedIsTerminal` — once the durable journal commits `"released"`, it never rolls back to `"failed"` or `"denied"`.
- `MonotonicSecurity` — execution classification and revision never decrease.

### `ExecutionSecurityTree.tla`

Models `packages/kernel/src/execution-security.ts` across root/child bindings (`merge_to_parent` and `detached`), single-use `ParentExecutionGrant`s, monotonic `observe()`, `close()`, and `importDetachedResult()`.

**Checked invariants and properties:**

- `TypeOK` — all execution tree and grant states stay within their domains.
- `SingleUseGrants` — every `ParentExecutionGrant` is consumed at most once and only by its grantee.
- `ChildAtLeastForkClassification` — every child's classification is always at least its parent's classification at fork time.
- `MergedChildRaisesOpenParent` — every closed `merge_to_parent` child whose parent is still open has raised its parent's classification accordingly.
- `ImportedDetachedRaisesParent` — every imported detached child is closed and has raised its parent's classification.
- `OpenExecCanAlwaysClose` — no open execution (including a `merge_to_parent` child whose parent already closed) is ever permanently stranded from closing.
- `ClosedParentFork` — only same-owner detached continuations can inherit a closed execution.
- `MonotonicAndImmutable` — classifications and revisions are monotonic, and closed executions are immutable.
