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
    ProviderCapacity, \* Egress ceiling for the provider (1..MaxClass)
    MaxReg,           \* Maximum provider registration generations
    MaxCrashes        \* Maximum host crash/restart cycles to explore

ASSUME
    /\ MaxClass \in Nat /\ MaxClass >= 2
    /\ ProviderCapacity \in 1..MaxClass
    /\ MaxReg \in Nat /\ MaxReg >= 1
    /\ MaxCrashes \in Nat

Phases == {"none", "prepared", "dispatched", "output-pending", "released", "denied", "failed"}
Stages == {"none", "model_input", "model_output"}
PermitStates == {"none", "ready", "committing", "dispatched"}
CallerPCs == {
    "idle",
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
    snapClass,        \* [Callers -> 1..MaxClass]
    snapRev,          \* [Callers -> 1..MaxClass]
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
    providerCalls,    \* Number of times provider executed after permit.commit()
    deliveredTo,      \* [Callers -> BOOLEAN]
    everReleased,     \* Whether durable journal ever held phase = "released"
    dispatchWasAuth,  \* Whether committed dispatch matched an authorized revision
    crashes           \* Number of crash/restart cycles taken so far

durableVars == <<execState, execClass, execRev, journal, usageCount>>
volatileVars == <<
    activeReg, nextReg, revokedRegs, pc, aborted, callDigest, callReg,
    snapClass, snapRev, inputAuthRev, inputAuthClass, inputPrompts,
    permitState, heldTokens, outSnapClass, outSnapRev, outputAuthRev,
    outputPrompts
>>
ghostVars == <<providerCalls, deliveredTo, everReleased, dispatchWasAuth, crashes>>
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
    /\ snapClass = [c \in Callers |-> 1]
    /\ snapRev = [c \in Callers |-> 1]
    /\ inputAuthRev = [c \in Callers |-> 0]
    /\ inputAuthClass = [c \in Callers |-> 0]
    /\ inputPrompts = [c \in Callers |-> 0]
    /\ permitState = [c \in Callers |-> "none"]
    /\ heldTokens = [c \in Callers |-> FALSE]
    /\ outSnapClass = [c \in Callers |-> 1]
    /\ outSnapRev = [c \in Callers |-> 1]
    /\ outputAuthRev = [c \in Callers |-> 0]
    /\ outputPrompts = [c \in Callers |-> 0]
    /\ providerCalls = 0
    /\ deliveredTo = [c \in Callers |-> FALSE]
    /\ everReleased = FALSE
    /\ dispatchWasAuth = FALSE
    /\ crashes = 0

-----------------------------------------------------------------------------
(* Helper predicates                                                       *)
-----------------------------------------------------------------------------

IsReleaseBlocked(c) == aborted[c] \/ activeReg # callReg[c]

NeedsInputPrompt(cls) == cls > ProviderCapacity

-----------------------------------------------------------------------------
(* Caller actions (matching ModelGateway.complete in model-gateway.ts)     *)
-----------------------------------------------------------------------------

\* Step 1: StartCall — open check, digest conflict check, journal phase check,
\* prepared rebind after restart, or prepare new durable record.
StartCall(c, d) ==
    /\ pc[c] = "idle"
    /\ ~aborted[c]
    /\ IF execState # "open" THEN
          \* Execution is closed: reject without touching journal
          /\ pc' = [pc EXCEPT ![c] = "rejected"]
          /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs, aborted,
                         callDigest, callReg, snapClass, snapRev, inputAuthRev,
                         inputAuthClass, inputPrompts, permitState, heldTokens,
                         outSnapClass, outSnapRev, outputAuthRev, outputPrompts,
                         ghostVars>>
       ELSE IF journal.phase # "none" /\ journal.digest # d THEN
          \* ModelOperationConflictError
          /\ pc' = [pc EXCEPT ![c] = "rejected"]
          /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs, aborted,
                         callDigest, callReg, snapClass, snapRev, inputAuthRev,
                         inputAuthClass, inputPrompts, permitState, heldTokens,
                         outSnapClass, outSnapRev, outputAuthRev, outputPrompts,
                         ghostVars>>
       ELSE IF journal.phase = "released" THEN
          \* Idempotent replay from durable journal without calling provider
          /\ pc' = [pc EXCEPT ![c] = "replayed"]
          /\ deliveredTo' = [deliveredTo EXCEPT ![c] = TRUE]
          /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs, aborted,
                         callDigest, callReg, snapClass, snapRev, inputAuthRev,
                         inputAuthClass, inputPrompts, permitState, heldTokens,
                         outSnapClass, outSnapRev, outputAuthRev, outputPrompts,
                         providerCalls, everReleased, dispatchWasAuth, crashes>>
       ELSE IF journal.phase \in {"denied", "failed", "dispatched", "output-pending"} THEN
          \* Terminal denial/failure or IndeterminateModelCallError
          /\ pc' = [pc EXCEPT ![c] = "rejected"]
          /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs, aborted,
                         callDigest, callReg, snapClass, snapRev, inputAuthRev,
                         inputAuthClass, inputPrompts, permitState, heldTokens,
                         outSnapClass, outSnapRev, outputAuthRev, outputPrompts,
                         ghostVars>>
       ELSE IF activeReg = 0 THEN
          \* Provider unavailable
          /\ pc' = [pc EXCEPT ![c] = "rejected"]
          /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs, aborted,
                         callDigest, callReg, snapClass, snapRev, inputAuthRev,
                         inputAuthClass, inputPrompts, permitState, heldTokens,
                         outSnapClass, outSnapRev, outputAuthRev, outputPrompts,
                         ghostVars>>
       ELSE IF journal.phase = "prepared" /\ journal.regId # activeReg /\ journal.regId \in revokedRegs THEN
          \* Revoked provider registration in same process cannot be rebound
          /\ pc' = [pc EXCEPT ![c] = "rejected"]
          /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs, aborted,
                         callDigest, callReg, snapClass, snapRev, inputAuthRev,
                         inputAuthClass, inputPrompts, permitState, heldTokens,
                         outSnapClass, outSnapRev, outputAuthRev, outputPrompts,
                         ghostVars>>
       ELSE
          \* Prepare new record or rebind prepared record after restart
          /\ journal' = [journal EXCEPT
                !.phase = "prepared",
                !.digest = d,
                !.regId = activeReg]
          /\ pc' = [pc EXCEPT ![c] = "prepared"]
          /\ callDigest' = [callDigest EXCEPT ![c] = d]
          /\ callReg' = [callReg EXCEPT ![c] = activeReg]
          /\ snapClass' = [snapClass EXCEPT ![c] = execClass]
          /\ snapRev' = [snapRev EXCEPT ![c] = execRev]
          /\ UNCHANGED <<execState, execClass, execRev, usageCount,
                         activeReg, nextReg, revokedRegs, aborted,
                         inputAuthRev, inputAuthClass, inputPrompts,
                         permitState, heldTokens, outSnapClass, outSnapRev,
                         outputAuthRev, outputPrompts, ghostVars>>

