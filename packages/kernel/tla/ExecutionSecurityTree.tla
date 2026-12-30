----------------------- MODULE ExecutionSecurityTree -----------------------
(***************************************************************************)
(* Formal TLA+ model of Borg Agent's ExecutionSecurityService:             *)
(*   - Root & child execution bindings (merge_to_parent vs detached)       *)
(*   - Single-use, grantee-scoped ParentExecutionGrants                    *)
(*   - Monotonic classification & revision tracking                        *)
(*   - Atomic child-close merge into parent & idempotent detached import   *)
(*                                                                         *)
(* Source correspondence:                                                  *)
(*   - packages/kernel/src/execution-security.ts                           *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
    RootExec,     \* Single root execution id (e.g. "root")
    ChildExecs,   \* Set of child execution ids (e.g. {"c1", "c2"})
    Owners,       \* Set of plugin owner ids (e.g. {"p1", "p2"})
    GrantIds,     \* Bounded grant ids (e.g. {1, 2})
    MaxClass      \* Highest classification level (1..MaxClass)

ASSUME
    /\ RootExec \notin ChildExecs
    /\ MaxClass \in Nat /\ MaxClass >= 2

Execs == {RootExec} \cup ChildExecs
Outcomes == {"completed", "failed"}
Flows == {"merge_to_parent", "detached"}

Max2(a, b) == IF a >= b THEN a ELSE b

VARIABLES
    exists,        \* [Execs -> BOOLEAN]
    parentOf,      \* [Execs -> Execs \cup {"none"}]
    ownerOf,       \* [Execs -> Owners \cup {"none"}]
    flowOf,        \* [Execs -> Flows \cup {"none"}]
    cls,           \* [Execs -> 1..MaxClass]
    rev,           \* [Execs -> 1..MaxClass]
    lifecycle,     \* [Execs -> {"none", "open", "closed"}]
    outcome,       \* [Execs -> Outcomes \cup {"none"}]
    imported,      \* [Execs -> SUBSET Execs]
    grants,        \* [GrantIds -> [issued: BOOLEAN, parent: Execs \cup {"none"},
                   \*               grantee: Owners \cup {"none"}, used: BOOLEAN]]
    \* Ghost variables for safety invariants
    childForkCls,  \* [Execs -> 0..MaxClass] parent cls when child was bound
    grantUses      \* [GrantIds -> Nat]

vars == <<exists, parentOf, ownerOf, flowOf, cls, rev, lifecycle, outcome,
          imported, grants, childForkCls, grantUses>>

EmptyGrant == [issued |-> FALSE, parent |-> "none", grantee |-> "none", used |-> FALSE]

Init ==
    /\ exists = [e \in Execs |-> e = RootExec]
    /\ parentOf = [e \in Execs |-> "none"]
    /\ ownerOf = [e \in Execs |-> IF e = RootExec THEN CHOOSE o \in Owners : TRUE ELSE "none"]
    /\ flowOf = [e \in Execs |-> IF e = RootExec THEN "detached" ELSE "none"]
    /\ cls = [e \in Execs |-> 1]
    /\ rev = [e \in Execs |-> 1]
    /\ lifecycle = [e \in Execs |-> IF e = RootExec THEN "open" ELSE "none"]
    /\ outcome = [e \in Execs |-> "none"]
    /\ imported = [e \in Execs |-> {}]
    /\ grants = [g \in GrantIds |-> EmptyGrant]
    /\ childForkCls = [e \in Execs |-> 0]
    /\ grantUses = [g \in GrantIds |-> 0]

-----------------------------------------------------------------------------
(* Actions (matching ExecutionSecurityService in execution-security.ts)    *)
-----------------------------------------------------------------------------

\* ExecutionSecurityService.createParentGrant
CreateParentGrant(g, parent, grantee) ==
    /\ ~grants[g].issued
    /\ exists[parent]
    /\ lifecycle[parent] = "open"
    /\ grants' = [grants EXCEPT ![g] = [
          issued  |-> TRUE,
          parent  |-> parent,
          grantee |-> grantee,
          used    |-> FALSE]]
    /\ UNCHANGED <<exists, parentOf, ownerOf, flowOf, cls, rev, lifecycle,
                   outcome, imported, childForkCls, grantUses>>

