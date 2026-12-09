------------------------ MODULE ModelGatewayProtocol ------------------------
(***************************************************************************)
(* Formal TLA+ model of Borg Agent's ModelGateway + DurableModelCallJournal*)
(* + ExecutionSecurityService (commitIfCurrent) + TrustAuthorizer protocol.*)
(*                                                                         *)
(* Source correspondence:                                                  *)
(*   - packages/kernel/src/model-gateway.ts                                *)
(*   - packages/kernel/src/execution-security.ts                           *)
(*   - packages/kernel/src/trust-authorizer.ts                             *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
    Callers,          \* Set of caller slots (e.g. {"c1", "c2"})
    Digests,          \* Set of request digests (e.g. {"d1", "d2"})
    MaxClass,         \* Highest classification level (1..MaxClass)
    MaxReg,           \* Maximum provider registration generations
    MaxCrashes        \* Maximum host crash/restart cycles to explore

ASSUME
    /\ MaxClass \in Nat /\ MaxClass >= 2
    /\ MaxReg \in Nat /\ MaxReg >= 1
    /\ MaxCrashes \in Nat

Phases == {"none", "prepared", "dispatched", "output-pending", "released", "denied", "failed"}
Stages == {"none", "model_input", "model_output"}
PermitStates == {"none", "ready", "committing", "dispatched"}
CallerPCs == {
    "idle",
    "rebind_pending",
    "prepare_pending",
    "prepared",
    "committing",
    "dispatched",
    "output_auth",
    "output_committing",
    "release_saved",
    "delivered",
    "replayed",
    "rejected"
}

VARIABLES
    \* --- Durable state (survives CrashAndRestart) ---
    execState,        \* "open" | "closed"
    execClass,        \* 1..MaxClass (monotonic)
    execRev,          \* 1..MaxClass (strictly increases when execClass increases)
    journal,          \* DurableModelCallJournal record for one (executionId, operationKey)
    usageCount,       \* Number of CostLedger.record calls for this operation

    \* --- Volatile host state (reset on CrashAndRestart) ---
    activeReg,        \* 0 (none) or 1..MaxReg
    nextReg,          \* Next registration id to allocate
    revokedRegs,      \* Set of revoked registration ids in current process
    pc,               \* [Callers -> CallerPCs]
    aborted,          \* [Callers -> BOOLEAN]
    callDigest,       \* [Callers -> Digests \cup {"none"}]
    callReg,          \* [Callers -> 0..MaxReg]
    loadedReg,        \* [Callers -> 0..MaxReg] regId observed at journal.load()
    snapClass,        \* [Callers -> 1..MaxClass]
    snapRev,          \* [Callers -> 1..MaxClass]
    inputScanReview,  \* [Callers -> BOOLEAN] scanner flagged model_input for review
    inputAuthRev,     \* [Callers -> 0..MaxClass]
    inputAuthClass,   \* [Callers -> 0..MaxClass]
    inputPrompts,     \* [Callers -> 0..2]
    permitState,      \* [Callers -> PermitStates]
    heldTokens,       \* [Callers -> BOOLEAN]
    outSnapClass,     \* [Callers -> 1..MaxClass]
    outSnapRev,       \* [Callers -> 1..MaxClass]
    outputAuthRev,    \* [Callers -> 0..MaxClass]
    outputPrompts,    \* [Callers -> 0..2]

    \* --- History / ghost variables for safety properties ---
    committedDigest,  \* First requestDigest written to durable journal
    providerCalls,    \* Number of times provider executed after permit.commit()
    deliveredTo,      \* [Callers -> BOOLEAN]
    everReleased,     \* Whether durable journal ever held phase = "released"
    dispatchWasAuth,  \* Whether committed dispatch matched an authorized revision
    crashes           \* Number of crash/restart cycles taken so far

durableVars == <<execState, execClass, execRev, journal, usageCount>>
volatileVars == <<
    activeReg, nextReg, revokedRegs, pc, aborted, callDigest, callReg,
    loadedReg, snapClass, snapRev, inputScanReview, inputAuthRev,
    inputAuthClass, inputPrompts, permitState, heldTokens, outSnapClass,
    outSnapRev, outputAuthRev, outputPrompts
>>
ghostVars == <<committedDigest, providerCalls, deliveredTo, everReleased, dispatchWasAuth, crashes>>
vars == <<durableVars, volatileVars, ghostVars>>

EmptyJournal == [
    phase          |-> "none",
    digest         |-> "none",
    regId          |-> 0,
    dispatchedClass|-> 0,
    dispatchedRev  |-> 0,
    releasedClass  |-> 0,
    releasedRev    |-> 0,
    deniedStage    |-> "none",
    hasOutput      |-> FALSE
]

Init ==
    /\ execState = "open"
    /\ execClass = 1
    /\ execRev = 1
    /\ journal = EmptyJournal
    /\ usageCount = 0
    /\ activeReg = 1
    /\ nextReg = 2
    /\ revokedRegs = {}
    /\ pc = [c \in Callers |-> "idle"]
    /\ aborted = [c \in Callers |-> FALSE]
    /\ callDigest = [c \in Callers |-> "none"]
    /\ callReg = [c \in Callers |-> 0]
    /\ loadedReg = [c \in Callers |-> 0]
    /\ snapClass = [c \in Callers |-> 1]
    /\ snapRev = [c \in Callers |-> 1]
    /\ inputScanReview = [c \in Callers |-> FALSE]
    /\ inputAuthRev = [c \in Callers |-> 0]
    /\ inputAuthClass = [c \in Callers |-> 0]
    /\ inputPrompts = [c \in Callers |-> 0]
    /\ permitState = [c \in Callers |-> "none"]
    /\ heldTokens = [c \in Callers |-> FALSE]
    /\ outSnapClass = [c \in Callers |-> 1]
    /\ outSnapRev = [c \in Callers |-> 1]
    /\ outputAuthRev = [c \in Callers |-> 0]
    /\ outputPrompts = [c \in Callers |-> 0]
    /\ committedDigest = "none"
    /\ providerCalls = 0
    /\ deliveredTo = [c \in Callers |-> FALSE]
    /\ everReleased = FALSE
    /\ dispatchWasAuth = FALSE
    /\ crashes = 0

-----------------------------------------------------------------------------
(* Helper predicates                                                       *)
-----------------------------------------------------------------------------

IsReleaseBlocked(c) == aborted[c] \/ activeReg # callReg[c]

-----------------------------------------------------------------------------
(* Caller actions (matching ModelGateway.complete in model-gateway.ts)     *)
-----------------------------------------------------------------------------

\* Step 1a: LoadCall — open check, journal.load(), digest conflict check,
\* terminal/indeterminate phase handling, and provider lookup.
\* Split from RebindPrepared and PrepareCall at the real async boundaries in
\* model-gateway.ts:605-724.
LoadCall(c, d) ==
    /\ pc[c] = "idle"
    /\ ~aborted[c]
    /\ IF execState # "open" THEN
          \* Execution is closed: reject without touching journal
          /\ pc' = [pc EXCEPT ![c] = "rejected"]
          /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs, aborted,
                         callDigest, callReg, loadedReg, snapClass, snapRev,
                         inputScanReview, inputAuthRev, inputAuthClass,
                         inputPrompts, permitState, heldTokens, outSnapClass,
                         outSnapRev, outputAuthRev, outputPrompts, ghostVars>>
       ELSE IF journal.phase # "none" /\ journal.digest # d THEN
          \* ModelOperationConflictError
          /\ pc' = [pc EXCEPT ![c] = "rejected"]
          /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs, aborted,
                         callDigest, callReg, loadedReg, snapClass, snapRev,
                         inputScanReview, inputAuthRev, inputAuthClass,
                         inputPrompts, permitState, heldTokens, outSnapClass,
                         outSnapRev, outputAuthRev, outputPrompts, ghostVars>>
       ELSE IF journal.phase = "released" THEN
          \* Idempotent replay from durable journal without calling provider
          /\ pc' = [pc EXCEPT ![c] = "replayed"]
          /\ deliveredTo' = [deliveredTo EXCEPT ![c] = TRUE]
          /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs, aborted,
                         callDigest, callReg, loadedReg, snapClass, snapRev,
                         inputScanReview, inputAuthRev, inputAuthClass,
                         inputPrompts, permitState, heldTokens, outSnapClass,
                         outSnapRev, outputAuthRev, outputPrompts,
                         committedDigest, providerCalls, everReleased,
                         dispatchWasAuth, crashes>>
       ELSE IF journal.phase \in {"denied", "failed", "dispatched", "output-pending"} THEN
          \* Terminal denial/failure or IndeterminateModelCallError
          /\ pc' = [pc EXCEPT ![c] = "rejected"]
          /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs, aborted,
                         callDigest, callReg, loadedReg, snapClass, snapRev,
                         inputScanReview, inputAuthRev, inputAuthClass,
                         inputPrompts, permitState, heldTokens, outSnapClass,
                         outSnapRev, outputAuthRev, outputPrompts, ghostVars>>
       ELSE IF activeReg = 0 THEN
          \* Provider unavailable
          /\ pc' = [pc EXCEPT ![c] = "rejected"]
          /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs, aborted,
                         callDigest, callReg, loadedReg, snapClass, snapRev,
                         inputScanReview, inputAuthRev, inputAuthClass,
                         inputPrompts, permitState, heldTokens, outSnapClass,
                         outSnapRev, outputAuthRev, outputPrompts, ghostVars>>
       ELSE IF journal.phase = "prepared" /\ journal.regId # activeReg /\ journal.regId \in revokedRegs THEN
          \* Revoked provider registration in same process cannot be rebound
          /\ pc' = [pc EXCEPT ![c] = "rejected"]
          /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs, aborted,
                         callDigest, callReg, loadedReg, snapClass, snapRev,
                         inputScanReview, inputAuthRev, inputAuthClass,
                         inputPrompts, permitState, heldTokens, outSnapClass,
                         outSnapRev, outputAuthRev, outputPrompts, ghostVars>>
       ELSE IF journal.phase = "prepared" /\ journal.regId # activeReg THEN
          \* Recovered prepared call from prior process: needs guarded rebind
          /\ pc' = [pc EXCEPT ![c] = "rebind_pending"]
          /\ callDigest' = [callDigest EXCEPT ![c] = d]
          /\ callReg' = [callReg EXCEPT ![c] = activeReg]
          /\ loadedReg' = [loadedReg EXCEPT ![c] = journal.regId]
          /\ snapClass' = [snapClass EXCEPT ![c] = execClass]
          /\ snapRev' = [snapRev EXCEPT ![c] = execRev]
          /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs, aborted,
                         inputScanReview, inputAuthRev, inputAuthClass,
                         inputPrompts, permitState, heldTokens, outSnapClass,
                         outSnapRev, outputAuthRev, outputPrompts, ghostVars>>
       ELSE
          \* Fresh call or already prepared for activeReg: proceed to prepare()
          /\ pc' = [pc EXCEPT ![c] = "prepare_pending"]
          /\ callDigest' = [callDigest EXCEPT ![c] = d]
          /\ callReg' = [callReg EXCEPT ![c] = activeReg]
          /\ loadedReg' = [loadedReg EXCEPT ![c] = journal.regId]
          /\ snapClass' = [snapClass EXCEPT ![c] = execClass]
          /\ snapRev' = [snapRev EXCEPT ![c] = execRev]
          /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs, aborted,
                         inputScanReview, inputAuthRev, inputAuthClass,
                         inputPrompts, permitState, heldTokens, outSnapClass,
                         outSnapRev, outputAuthRev, outputPrompts, ghostVars>>

\* Step 1b: RebindPrepared — guarded recovery rebind via
\* journal.saveIfPhase("prepared", { ...existing, regId: callReg[c] }, loadedReg[c]).
\* Cannot overwrite dispatched/output-pending/released/denied/failed or a
\* different registration id.
RebindPrepared(c) ==
    /\ pc[c] = "rebind_pending"
    /\ IF journal.phase = "prepared" /\ journal.regId = loadedReg[c] THEN
          journal' = [journal EXCEPT !.regId = callReg[c]]
       ELSE
          UNCHANGED journal
    /\ pc' = [pc EXCEPT ![c] = "prepare_pending"]
    /\ UNCHANGED <<execState, execClass, execRev, usageCount,
                   activeReg, nextReg, revokedRegs, aborted, callDigest,
                   callReg, loadedReg, snapClass, snapRev, inputScanReview,
                   inputAuthRev, inputAuthClass, inputPrompts, permitState,
                   heldTokens, outSnapClass, outSnapRev, outputAuthRev,
                   outputPrompts, ghostVars>>

\* Step 1c: PrepareCall — atomic journal.prepare(call) + validation of the
\* returned record (digest, phase, and providerRegistrationId).
PrepareCall(c) ==
    /\ pc[c] = "prepare_pending"
    /\ IF journal.phase = "none" THEN
          /\ journal' = [journal EXCEPT
                !.phase = "prepared",
                !.digest = callDigest[c],
                !.regId = callReg[c]]
          /\ committedDigest' = IF committedDigest = "none"
                                THEN callDigest[c]
                                ELSE committedDigest
          /\ pc' = [pc EXCEPT ![c] = "prepared"]
          /\ UNCHANGED <<execState, execClass, execRev, usageCount,
                         activeReg, nextReg, revokedRegs, aborted, callDigest,
                         callReg, loadedReg, snapClass, snapRev,
                         inputScanReview, inputAuthRev, inputAuthClass,
                         inputPrompts, permitState, heldTokens, outSnapClass,
                         outSnapRev, outputAuthRev, outputPrompts,
                         providerCalls, deliveredTo, everReleased,
                         dispatchWasAuth, crashes>>
       ELSE IF journal.digest = callDigest[c]
               /\ journal.phase = "prepared"
               /\ journal.regId = callReg[c]
       THEN
          /\ pc' = [pc EXCEPT ![c] = "prepared"]
          /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs, aborted,
                         callDigest, callReg, loadedReg, snapClass, snapRev,
                         inputScanReview, inputAuthRev, inputAuthClass,
                         inputPrompts, permitState, heldTokens, outSnapClass,
                         outSnapRev, outputAuthRev, outputPrompts, ghostVars>>
       ELSE
          \* Digest conflict, phase moved past prepared, or regId changed
          /\ pc' = [pc EXCEPT ![c] = "rejected"]
          /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs, aborted,
                         callDigest, callReg, loadedReg, snapClass, snapRev,
                         inputScanReview, inputAuthRev, inputAuthClass,
                         inputPrompts, permitState, heldTokens, outSnapClass,
                         outSnapRev, outputAuthRev, outputPrompts, ghostVars>>

\* Step 2: InputScanAndAuth — matches TrustAuthorizer (trust-authorizer.ts:132-143):
\* model_input review prompts are driven by scanner findings (independent of
\* classification), while scanner "block" denies with zero prompts.
InputAuthAllow(c, scanReview) ==
    /\ pc[c] = "prepared"
    /\ ~aborted[c]
    /\ scanReview \in BOOLEAN
    /\ inputScanReview' = [inputScanReview EXCEPT ![c] = scanReview]
    /\ inputAuthRev' = [inputAuthRev EXCEPT ![c] = snapRev[c]]
    /\ inputAuthClass' = [inputAuthClass EXCEPT ![c] = snapClass[c]]
    /\ inputPrompts' = [inputPrompts EXCEPT ![c] =
          IF scanReview THEN @ + 1 ELSE @]
    /\ permitState' = [permitState EXCEPT ![c] = "ready"]
    /\ pc' = [pc EXCEPT ![c] = "committing"]
    /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs, aborted,
                   callDigest, callReg, loadedReg, snapClass, snapRev,
                   heldTokens, outSnapClass, outSnapRev, outputAuthRev,
                   outputPrompts, ghostVars>>