\* Step 2: InputScanAndAuth — initial input authorization at snapClass/snapRev.
\* If classification exceeds provider capacity, asks user (allow or deny).
InputAuthAllow(c) ==
    /\ pc[c] = "prepared"
    /\ ~aborted[c]
    /\ pc' = [pc EXCEPT ![c] = "committing"]
    /\ inputAuthRev' = [inputAuthRev EXCEPT ![c] = snapRev[c]]
    /\ inputAuthClass' = [inputAuthClass EXCEPT ![c] = snapClass[c]]
    /\ inputPrompts' = [inputPrompts EXCEPT ![c] =
          IF NeedsInputPrompt(snapClass[c]) THEN @ + 1 ELSE @]
    /\ permitState' = [permitState EXCEPT ![c] = "ready"]
    /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs, aborted,
                   callDigest, callReg, snapClass, snapRev, heldTokens,
                   outSnapClass, outSnapRev, outputAuthRev, outputPrompts,
                   ghostVars>>

InputAuthDeny(c) ==
    /\ pc[c] = "prepared"
    /\ ~aborted[c]
    /\ NeedsInputPrompt(snapClass[c])
    \* Fixed protocol: saveIfPhase("prepared", ..., callReg[c]) prevents a stale
    \* concurrent caller from clobbering dispatched / output-pending / released.
    /\ IF journal.phase = "prepared" /\ journal.regId = callReg[c] THEN
          journal' = [journal EXCEPT
             !.phase = "denied",
             !.deniedStage = "model_input",
             !.hasOutput = FALSE]
       ELSE
          UNCHANGED journal
    /\ pc' = [pc EXCEPT ![c] = "rejected"]
    /\ inputPrompts' = [inputPrompts EXCEPT ![c] = @ + 1]
    /\ UNCHANGED <<execState, execClass, execRev, usageCount,
                   activeReg, nextReg, revokedRegs, aborted, callDigest,
                   callReg, snapClass, snapRev, inputAuthRev, inputAuthClass,
                   permitState, heldTokens, outSnapClass, outSnapRev,
                   outputAuthRev, outputPrompts, ghostVars>>