Fork(c, p, owner, flow) ==
    /\ c \in ChildExecs
    /\ ~exists[c]
    /\ exists[p]
    /\ exists' = [exists EXCEPT ![c] = TRUE]
    /\ parentOf' = [parentOf EXCEPT ![c] = p]
    /\ ownerOf' = [ownerOf EXCEPT ![c] = owner]
    /\ flowOf' = [flowOf EXCEPT ![c] = flow]
    /\ cls' = [cls EXCEPT ![c] = cls[p]]
    /\ rev' = [rev EXCEPT ![c] = 1]
    /\ lifecycle' = [lifecycle EXCEPT ![c] = "open"]
    /\ childForkCls' = [childForkCls EXCEPT ![c] = cls[p]]
    /\ UNCHANGED <<outcome, imported>>

\* ExecutionSecurityService.#bindChild with a live grant
BindChild(c, owner, g, flow) ==
    /\ grants[g].issued
    /\ ~grants[g].used
    /\ grants[g].grantee = owner
    /\ LET p == grants[g].parent IN
       /\ lifecycle[p] = "open"
       /\ Fork(c, p, owner, flow)
    /\ grants' = [grants EXCEPT ![g].used = TRUE]
    /\ grantUses' = [grantUses EXCEPT ![g] = @ + 1]

\* A same-owner detached continuation inherits a snapshot without delegation.
ContinueExecution(c, p) ==
    /\ flowOf[p] = "detached"
    /\ Fork(c, p, ownerOf[p], "detached")
    /\ UNCHANGED <<grants, grantUses>>

\* ExecutionSecurityService.observe
Observe(e, level) ==
    /\ exists[e]
    /\ lifecycle[e] = "open"
    /\ level \in 1..MaxClass
    /\ IF level > cls[e] THEN
          /\ cls' = [cls EXCEPT ![e] = level]
          /\ rev' = [rev EXCEPT ![e] = @ + 1]
          /\ UNCHANGED <<exists, parentOf, ownerOf, flowOf, lifecycle,
                         outcome, imported, grants, childForkCls, grantUses>>
       ELSE
          UNCHANGED vars

\* ExecutionSecurityService.close
Close(e, out) ==
    /\ exists[e]
    /\ out \in Outcomes
    /\ IF lifecycle[e] = "closed" THEN
          \* Idempotent on same outcome; conflicting outcome throws
          /\ outcome[e] = out
          /\ UNCHANGED vars
       ELSE IF parentOf[e] = "none" \/ flowOf[e] = "detached" THEN
          /\ lifecycle' = [lifecycle EXCEPT ![e] = "closed"]
          /\ outcome' = [outcome EXCEPT ![e] = out]
          /\ UNCHANGED <<exists, parentOf, ownerOf, flowOf, cls, rev,
                         imported, grants, childForkCls, grantUses>>
       ELSE
          \* merge_to_parent: atomically closes child and merges into parent
          \* when parent is still open; if parent already closed, closes child
          \* cleanly without mutating the closed parent.
          LET p == parentOf[e]
              parentOpen == lifecycle[p] = "open"
              raises == parentOpen /\ cls[e] > cls[p]
          IN /\ lifecycle' = [lifecycle EXCEPT ![e] = "closed"]
             /\ outcome' = [outcome EXCEPT ![e] = out]
             /\ cls' = [cls EXCEPT ![p] = IF raises THEN cls[e] ELSE cls[p]]
             /\ rev' = [rev EXCEPT ![p] = IF raises THEN @ + 1 ELSE @]
             /\ UNCHANGED <<exists, parentOf, ownerOf, flowOf,
                            imported, grants, childForkCls, grantUses>>