\* Scanner "block" (0 prompts) or user denies scanner "review" prompt (1 prompt).
InputAuthDeny(c, scanReview) ==
    /\ pc[c] = "prepared"
    /\ ~aborted[c]
    /\ scanReview \in BOOLEAN
    \* Guarded by saveIfPhase("prepared", ..., callReg[c]) so a stale caller
    \* cannot overwrite dispatched / output-pending / released.
    /\ IF journal.phase = "prepared" /\ journal.regId = callReg[c] THEN
          journal' = [journal EXCEPT
             !.phase = "denied",
             !.deniedStage = "model_input",
             !.hasOutput = FALSE]
       ELSE
          UNCHANGED journal
    /\ inputScanReview' = [inputScanReview EXCEPT ![c] = scanReview]
    /\ inputPrompts' = [inputPrompts EXCEPT ![c] =
          IF scanReview THEN @ + 1 ELSE @]
    /\ pc' = [pc EXCEPT ![c] = "rejected"]
    /\ UNCHANGED <<execState, execClass, execRev, usageCount,
                   activeReg, nextReg, revokedRegs, aborted, callDigest,
                   callReg, loadedReg, snapClass, snapRev, inputAuthRev,
                   inputAuthClass, permitState, heldTokens, outSnapClass,
                   outSnapRev, outputAuthRev, outputPrompts, ghostVars>>