\* Step 3a: PermitCommit retry — execution revision moved since authorization.
\* Re-authorizes at current (execClass, execRev); obeys at-most-once prompt rule.
PermitReauthorizeAllow(c) ==
    /\ pc[c] = "committing"
    /\ ~aborted[c]
    /\ execState = "open"
    /\ execRev # inputAuthRev[c]
    /\ (~NeedsInputPrompt(execClass) \/ inputPrompts[c] = 0)
    /\ inputAuthRev' = [inputAuthRev EXCEPT ![c] = execRev]
    /\ inputAuthClass' = [inputAuthClass EXCEPT ![c] = execClass]
    /\ inputPrompts' = [inputPrompts EXCEPT ![c] =
          IF NeedsInputPrompt(execClass) THEN @ + 1 ELSE @]
    /\ permitState' = [permitState EXCEPT ![c] = "committing"]
    /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs, pc, aborted,
                   callDigest, callReg, snapClass, snapRev, heldTokens,
                   outSnapClass, outSnapRev, outputAuthRev, outputPrompts,
                   ghostVars>>

PermitReauthorizeDeny(c) ==
    /\ pc[c] = "committing"
    /\ ~aborted[c]
    /\ execState = "open"
    /\ execRev # inputAuthRev[c]
    /\ NeedsInputPrompt(execClass)
    \* Either user denies first prompt OR second prompt is auto-denied!
    \* Guarded by saveIfPhase("prepared", ..., callReg[c]).
    /\ IF journal.phase = "prepared" /\ journal.regId = callReg[c] THEN
          journal' = [journal EXCEPT
             !.phase = "denied",
             !.deniedStage = "model_input",
             !.hasOutput = FALSE]
       ELSE
          UNCHANGED journal
    /\ pc' = [pc EXCEPT ![c] = "rejected"]
    /\ inputPrompts' = [inputPrompts EXCEPT ![c] =
          IF @ = 0 THEN 1 ELSE @]
    /\ permitState' = [permitState EXCEPT ![c] = "committing"]
    /\ UNCHANGED <<execState, execClass, execRev, usageCount,
                   activeReg, nextReg, revokedRegs, aborted, callDigest,
                   callReg, snapClass, snapRev, inputAuthRev, inputAuthClass,
                   heldTokens, outSnapClass, outSnapRev, outputAuthRev,
                   outputPrompts, ghostVars>>