\* ExecutionSecurityService.importDetachedResult
ImportDetached(p, c) ==
    /\ exists[p]
    /\ lifecycle[p] = "open"
    /\ exists[c]
    /\ parentOf[c] = p
    /\ flowOf[c] = "detached"
    /\ lifecycle[c] = "closed"
    /\ IF c \in imported[p] THEN
          UNCHANGED vars
       ELSE
          LET raises == cls[c] > cls[p]
          IN /\ imported' = [imported EXCEPT ![p] = @ \cup {c}]
             /\ cls' = [cls EXCEPT ![p] = IF raises THEN cls[c] ELSE cls[p]]
             /\ rev' = [rev EXCEPT ![p] = IF raises THEN @ + 1 ELSE @]
             /\ UNCHANGED <<exists, parentOf, ownerOf, flowOf, lifecycle,
                            outcome, grants, childForkCls, grantUses>>

Next ==
    \/ \E g \in GrantIds, p \in Execs, o \in Owners : CreateParentGrant(g, p, o)
    \/ \E c \in ChildExecs, o \in Owners, g \in GrantIds, f \in Flows : BindChild(c, o, g, f)
    \/ \E c \in ChildExecs, p \in Execs : ContinueExecution(c, p)
    \/ \E e \in Execs, l \in 1..MaxClass : Observe(e, l)
    \/ \E e \in Execs, out \in Outcomes : Close(e, out)
    \/ \E p \in Execs, c \in ChildExecs : ImportDetached(p, c)

ClosedParentFork ==
    [][\A c \in ChildExecs, p \in Execs :
        (~exists[c] /\ exists'[c] /\ parentOf'[c] = p /\ lifecycle[p] = "closed")
          => (ownerOf'[c] = ownerOf[p] /\ flowOf[p] = "detached" /\ flowOf'[c] = "detached")]_vars

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* Safety invariants & temporal properties                                 *)
-----------------------------------------------------------------------------

TypeOK ==
    /\ exists \in [Execs -> BOOLEAN]
    /\ cls \in [Execs -> 1..MaxClass]
    /\ rev \in [Execs -> 1..MaxClass]
    /\ lifecycle \in [Execs -> {"none", "open", "closed"}]
    /\ outcome \in [Execs -> Outcomes \cup {"none"}]

\* 1. Every parent execution grant is consumed at most once.
SingleUseGrants ==
    \A g \in GrantIds : grantUses[g] <= 1

\* 2. Every child's classification is always at least its parent's classification at fork.
ChildAtLeastForkClassification ==
    \A c \in ChildExecs : exists[c] => cls[c] >= childForkCls[c]

\* 3. Every closed merge_to_parent child whose parent is still open has
\*    merged its classification into its parent.
MergedChildRaisesOpenParent ==
    \A c \in ChildExecs :
        (exists[c] /\ lifecycle[c] = "closed" /\ flowOf[c] = "merge_to_parent" /\ lifecycle[parentOf[c]] = "open")
            => cls[parentOf[c]] >= cls[c]

\* 4. Every imported detached child is closed and merged into its parent.
ImportedDetachedRaisesParent ==
    \A p \in Execs :
        \A c \in imported[p] :
            /\ exists[c]
            /\ lifecycle[c] = "closed"
            /\ flowOf[c] = "detached"
            /\ parentOf[c] = p
            /\ cls[p] >= cls[c]

\* 5. Every open execution (including a merge_to_parent child whose parent
\*    already closed) can always close (never permanently stranded).
OpenExecCanAlwaysClose ==
    \A e \in Execs :
        (exists[e] /\ lifecycle[e] = "open") =>
            ENABLED Close(e, "completed")

\* 6. Monotonic classification & revision, and immutable closed executions.
MonotonicAndImmutable ==
    [][\A e \in Execs :
        /\ (exists[e] => cls'[e] >= cls[e] /\ rev'[e] >= rev[e])
        /\ (lifecycle[e] = "closed" =>
              lifecycle'[e] = "closed" /\
              outcome'[e] = outcome[e] /\
              cls'[e] = cls[e] /\
              rev'[e] = rev[e])]_vars

=============================================================================