\* Step 3a: PermitCommit retry — execution revision moved since initial auth.
\* ModelGateway re-calls TrustAuthorizer with the same inputScan and
\* interactionUsed = (inputPrompts[c] > 0).
\* When inputScanReview[c] is FALSE, re-authorization succeeds without a prompt.
PermitReauthorizeAllow(c) ==
    /\ pc[c] = "committing"
    /\ ~aborted[c]
    /\ execState = "open"
    /\ execRev # inputAuthRev[c]
    /\ ~inputScanReview[c]
    /\ inputAuthRev' = [inputAuthRev EXCEPT ![c] = execRev]
    /\ inputAuthClass' = [inputAuthClass EXCEPT ![c] = execClass]
    /\ permitState' = [permitState EXCEPT ![c] = "committing"]
    /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs, pc, aborted,
                   callDigest, callReg, loadedReg, snapClass, snapRev,
                   inputScanReview, inputPrompts, heldTokens, outSnapClass,
                   outSnapRev, outputAuthRev, outputPrompts, ghostVars>>

\* When inputScanReview[c] is TRUE, the first prompt was already approved
\* (inputPrompts[c] = 1). TrustAuthorizer suppresses any second prompt and
\* immediately denies (SECOND_PROMPT_REASON), keeping inputPrompts[c] = 1.
PermitReauthorizeSuppressSecondPrompt(c) ==
    /\ pc[c] = "committing"
    /\ ~aborted[c]
    /\ execState = "open"
    /\ execRev # inputAuthRev[c]
    /\ inputScanReview[c]
    /\ inputPrompts[c] = 1
    /\ IF journal.phase = "prepared" /\ journal.regId = callReg[c] THEN
          journal' = [journal EXCEPT
             !.phase = "denied",
             !.deniedStage = "model_input",
             !.hasOutput = FALSE]
       ELSE
          UNCHANGED journal
    /\ pc' = [pc EXCEPT ![c] = "rejected"]
    /\ permitState' = [permitState EXCEPT ![c] = "committing"]
    /\ UNCHANGED <<execState, execClass, execRev, usageCount,
                   activeReg, nextReg, revokedRegs, aborted, callDigest,
                   callReg, loadedReg, snapClass, snapRev, inputScanReview,
                   inputAuthRev, inputAuthClass, inputPrompts, heldTokens,
                   outSnapClass, outSnapRev, outputAuthRev, outputPrompts,
                   ghostVars>>