\* Step 3b: PermitCommit atomic commitIfCurrent when revision matches.
PermitCommit(c) ==
    /\ pc[c] = "committing"
    /\ IF aborted[c] \/ execState # "open" THEN
          /\ pc' = [pc EXCEPT ![c] = "rejected"]
          /\ permitState' = [permitState EXCEPT ![c] = "committing"]
          /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs, aborted,
                         callDigest, callReg, snapClass, snapRev, inputAuthRev,
                         inputAuthClass, inputPrompts, heldTokens, outSnapClass,
                         outSnapRev, outputAuthRev, outputPrompts, ghostVars>>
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
                               aborted, callDigest, callReg, snapClass, snapRev,
                               inputAuthRev, inputAuthClass, inputPrompts,
                               heldTokens, outSnapClass, outSnapRev,
                               outputAuthRev, outputPrompts, ghostVars>>
             ELSE
                \* Atomic commitIfCurrent succeeds: journal -> dispatched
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
                               callDigest, callReg, snapClass, snapRev,
                               inputAuthRev, inputAuthClass, inputPrompts,
                               heldTokens, outSnapClass, outSnapRev,
                               outputAuthRev, outputPrompts, deliveredTo,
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
                         revokedRegs, aborted, callDigest, callReg, snapClass,
                         snapRev, inputAuthRev, inputAuthClass, inputPrompts,
                         permitState, outSnapClass, outSnapRev, outputAuthRev,
                         outputPrompts, ghostVars>>
       ELSE
          /\ journal' = [journal EXCEPT !.phase = "output-pending", !.hasOutput = FALSE]
          /\ usageCount' = usageCount + 1
          /\ heldTokens' = [heldTokens EXCEPT ![c] = TRUE]
          /\ outSnapClass' = [outSnapClass EXCEPT ![c] = execClass]
          /\ outSnapRev' = [outSnapRev EXCEPT ![c] = execRev]
          /\ pc' = [pc EXCEPT ![c] = "output_auth"]
          /\ UNCHANGED <<execState, execClass, execRev, activeReg, nextReg,
                         revokedRegs, aborted, callDigest, callReg, snapClass,
                         snapRev, inputAuthRev, inputAuthClass, inputPrompts,
                         permitState, outputAuthRev, outputPrompts, ghostVars>>

\* Step 4b: Provider fails after dispatch commit -> journal = failed, no leak.
ProviderFail(c) ==
    /\ pc[c] = "dispatched"
    /\ permitState[c] = "dispatched"
    /\ journal' = [journal EXCEPT !.phase = "failed", !.hasOutput = FALSE]
    /\ usageCount' = usageCount + 1
    /\ heldTokens' = [heldTokens EXCEPT ![c] = FALSE]
    /\ pc' = [pc EXCEPT ![c] = "rejected"]
    /\ UNCHANGED <<execState, execClass, execRev, activeReg, nextReg,
                   revokedRegs, aborted, callDigest, callReg, snapClass,
                   snapRev, inputAuthRev, inputAuthClass, inputPrompts,
                   permitState, outSnapClass, outSnapRev, outputAuthRev,
                   outputPrompts, ghostVars>>

\* Step 5: OutputScanAndAuth + observe() loop.
OutputAuthAllow(c) ==
    /\ pc[c] = "output_auth"
    /\ IF execState # "open" THEN
          \* Fails leaving journal in output-pending (indeterminate on retry)
          /\ heldTokens' = [heldTokens EXCEPT ![c] = FALSE]
          /\ pc' = [pc EXCEPT ![c] = "rejected"]
          /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs, aborted,
                         callDigest, callReg, snapClass, snapRev, inputAuthRev,
                         inputAuthClass, inputPrompts, permitState,
                         outSnapClass, outSnapRev, outputAuthRev, outputPrompts,
                         ghostVars>>
       ELSE IF execRev # outSnapRev[c] THEN
          \* Observe detected classification moved since snapshot -> retry loop
          /\ outSnapClass' = [outSnapClass EXCEPT ![c] = execClass]
          /\ outSnapRev' = [outSnapRev EXCEPT ![c] = execRev]
          /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs, pc,
                         aborted, callDigest, callReg, snapClass, snapRev,
                         inputAuthRev, inputAuthClass, inputPrompts,
                         permitState, heldTokens, outputAuthRev, outputPrompts,
                         ghostVars>>
       ELSE
          \* Output authorized & provenance observed at outSnapRev
          /\ outputAuthRev' = [outputAuthRev EXCEPT ![c] = outSnapRev[c]]
          /\ pc' = [pc EXCEPT ![c] = "output_committing"]
          /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs, aborted,
                         callDigest, callReg, snapClass, snapRev, inputAuthRev,
                         inputAuthClass, inputPrompts, permitState, heldTokens,
                         outSnapClass, outSnapRev, outputPrompts, ghostVars>>

OutputAuthDeny(c) ==
    /\ pc[c] = "output_auth"
    /\ execState = "open"
    /\ journal' = [journal EXCEPT
          !.phase = "denied",
          !.deniedStage = "model_output",
          !.hasOutput = FALSE]
    /\ heldTokens' = [heldTokens EXCEPT ![c] = FALSE]
    /\ outputPrompts' = [outputPrompts EXCEPT ![c] = IF @ = 0 THEN 1 ELSE @]
    /\ pc' = [pc EXCEPT ![c] = "rejected"]
    /\ UNCHANGED <<execState, execClass, execRev, usageCount, activeReg,
                   nextReg, revokedRegs, aborted, callDigest, callReg,
                   snapClass, snapRev, inputAuthRev, inputAuthClass,
                   inputPrompts, permitState, outSnapClass, outSnapRev,
                   outputAuthRev, ghostVars>>

\* Step 6: OutputReleaseCommit — commitIfCurrent(outputAuthRev[c]).
\* Models model-gateway.ts lines 1085-1135: checks #releaseBlockReason,
\* writes phase="released", then moves to "release_saved" where post-save
\* abort/revocation check (#releaseBlockReason / #failReleasedOutput) runs.
OutputReleaseCommit(c) ==
    /\ pc[c] = "output_committing"
    /\ IF execState # "open" THEN
          /\ heldTokens' = [heldTokens EXCEPT ![c] = FALSE]
          /\ pc' = [pc EXCEPT ![c] = "rejected"]
          /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs, aborted,
                         callDigest, callReg, snapClass, snapRev, inputAuthRev,
                         inputAuthClass, inputPrompts, permitState,
                         outSnapClass, outSnapRev, outputAuthRev, outputPrompts,
                         ghostVars>>
       ELSE IF execRev # outputAuthRev[c] THEN
          \* Stale revision at commitIfCurrent -> re-enter output_auth loop
          /\ outSnapClass' = [outSnapClass EXCEPT ![c] = execClass]
          /\ outSnapRev' = [outSnapRev EXCEPT ![c] = execRev]
          /\ pc' = [pc EXCEPT ![c] = "output_auth"]
          /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs, aborted,
                         callDigest, callReg, snapClass, snapRev, inputAuthRev,
                         inputAuthClass, inputPrompts, permitState, heldTokens,
                         outputAuthRev, outputPrompts, ghostVars>>
       ELSE IF IsReleaseBlocked(c) THEN
          \* Blocked before saving released -> mark failed, drop held tokens
          /\ journal' = [journal EXCEPT !.phase = "failed", !.hasOutput = FALSE]
          /\ heldTokens' = [heldTokens EXCEPT ![c] = FALSE]
          /\ pc' = [pc EXCEPT ![c] = "rejected"]
          /\ UNCHANGED <<execState, execClass, execRev, usageCount, activeReg,
                         nextReg, revokedRegs, aborted, callDigest, callReg,
                         snapClass, snapRev, inputAuthRev, inputAuthClass,
                         inputPrompts, permitState, outSnapClass, outSnapRev,
                         outputAuthRev, outputPrompts, ghostVars>>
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
                         snapClass, snapRev, inputAuthRev, inputAuthClass,
                         inputPrompts, permitState, heldTokens, outSnapClass,
                         outSnapRev, outputAuthRev, outputPrompts,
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
                         callDigest, callReg, snapClass, snapRev, inputAuthRev,
                         inputAuthClass, inputPrompts, permitState,
                         outSnapClass, outSnapRev, outputAuthRev, outputPrompts,
                         ghostVars>>
       ELSE
          /\ deliveredTo' = [deliveredTo EXCEPT ![c] = TRUE]
          /\ pc' = [pc EXCEPT ![c] = "delivered"]
          /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs, aborted,
                         callDigest, callReg, snapClass, snapRev, inputAuthRev,
                         inputAuthClass, inputPrompts, permitState, heldTokens,
                         outSnapClass, outSnapRev, outputAuthRev, outputPrompts,
                         providerCalls, everReleased, dispatchWasAuth, crashes>>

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
                   snapClass, snapRev, inputAuthRev, inputAuthClass,
                   inputPrompts, permitState, heldTokens, outSnapClass,
                   outSnapRev, outputAuthRev, outputPrompts, ghostVars>>

RegisterProvider ==
    /\ activeReg = 0
    /\ nextReg <= MaxReg
    /\ activeReg' = nextReg
    /\ nextReg' = nextReg + 1
    /\ UNCHANGED <<durableVars, revokedRegs, pc, aborted, callDigest, callReg,
                   snapClass, snapRev, inputAuthRev, inputAuthClass,
                   inputPrompts, permitState, heldTokens, outSnapClass,
                   outSnapRev, outputAuthRev, outputPrompts, ghostVars>>

AbortCaller(c) ==
    /\ pc[c] \in {"prepared", "committing", "dispatched", "output_auth",
                  "output_committing", "release_saved"}
    /\ ~aborted[c]
    /\ aborted' = [aborted EXCEPT ![c] = TRUE]
    /\ UNCHANGED <<durableVars, activeReg, nextReg, revokedRegs, pc,
                   callDigest, callReg, snapClass, snapRev, inputAuthRev,
                   inputAuthClass, inputPrompts, permitState, heldTokens,
                   outSnapClass, outSnapRev, outputAuthRev, outputPrompts,
                   ghostVars>>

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
    /\ snapClass' = [c \in Callers |-> 1]
    /\ snapRev' = [c \in Callers |-> 1]
    /\ inputAuthRev' = [c \in Callers |-> 0]
    /\ inputAuthClass' = [c \in Callers |-> 0]
    /\ inputPrompts' = [c \in Callers |-> 0]
    /\ permitState' = [c \in Callers |-> "none"]
    /\ heldTokens' = [c \in Callers |-> FALSE]
    /\ outSnapClass' = [c \in Callers |-> 1]
    /\ outSnapRev' = [c \in Callers |-> 1]
    /\ outputAuthRev' = [c \in Callers |-> 0]
    /\ outputPrompts' = [c \in Callers |-> 0]
    /\ UNCHANGED <<durableVars, providerCalls, deliveredTo, everReleased, dispatchWasAuth>>

Next ==
    \/ \E c \in Callers, d \in Digests : StartCall(c, d)
    \/ \E c \in Callers :
          \/ InputAuthAllow(c)
          \/ InputAuthDeny(c)
          \/ PermitReauthorizeAllow(c)
          \/ PermitReauthorizeDeny(c)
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
    /\ permitState \in [Callers -> PermitStates]
    /\ heldTokens \in [Callers -> BOOLEAN]
    /\ providerCalls \in Nat

\* 1. At most one provider execution per (executionId, operationKey).
SingleProviderExecution ==
    providerCalls <= 1

\* 2. Usage is recorded at most once per operation.
UsageRecordedAtMostOnce ==
    usageCount <= 1

\* 3. Every committed dispatch matched an authorization at the exact revision.
NoUnauthorizedEgress ==
    journal.phase \in {"dispatched", "output-pending", "released"} =>
        dispatchWasAuth

\* 4. Raw model output never leaks before durable release, nor on denial.
NoRawOutputLeak ==
    /\ (journal.phase = "denied" => ~journal.hasOutput /\ \A c \in Callers : ~deliveredTo[c])
    /\ (journal.phase \in {"none", "prepared", "dispatched", "output-pending"} =>
          ~journal.hasOutput /\ \A c \in Callers : ~deliveredTo[c])

\* 5. At most one interactive prompt per stage per caller.
AtMostOnePromptPerStage ==
    \A c \in Callers : inputPrompts[c] <= 1 /\ outputPrompts[c] <= 1

\* 6. Once durable journal reaches "released", it stays terminal ("released")
\*    and never rolls back to "failed" (which would split replay vs caller).
ReleasedIsTerminal ==
    everReleased => journal.phase = "released"

\* 7. Execution classification and revision are monotonic (action property).
MonotonicSecurity ==
    [][execClass' >= execClass /\ execRev' >= execRev]_vars

=============================================================================