\* Step 3b: PermitCommit atomic commitIfCurrent when revision matches.
PermitCommit(c) ==
    /\ pc[c] = "committing"
    /\ IF aborted[c] \/ execState # "open" THEN
          /\ pc' = [pc EXCEPT ![c] = "rejected"]
          /\ permitState' = [permitState EXCEPT ![c] = "committing"]
          /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs, aborted,
                         callDigest, callReg, loadedReg, snapClass, snapRev,
                         inputScanReview, inputAuthRev, inputAuthClass,
                         inputPrompts, heldTokens, outSnapClass, outSnapRev,
                         outputAuthRev, outputPrompts, ghostVars>>
       ELSE
          /\ execRev = inputAuthRev[c]
          /\ IF activeReg # callReg[c]
                \/ journal.phase # "prepared"
                \/ journal.regId # callReg[c]
             THEN
                \* Provider revoked or another caller already transitioned journal
                /\ pc' = [pc EXCEPT ![c] = "rejected"]
                /\ permitState' = [permitState EXCEPT ![c] = "committing"]
                /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs,
                               aborted, callDigest, callReg, loadedReg,
                               snapClass, snapRev, inputScanReview,
                               inputAuthRev, inputAuthClass, inputPrompts,
                               heldTokens, outSnapClass, outSnapRev,
                               outputAuthRev, outputPrompts, ghostVars>>
             ELSE
                \* Atomic commitIfCurrent + saveIfPhase("prepared", dispatched, callReg[c])
                /\ journal' = [journal EXCEPT
                      !.phase = "dispatched",
                      !.dispatchedClass = execClass,
                      !.dispatchedRev = execRev]
                /\ permitState' = [permitState EXCEPT ![c] = "dispatched"]
                /\ pc' = [pc EXCEPT ![c] = "dispatched"]
                /\ providerCalls' = providerCalls + 1
                /\ dispatchWasAuth' = (inputAuthRev[c] = execRev /\ inputAuthClass[c] = execClass)
                /\ UNCHANGED <<execState, execClass, execRev, usageCount,
                               activeReg, nextReg, revokedRegs, aborted,
                               callDigest, callReg, loadedReg, snapClass,
                               snapRev, inputScanReview, inputAuthRev,
                               inputAuthClass, inputPrompts, heldTokens,
                               outSnapClass, outSnapRev, outputAuthRev,
                               outputPrompts, committedDigest, deliveredTo,
                               everReleased, crashes>>

\* Step 4a: Provider finishes generating and ModelGateway saves output-pending.
ProviderComplete(c) ==
    /\ pc[c] = "dispatched"
    /\ permitState[c] = "dispatched"
    /\ IF IsReleaseBlocked(c) THEN
          /\ journal' = [journal EXCEPT !.phase = "failed", !.hasOutput = FALSE]
          /\ usageCount' = usageCount + 1
          /\ heldTokens' = [heldTokens EXCEPT ![c] = FALSE]
          /\ pc' = [pc EXCEPT ![c] = "rejected"]
          /\ UNCHANGED <<execState, execClass, execRev, activeReg, nextReg,
                         revokedRegs, aborted, callDigest, callReg, loadedReg,
                         snapClass, snapRev, inputScanReview, inputAuthRev,
                         inputAuthClass, inputPrompts, permitState,
                         outSnapClass, outSnapRev, outputAuthRev,
                         outputPrompts, ghostVars>>
       ELSE
          /\ journal' = [journal EXCEPT !.phase = "output-pending", !.hasOutput = FALSE]
          /\ usageCount' = usageCount + 1
          /\ heldTokens' = [heldTokens EXCEPT ![c] = TRUE]
          /\ outSnapClass' = [outSnapClass EXCEPT ![c] = execClass]
          /\ outSnapRev' = [outSnapRev EXCEPT ![c] = execRev]
          /\ pc' = [pc EXCEPT ![c] = "output_auth"]
          /\ UNCHANGED <<execState, execClass, execRev, activeReg, nextReg,
                         revokedRegs, aborted, callDigest, callReg, loadedReg,
                         snapClass, snapRev, inputScanReview, inputAuthRev,
                         inputAuthClass, inputPrompts, permitState,
                         outputAuthRev, outputPrompts, ghostVars>>

\* Step 4b: Provider fails after dispatch commit -> journal = failed, no leak.
ProviderFail(c) ==
    /\ pc[c] = "dispatched"
    /\ permitState[c] = "dispatched"
    /\ journal' = [journal EXCEPT !.phase = "failed", !.hasOutput = FALSE]
    /\ usageCount' = usageCount + 1
    /\ heldTokens' = [heldTokens EXCEPT ![c] = FALSE]
    /\ pc' = [pc EXCEPT ![c] = "rejected"]
    /\ UNCHANGED <<execState, execClass, execRev, activeReg, nextReg,
                   revokedRegs, aborted, callDigest, callReg, loadedReg,
                   snapClass, snapRev, inputScanReview, inputAuthRev,
                   inputAuthClass, inputPrompts, permitState, outSnapClass,
                   outSnapRev, outputAuthRev, outputPrompts, ghostVars>>

\* Step 5: OutputScanAndAuth + observe() loop.
\* TrustAuthorizer never prompts on model_output review findings; only a
\* scanner "block" denies model_output (with 0 prompts).
OutputAuthAllow(c) ==
    /\ pc[c] = "output_auth"
    /\ IF execState # "open" THEN
          \* Fails leaving journal in output-pending (indeterminate on retry)
          /\ heldTokens' = [heldTokens EXCEPT ![c] = FALSE]
          /\ pc' = [pc EXCEPT ![c] = "rejected"]
          /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs, aborted,
                         callDigest, callReg, loadedReg, snapClass, snapRev,
                         inputScanReview, inputAuthRev, inputAuthClass,
                         inputPrompts, permitState, outSnapClass, outSnapRev,
                         outputAuthRev, outputPrompts, ghostVars>>
       ELSE IF execRev # outSnapRev[c] THEN
          \* Observe detected classification moved since snapshot -> retry loop
          /\ outSnapClass' = [outSnapClass EXCEPT ![c] = execClass]
          /\ outSnapRev' = [outSnapRev EXCEPT ![c] = execRev]
          /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs, pc,
                         aborted, callDigest, callReg, loadedReg, snapClass,
                         snapRev, inputScanReview, inputAuthRev,
                         inputAuthClass, inputPrompts, permitState, heldTokens,
                         outputAuthRev, outputPrompts, ghostVars>>
       ELSE
          \* Output authorized & provenance observed at outSnapRev
          /\ outputAuthRev' = [outputAuthRev EXCEPT ![c] = outSnapRev[c]]
          /\ pc' = [pc EXCEPT ![c] = "output_committing"]
          /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs, aborted,
                         callDigest, callReg, loadedReg, snapClass, snapRev,
                         inputScanReview, inputAuthRev, inputAuthClass,
                         inputPrompts, permitState, heldTokens, outSnapClass,
                         outSnapRev, outputPrompts, ghostVars>>

OutputAuthDeny(c) ==
    /\ pc[c] = "output_auth"
    /\ execState = "open"
    /\ journal' = [journal EXCEPT
          !.phase = "denied",
          !.deniedStage = "model_output",
          !.hasOutput = FALSE]
    /\ heldTokens' = [heldTokens EXCEPT ![c] = FALSE]
    /\ pc' = [pc EXCEPT ![c] = "rejected"]
    /\ UNCHANGED <<execState, execClass, execRev, usageCount, activeReg,
                   nextReg, revokedRegs, aborted, callDigest, callReg,
                   loadedReg, snapClass, snapRev, inputScanReview,
                   inputAuthRev, inputAuthClass, inputPrompts, permitState,
                   outSnapClass, outSnapRev, outputAuthRev, outputPrompts,
                   ghostVars>>

\* Step 6: OutputReleaseCommit — commitIfCurrent(outputAuthRev[c]).
OutputReleaseCommit(c) ==
    /\ pc[c] = "output_committing"
    /\ IF execState # "open" THEN
          /\ heldTokens' = [heldTokens EXCEPT ![c] = FALSE]
          /\ pc' = [pc EXCEPT ![c] = "rejected"]
          /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs, aborted,
                         callDigest, callReg, loadedReg, snapClass, snapRev,
                         inputScanReview, inputAuthRev, inputAuthClass,
                         inputPrompts, permitState, outSnapClass, outSnapRev,
                         outputAuthRev, outputPrompts, ghostVars>>
       ELSE IF execRev # outputAuthRev[c] THEN
          \* Stale revision at commitIfCurrent -> re-enter output_auth loop
          /\ outSnapClass' = [outSnapClass EXCEPT ![c] = execClass]
          /\ outSnapRev' = [outSnapRev EXCEPT ![c] = execRev]
          /\ pc' = [pc EXCEPT ![c] = "output_auth"]
          /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs, aborted,
                         callDigest, callReg, loadedReg, snapClass, snapRev,
                         inputScanReview, inputAuthRev, inputAuthClass,
                         inputPrompts, permitState, heldTokens, outputAuthRev,
                         outputPrompts, ghostVars>>
       ELSE IF IsReleaseBlocked(c) THEN
          \* Blocked before saving released -> mark failed, drop held tokens
          /\ journal' = [journal EXCEPT !.phase = "failed", !.hasOutput = FALSE]
          /\ heldTokens' = [heldTokens EXCEPT ![c] = FALSE]
          /\ pc' = [pc EXCEPT ![c] = "rejected"]
          /\ UNCHANGED <<execState, execClass, execRev, usageCount, activeReg,
                         nextReg, revokedRegs, aborted, callDigest, callReg,
                         loadedReg, snapClass, snapRev, inputScanReview,
                         inputAuthRev, inputAuthClass, inputPrompts,
                         permitState, outSnapClass, outSnapRev, outputAuthRev,
                         outputPrompts, ghostVars>>
       ELSE
          \* Durable release committed!
          /\ journal' = [journal EXCEPT
                !.phase = "released",
                !.releasedClass = execClass,
                !.releasedRev = execRev,
                !.hasOutput = TRUE]
          /\ everReleased' = TRUE
          /\ pc' = [pc EXCEPT ![c] = "release_saved"]
          /\ UNCHANGED <<execState, execClass, execRev, usageCount, activeReg,
                         nextReg, revokedRegs, aborted, callDigest, callReg,
                         loadedReg, snapClass, snapRev, inputScanReview,
                         inputAuthRev, inputAuthClass, inputPrompts,
                         permitState, heldTokens, outSnapClass, outSnapRev,
                         outputAuthRev, outputPrompts, committedDigest,
                         providerCalls, deliveredTo, dispatchWasAuth, crashes>>

\* Step 7: Post-save delivery.
\* Once durable journal.phase = "released" is committed, it is terminal and
\* never rolled back to "failed". If caller was aborted or provider revoked
\* after save, delivery to this caller stops without mutating the journal.
DeliverOrFailAfterReleaseSave(c) ==
    /\ pc[c] = "release_saved"
    /\ IF IsReleaseBlocked(c) THEN
          /\ heldTokens' = [heldTokens EXCEPT ![c] = FALSE]
          /\ pc' = [pc EXCEPT ![c] = "rejected"]
          /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs, aborted,
                         callDigest, callReg, loadedReg, snapClass, snapRev,
                         inputScanReview, inputAuthRev, inputAuthClass,
                         inputPrompts, permitState, outSnapClass, outSnapRev,
                         outputAuthRev, outputPrompts, ghostVars>>
       ELSE
          /\ deliveredTo' = [deliveredTo EXCEPT ![c] = TRUE]
          /\ pc' = [pc EXCEPT ![c] = "delivered"]
          /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs, aborted,
                         callDigest, callReg, loadedReg, snapClass, snapRev,
                         inputScanReview, inputAuthRev, inputAuthClass,
                         inputPrompts, permitState, heldTokens, outSnapClass,
                         outSnapRev, outputAuthRev, outputPrompts,
                         committedDigest, providerCalls, everReleased,
                         dispatchWasAuth, crashes>>

-----------------------------------------------------------------------------
(* Environment & fault actions                                             *)
-----------------------------------------------------------------------------

ObserveRaise ==
    /\ execState = "open"
    /\ execClass < MaxClass
    /\ execClass' = execClass + 1
    /\ execRev' = execRev + 1
    /\ UNCHANGED <<execState, journal, usageCount, volatileVars, ghostVars>>

CloseExecution ==
    /\ execState = "open"
    /\ execState' = "closed"
    /\ UNCHANGED <<execClass, execRev, journal, usageCount, volatileVars, ghostVars>>

RevokeProvider ==
    /\ activeReg # 0
    /\ revokedRegs' = revokedRegs \cup {activeReg}
    /\ activeReg' = 0
    /\ UNCHANGED <<durableVars, nextReg, pc, aborted, callDigest, callReg,
                   loadedReg, snapClass, snapRev, inputScanReview,
                   inputAuthRev, inputAuthClass, inputPrompts, permitState,
                   heldTokens, outSnapClass, outSnapRev, outputAuthRev,
                   outputPrompts, ghostVars>>

RegisterProvider ==
    /\ activeReg = 0
    /\ nextReg <= MaxReg
    /\ activeReg' = nextReg
    /\ nextReg' = nextReg + 1
    /\ UNCHANGED <<durableVars, revokedRegs, pc, aborted, callDigest, callReg,
                   loadedReg, snapClass, snapRev, inputScanReview,
                   inputAuthRev, inputAuthClass, inputPrompts, permitState,
                   heldTokens, outSnapClass, outSnapRev, outputAuthRev,
                   outputPrompts, ghostVars>>

AbortCaller(c) ==
    /\ pc[c] \in {"rebind_pending", "prepare_pending", "prepared",
                  "committing", "dispatched", "output_auth",
                  "output_committing", "release_saved"}
    /\ ~aborted[c]
    /\ aborted' = [aborted EXCEPT ![c] = TRUE]
    /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs, pc,
                   callDigest, callReg, loadedReg, snapClass, snapRev,
                   inputScanReview, inputAuthRev, inputAuthClass,
                   inputPrompts, permitState, heldTokens, outSnapClass,
                   outSnapRev, outputAuthRev, outputPrompts, ghostVars>>

\* Simulates process crash + restart: volatile host state resets, durable
\* store (ExecutionSecurityService + DurableModelCallJournal) persists.
CrashAndRestart ==
    /\ crashes < MaxCrashes
    /\ \E c \in Callers : pc[c] # "idle"
    /\ crashes' = crashes + 1
    /\ activeReg' = IF nextReg <= MaxReg THEN nextReg ELSE 0
    /\ nextReg' = IF nextReg <= MaxReg THEN nextReg + 1 ELSE nextReg
    /\ revokedRegs' = {}
    /\ pc' = [c \in Callers |-> "idle"]
    /\ aborted' = [c \in Callers |-> FALSE]
    /\ callDigest' = [c \in Callers |-> "none"]
    /\ callReg' = [c \in Callers |-> 0]
    /\ loadedReg' = [c \in Callers |-> 0]
    /\ snapClass' = [c \in Callers |-> 1]
    /\ snapRev' = [c \in Callers |-> 1]
    /\ inputScanReview' = [c \in Callers |-> FALSE]
    /\ inputAuthRev' = [c \in Callers |-> 0]
    /\ inputAuthClass' = [c \in Callers |-> 0]
    /\ inputPrompts' = [c \in Callers |-> 0]
    /\ permitState' = [c \in Callers |-> "none"]
    /\ heldTokens' = [c \in Callers |-> FALSE]
    /\ outSnapClass' = [c \in Callers |-> 1]
    /\ outSnapRev' = [c \in Callers |-> 1]
    /\ outputAuthRev' = [c \in Callers |-> 0]
    /\ outputPrompts' = [c \in Callers |-> 0]
    /\ UNCHANGED <<durableVars, committedDigest, providerCalls, deliveredTo,
                   everReleased, dispatchWasAuth>>

Next ==
    \/ \E c \in Callers, d \in Digests : LoadCall(c, d)
    \/ \E c \in Callers :
          \/ RebindPrepared(c)
          \/ PrepareCall(c)
          \/ \E scanReview \in BOOLEAN : InputAuthAllow(c, scanReview)
          \/ \E scanReview \in BOOLEAN : InputAuthDeny(c, scanReview)
          \/ PermitReauthorizeAllow(c)
          \/ PermitReauthorizeSuppressSecondPrompt(c)
          \/ PermitCommit(c)
          \/ ProviderComplete(c)
          \/ ProviderFail(c)
          \/ OutputAuthAllow(c)
          \/ OutputAuthDeny(c)
          \/ OutputReleaseCommit(c)
          \/ DeliverOrFailAfterReleaseSave(c)
          \/ AbortCaller(c)
    \/ ObserveRaise
    \/ CloseExecution
    \/ RevokeProvider
    \/ RegisterProvider
    \/ CrashAndRestart

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* Safety invariants                                                       *)
-----------------------------------------------------------------------------

TypeOK ==
    /\ execState \in {"open", "closed"}
    /\ execClass \in 1..MaxClass
    /\ execRev \in 1..MaxClass
    /\ journal.phase \in Phases
    /\ journal.deniedStage \in Stages
    /\ journal.hasOutput \in BOOLEAN
    /\ usageCount \in Nat
    /\ activeReg \in 0..MaxReg
    /\ pc \in [Callers -> CallerPCs]
    /\ aborted \in [Callers -> BOOLEAN]
    /\ inputScanReview \in [Callers -> BOOLEAN]
    /\ permitState \in [Callers -> PermitStates]
    /\ heldTokens \in [Callers -> BOOLEAN]
    /\ committedDigest \in Digests \cup {"none"}
    /\ providerCalls \in Nat

\* 1. At most one provider execution per (executionId, operationKey).
SingleProviderExecution ==
    providerCalls <= 1

\* 2. Usage is recorded at most once per operation.
UsageRecordedAtMostOnce ==
    usageCount <= 1

\* 3. Once the durable journal records a request digest, it never changes.
DigestPreserved ==
    committedDigest # "none" =>
        (journal.phase # "none" /\ journal.digest = committedDigest)

\* 4. Every committed dispatch matched an authorization at the exact revision.
NoUnauthorizedEgress ==
    journal.phase \in {"dispatched", "output-pending", "released"} =>
        dispatchWasAuth

\* 5. Raw model output never leaks before durable release, nor on denial.
NoRawOutputLeak ==
    /\ (journal.phase = "denied" => ~journal.hasOutput /\ \A c \in Callers : ~deliveredTo[c])
    /\ (journal.phase \in {"none", "prepared", "dispatched", "output-pending"} =>
          ~journal.hasOutput /\ \A c \in Callers : ~deliveredTo[c])

\* 6. At most one interactive prompt per stage per caller (including across
\*    revision-mismatch retries after an approved scanner review prompt).
AtMostOnePromptPerStage ==
    \A c \in Callers : inputPrompts[c] <= 1 /\ outputPrompts[c] <= 1

\* 7. Once durable journal reaches "released", it stays terminal ("released")
\*    and never rolls back to "failed" or "prepared".
ReleasedIsTerminal ==
    everReleased => journal.phase = "released"

\* 8. Execution classification and revision are monotonic (action property).
MonotonicSecurity ==
    [][execClass' >= execClass /\ execRev' >= execRev]_vars

=============================================================================
