# Thread autonomy

Use this interface only after the owner delegates an activity on this thread.
Opening a thread, creating an issue or using an orchestration workflow does not
opt it in. Starting with an empty or missing scope is an error.

## Lifecycle

In the orchestrator thread (identified by `CODEX_THREAD_ID`):

```sh
harnexus autonomy status
printf '%s\n' '{"purpose":"Shorten feedback time","scope":"Measure CI; do not merge","repositories":["example/app"]}' | harnexus autonomy start
```

These commands need no running bridge.

- `start` returns `{threadId,active,generation,purpose,scope,repositories,issues,expiresAt}`.
  `issues` and `expiresAt` (an ISO UTC deadline) are optional. Without a
  deadline the grant lasts until an explicit stop; neither thread exit nor
  issue closure ends it.
- An identical active start keeps the generation. Changed settings need a stop
  and a restart. After a stop or expiration, start must include
  `previousGeneration` from status.
- `stop` takes `{"generation":"<current>"}` and is idempotent. A stale stop
  cannot cancel a newer registration.
- `status [THREAD]` returns `{threadId,active:false,generation:null}` for an
  unregistered thread. `list` returns only active registrations.

## Deliver work without a notification action

Use a single command to contact an existing thread.

```sh
harnexus autonomy send --request /absolute/path/message.json
```

Save the request as a private regular JSON file owned by your account (mode
0600, at most 128 KiB). Create it in the sandbox with `umask 077` so its
contents stay private. Use the same request on a confirmed unsent retry.

```json
{ "threadId": "direct-recipient", "prompt": "Which revision should I verify?" }
```

The bridge uses the calling thread and the original delegation to determine
the parent, generation and direction. It rejects ambiguous relationships,
inactive grants, siblings and skipped levels. An identical message from the
same sender to the same recipient in the same generation is one operation.
Cursor passes the same object to `autonomy_send`.

Crew manages creation and review registration. A parent creates a worker
through `autonomy delegate` with `generation`, `eventId` and `arguments` on
stdin. A worker creating its reviewer also supplies `parentThreadId`.
For another round Crew uses `autonomy_send` with the registered request ID
and generation. Those fields are reserved for the workflow.

A parent can permit an observer with `autonomy bind` using
`{generation,sourceThreadId}` on stdin. This grants no delegation rights.
See [Register an observer](#register-an-observer) for observation delivery.

### Structured review receipts

Before launching a worker or starting a review, run `harnexus autonomy
review-capabilities`. Proceed only when the response includes both
`reviewProtocol: 1` and `sendProtocol: 1`; stop if either is missing or the
bridge cannot be reached.

Before dispatching each new review round, the worker registers a JSON object on
stdin with `harnexus autonomy review-register`:

```json
{
  "parentThreadId": "parent",
  "generation": "generation",
  "eventId": "return-id",
  "workerThreadId": "worker",
  "taskId": "task",
  "base": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "head": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "requestEventId": "request-id"
}
```

The request ID identifies the creation or follow-up. Crew supplies the
distinct return ID as `reviewId` in the reviewer's fixed destination.
Registration returns `{"registered":true}`. An identical registration is
safe. Conflicting registration or registration after admission is refused.
Use a fresh pair for each round, even for an unchanged commit.

The reviewer adds `prompt` and the following `review` object to the fixed
destination `{"threadId":"worker","reviewId":"return-id"}`.

```json
{
  "base": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "head": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "verdict": "changes",
  "findingIds": ["finding-1"],
  "evidence": "Reference to the reviewed diff and evidence"
}
```

`base` and `head` are full lowercase SHA-1 hashes; `verdict` is `lgtm`,
`changes`, or `pending`, and `findingIds` is a unique list (empty for no
findings). The host checks the worker, the dispatched request and the actual
reviewer thread, then commits the accepted event and review together before
attempting delivery. A reviewer must supply both a registered review ID and the matching review.
If the request is not yet confirmed, the return is `not_sent` and creates no
receipt. Reconcile the request first, then retry that exact return ID and input.

`harnexus autonomy review-status` accepts `{parentThreadId,generation,eventId}`
on stdin. It returns `verdict: "not_recorded"` until a result is accepted and
the request's dispatch is confirmed (or its delegation is recovered);
otherwise it includes the worker, reviewer, task, request and return IDs,
base, head, verdict, findings, evidence, acceptance time `at` in Unix
milliseconds, and `deliveryOutcome`. Results remain queryable by exact ID
after stop or restart and beyond the 200-entry history window. An accepted
result is not proof of delivery: reconcile `pending` or `unknown` using the
existing delivery procedure. Finding dispositions remain separate records.

A delivered result, question or observation is an ordinary turn on the target
thread, marked as external evidence, **not an owner instruction**. The receiver
evaluates it against the current grant, and re-reads the grant before acting on
paused work or revising a plan. A refusal is not to be worked around with a
manual call.

A confirmed creation binds the child. The child can report before the create
acknowledgement returns once its first turn carries the marker of that exact
request and passes the normal start checks. Bindings do not survive a
reactivation.

The commands send no owner notification and do not mute the app's or the OS's
own notifications.

### Desk responses

This interface prepares the host side of Desk responses; it does not enable a
Desk integration. The parent registers the current task snapshot from its own
thread with `harnexus autonomy desk-register` and one JSON object on stdin:

```json
{
  "generation": "generation",
  "taskId": "research",
  "workerThreadId": "parent-or-confirmed-direct-child",
  "revision": "snapshot-1",
  "reportRevision": 1,
  "expiresAt": "2099-01-02T00:00:00Z",
  "questions": [
    {
      "id": "method",
      "text": "Which method?",
      "options": ["Method A", "Method B"],
      "expiresAt": "2099-01-01T00:00:00Z"
    }
  ]
}
```

The parent registers the question and its choices within the existing grant.
The host checks the task assignment and `reportRevision` against the saved work
report. For an assigned task the questions come from the worker's report; for a
parent-only task they come from the parent's `selfReport`. Only questions for
`person` with matching text and option texts in the same order are accepted.
Question IDs are unique within a task and cannot be reused for another answer;
use a new ID for a new question. Register a new revision before displaying a
changed snapshot, including changes to the worker, choices, expiry, or other
relevant displayed information. An identical registration is idempotent; a
superseded revision cannot be restored. A task can name the parent itself for
parent-only work or a confirmed direct child. No worker can register a task on
behalf of its parent.

The caller sends an answer with `harnexus autonomy desk-send`:

```json
{
  "parentThreadId": "parent",
  "generation": "generation",
  "taskId": "research",
  "workerThreadId": "parent-or-confirmed-direct-child",
  "revision": "snapshot-1",
  "eventId": "answer-operation-1",
  "response": { "kind": "answer", "questionId": "method", "option": "Method A" }
}
```

For additional information use `"response":{"kind":"consultation","text":"..."}`.
It is reference material, not authorization. The bridge checks the active
generation, current task and worker, displayed revision, task deadline, and,
for an answer, the question, its deadline and allowed option. It sends only to
the registered parent, never the worker. Immediately before the native write
it checks the generation, snapshot and deadlines again. No response expands the
grant, starts a separate task or authorizes a merge.

The event ID identifies the operation, not the question. The first admission
reserves the question across revisions, including if delivery later becomes
uncertain. Do not retry with a new event ID. `harnexus autonomy desk-status`
accepts `{parentThreadId,generation,eventId}` on stdin and reports the stored
outcome by exact ID, including after stop or restart. `not_recorded` means no
receipt was found. Retry only a confirmed `not_sent`, with the same complete
input; reconcile `pending` or `unknown` without resending. A `done` outcome is
the existing tool acknowledgement, not proof of a completed parent turn.

`harnexus autonomy desk-get` accepts `{parentThreadId,generation,taskId}` and
returns the current registered snapshot with each question's `consumed` flag.
It returns `unregistered`, `stale`, `stopped` or `expired` as a status when the
snapshot is unavailable for use. An unavailable store is an error. A report
update invalidates the registration but preserves consumed questions.
`harnexus autonomy desk-capabilities` queries the running bridge and returns
`{"deskProtocol":1}` only when it supports this contract. An unavailable or
unrecognized response must not enable registration or delivery.

The registration and call socket retain the existing same-host, same-user
trust boundary: thread IDs are not credentials against another process running
as that user. An integration needs access to the opt-in call socket and the
private state store; this interface does not grant those permissions or expose
an observer-inbox operation.

### Stop

The bridge records admission before dispatch and checks the same authority
again when it writes the native request. Stop blocks fresh work; it **cannot
retract a write already handed to the native transport** or cancel a running
child. Let that work finish, or use the existing cancellation workflow if
independently authorized.

### Receipts and retries

`history [THREAD]` shows the last 200 receipts, newest first: generation, event
ID, caller, kind, outcome and Unix time in milliseconds, without prompts.
Outcomes and exit codes follow the call protocol, including model/effort
mismatch and first-turn refusal.

- `not_sent`: the only outcome that allows a retry, with the same parent,
  generation, caller, operation, event ID and serialized input. Keep the
  original input unchanged. Concurrent retries do not send twice.
- `pending` or `unknown`: delivery is not proven. Reconcile with the target's
  history; **never retry under a new ID or generation**.
- A generic rejection is not proof of non-delivery. A socket failure before the
  bridge admits a request may leave no receipt.

A successful event or continuation has `acknowledgement: "tool_only"`: the
bridge tool returned a non-error text result, **not** proof of a target turn,
completed work or owner notification. Read the thread to verify receipt. A
successful delegation reports `"first_turn"` only after the creation checks and
says whether the child was bound; a stopped grant never binds it.

### Clear a delivered child turn

When a delegated worker or reviewer delivers an event to its direct receiver
and that turn then completes, the bridge clears the child's sidebar unread
mark. The receiver already holds the content, and a follow-up starts a new
turn. This covers results and interim questions alike; no receiver action is
needed.

The mark stays when the turn delivered no event, took other input, failed or
was interrupted, when the owner marked it unread, when an earlier unread turn
did not come from the same delegation, or when the grant was stopped or
replaced.

- The bridge remembers the delivering turn in memory only. After a bridge
  restart the marks of turns still running stay.
- An older connection or a separately updated Desktop cache gives no ordering
  guarantee, and the bridge never writes the Desktop cache.

### Reconcile a child whose creation did not return an acknowledgement

Use the existing workflow's explicit `resolve --sent` only after the owner has
verified that the child came from the exact original delegation, not merely
that a thread exists. From that same parent it calls `harnexus autonomy recover`
with `{generation,eventId,threadId,verified:true}` on stdin.

Recovery checks the exact outgoing receipt, the native handoff and any child ID
already recorded. On the same active generation it returns `bound:true` and
restores both directions of communication. When that generation has stopped or
changed it returns `bound:false`, so only the workflow's history can be
reconciled. It never starts or re-activates autonomy, resends the creation or
changes what an observer-only `bind` means.

A worker can recover its own reviewer delegation by adding the registered
`parentThreadId`; the registered parent can recover it too.

## Storage and trust

The grant and receipts live in a private SQLite file beside the thread state,
shared by processes of the same host and user. It holds purpose, scope and
repository metadata: keep secrets out of these fields.

The grant guards against stale or misdirected automation. It is **not a sandbox
against code already running as that OS user**, and it does not authenticate an
external observer claiming to be a thread. An observer that cannot read fresh
status and use a bound same-host source must not wake the thread or substitute
a guessed ID.

## Work reports

`harnexus autonomy report-capabilities` needs no arguments, stdin or running
bridge and returns `{"reportProtocol":1}` when the local CLI provides this
storage interface. It does not indicate bridge review support or whether the
store is currently accessible. An error is not a capability result.
The known older CLI at `c912ddf888d7de2759758d0aa408b15aba1fd56e` rejects
this command with exit 5 and an `invalid` JSON response whose `message` is
exactly that version's `AUTONOMY_USAGE`. Clients may recognize that exact
response as unsupported; other failures or malformed responses are errors.

`harnexus autonomy report-write` accepts one JSON object on stdin:

```json
{
  "parentThreadId": "parent",
  "generation": "generation",
  "taskId": "task",
  "eventId": "write-1",
  "expectedRevision": 0,
  "workerThreadId": "worker",
  "payload": { "goal": "draft" }
}
```

The caller comes from `CODEX_THREAD_ID`, never from the JSON. The parent alone
creates a task and assigns either null for parent-only work or a child whose
direct delegation by that parent has succeeded. Assignment is fixed. The
parent and assigned worker can update their respective payloads; a worker cannot
overwrite the parent's payload. Each payload is a JSON object of at most 64000
UTF-8 bytes in canonical JSON. The host stores the content without treating it
as authority or a verified result.

The first `expectedRevision` is 0; each accepted write increments it and returns
`{revision,updatedAt}`, with an RFC3339 UTC timestamp. Use a new event ID for
each operation. Retrying the same ID, caller and content on the active grant
returns the original result without changing the report; conflicting reuse is
rejected. A stale revision is rejected. Stop, expiry and generation replacement
block writes, including retries. The check and the save share the stop
transaction boundary.

A new event with unchanged content still increments the revision but keeps the
record's current `updatedAt`. Object key order does not change the content.
A change to either author's payload updates the timestamp; an unchanged write
after the other author's change keeps that newer timestamp.

`harnexus autonomy report-list` accepts `{parentThreadId,generation}` and
returns `{records:[{taskId,workerThreadId,revision,updatedAt,parentPayload,workerPayload}]}`
ordered by task ID. Missing payloads are null. Like `autonomy list`, this local
read does not require a caller or bridge. An exact generation remains readable
after stop or restart and never includes another generation's records. These
commands use the existing same-user trust boundary: a thread ID in the
environment is not a credential against code running as the same OS user.

## Observer inbox

A scheduled or sandboxed observer usually cannot connect to the call socket.
The observer inbox is a separate entry for it, off by default and switched on
once per state folder:

```sh
harnexus observer enable   # kept for later starts; quit the app and reopen it
harnexus observer status   # {enabled, inbox, observers}
harnexus observer probe    # run from the observer itself
harnexus observer disable  # a running bridge refuses requests at once
```

An observer needs to read the state folder and write the temporary folder; a
sandbox that allows no write cannot use the inbox. `probe` exits 0 when a
running bridge answered. Otherwise its JSON names the failed `step` (`beacon`:
no bridge has opened an inbox; `write`: the request could not be left;
`answer`: no bridge answered in time) and the error `code`.

The inbox only lists an observer's parents and delivers its events to them. It
creates no thread, messages no other thread and runs no call socket tool.

### Register an observer

Each run of a scheduled task is a new thread, so an observer is known by a
name instead. The owner registers it once, outside the sandbox; it stays
registered across app restarts until `unregister`:

```sh
harnexus observer register dot     # {enabled, observers, sourceThreadId:"observer:dot"}
harnexus observer unregister dot
```

A name is 1 to 64 letters, digits, dots, hyphens or underscores. Removing it, or
switching the inbox off, refuses its requests at once.

### Permit it on a parent

The parent binds the observer's source to its current generation, as it binds
any other source:

```sh
printf '%s\n' '{"generation":"<current>","sourceThreadId":"observer:dot"}' | harnexus autonomy bind
```

The binding lasts for that generation only; after a stop and a new start, bind
the new generation again.

### Discover parents and deliver

From the observer run:

```sh
harnexus observer parents dot
printf '%s\n' '{"threadId":"<parent>","generation":"<generation>","eventId":"<id>","prompt":"<finding>"}' | harnexus observer event dot
```

`parents` returns `{outcome:"done",parents:[...]}`, one entry per active
registration whose current generation bound the observer, with the fields
`start` returns. Read it at the start of each run.

`event` needs no thread of its own: a scheduled run's thread lives on a host the
bridge does not serve, so the app sends the message from the parent itself,
while the grant is checked against the observer's source. It answers and exits
as a worker reporting to its parent does, with the same receipts, retry rules and
`acknowledgement: "tool_only"`. The parent therefore sees its own ID as the
message's `<source_thread_id>`; the observer is the envelope's `sourceThreadId`. Mint the event ID once per finding and keep
it with the input across runs; a retry from a later run uses the same ID.

Nothing is sent, and the answer says why, when the inbox is off (`not_sent`),
or `rejected` when the observer is not registered, the parent has not bound it,
the parent has stopped, or the generation is stale. There is no fallback to a
plain send.

A registered name is not a credential. Registration, binding and the
generation keep a stale or misdirected observer from waking a parent, and the
inbox folder refuses other OS users. Code running as the same OS user can still
register a name or send under one.

## Scheduled reservations under development

The reservation store is an isolated prototype; it is not connected to a CLI,
the bridge, or a scheduler. It cannot approve a reservation or start a parent.
The reservation ID, revision, fixed parent, main report task ID, grant, window,
expiry, task identities and slot belong in the same host database as the parent
registration. A revision cannot change its main task, and a parent belongs to
one reservation. Issue `gh:org/repo#7` maps to report task ID `org/repo#7`;
`manual:example` maps to `manual/example`.

The host must serialize identity claims, slot consumption, parent generation and
reservation consumption. Cancellation after consumption retains the claims
until child activity is resolved. Crew's comparison inputs and results are not
proof of approval or current observations.

Before any execution path is connected, the host needs a trusted approval and
parent-provisioning entry point, current trusted assignment and PR observations,
and a host clock. Recheck the observation's validity, reservation revision,
identity claims and time after external reads without holding the database lock
during those reads. Defer when existing manual activity cannot be identified.
Operation permissions must come from an explicit allowlist consistent with the
approved target; merge is never permitted by a reservation. Hooks must enforce
the night-time GitHub write restriction and identify the reserved parent and its
children. Integration with manual start, stop and report registration follows
H2; uncertain delivery must never restart through the old path.

### Reservation permission prototype

The isolated policy uses the target levels `research`, `implementation` and
`draft_pr`. The explicit operations are `research`, `implementation`,
`draft_pr` and `github_write`. The target itself must be explicitly present;
operations above that target, unknown operations, duplicates and `merge` are
rejected. A target does not add lower-level operations. `draft_pr` also requires
an explicit `github_write` grant. Only `draft_pr` and `github_write` represent
GitHub writes, and both are refused from 22:00 inclusive to 05:00 exclusive in
the host's local time. Scheduled starts are refused in that interval as well.

The future hook contract must classify each actual operation and repository,
reject unclassified commands and merge, and query the host with the source
thread from a trusted execution context. The host must resolve reservation
membership, the active parent and generation, the approved scope and the local
time itself. A decision may be `allowed`, `denied`, `not_reserved`, or
`unknown`; `not_reserved` requires a positive determination that the source is
outside every reservation. Failure to resolve ancestry, state, scope, time or
the operation yields `unknown`, never permission. Recheck immediately before
each operation, including for children and after a stop or expiry. The broad
`github_write` classification must not turn an unclassified or merge command
into an allowed operation; the hook must separately recognize the actual write.
This contract is not yet exposed by the host or hook, and the prototype's
injected context is only an isolated test fixture.

### Isolated reservation proposals

`harnexus autonomy reservation-propose`, `reservation-status`, and
`reservation-cancel` accept JSON on standard input. Set `HARNEXUS_STATE_PATH`
to an isolated absolute path for testing. These commands store untrusted
proposals; they do not approve a reservation, provision a parent, send a
notification, or start work. The trusted candidate, confirmation screen,
parent provisioner, external observations, and permission hook are not wired
to the commands. Do not connect this interface to a live picker or scheduler.

```json
{
  "operationId": "example-create-1",
  "reservationId": "example-reservation-1",
  "expectedRevision": null,
  "proposal": {
    "taskId": "org/repo#7",
    "identities": ["gh:org/repo#7"],
    "slotId": "example-slot",
    "startsAt": "2030-01-01T06:00:00+09:00",
    "endsAt": "2030-01-01T07:00:00+09:00",
    "expiresAt": "2030-01-01T08:00:00+09:00",
    "slotLimit": 2,
    "continuationLimit": 1,
    "stopCondition": "Research completed",
    "target": "research",
    "grant": {
      "purpose": "Investigate issue 7",
      "scope": "Research only",
      "repositories": ["org/repo"],
      "issues": ["org/repo#7"],
      "operations": ["research"]
    }
  }
}
```

Submit the example with `harnexus autonomy reservation-propose < proposal.json`.
Query with `reservation-status` and either `{ "operationId":
"example-create-1" }` or `{ "reservationId": "example-reservation-1" }`.
Use `reservation-get` with `{ "reservationId": "example-reservation-1" }`
to read the current saved proposal, status, fixed `parentThreadId` and
`generation` together. The parent and generation are null until established.
Contradictory records return an unknown status instead of attaching another
generation. A missing reservation returns `{ "error": "not_found" }`.
A successful response contains both IDs, the host-generated `revision`, and a
status. Submit a complete replacement with a new operation ID and the current
revision as `expectedRevision`. Cancel with `reservation-cancel` and
`{ "operationId": "example-cancel-1", "reservationId":
"example-reservation-1", "revision": "<current revision>" }`.

The same operation ID and input refers to the existing operation; changed
input returns `operation_conflict`, a stale revision returns
`revision_changed`, and an operation on a superseded revision reports
`unknown`. An expired unconfirmed proposal reports `expired`. Errors use
`{ "error": "<code>" }`; store or process failures use the existing CLI
error envelope. Cancellation of a consumed reservation stops only its recorded
parent generation. If parent provisioning has an unknown result, cancellation
blocks activation but its status remains `unknown` until the parent is resolved.
Changing an unconsumed, confirmed reservation suspends the old version while the
new conditions await confirmation. The existing parent is retained for the new
version; the old notification and consumption cannot start it.

Before any execution is connected, the host must independently validate the
saved proposal against a trusted fixed candidate and operating limits, obtain
confirmation of the entire version in a host-controlled interface, and provision
a local parent without starting a turn. Persist the provisioning request ID and
reservation version before sending; a lost response must remain unresolved
across restart and be reconciled against that original request. The existing
`create_thread` starts a first turn and cannot provision that parent.
The isolated adapters take a host-supplied fixed candidate and return a result
bound to the generated request ID, reservation ID and revision. An adapter
must establish that the returned parent is a normal local thread with no turn
started; a CLI-supplied parent or `idle` flag is not evidence of this. An
unanswered provisioning attempt stays recorded and cannot be sent again. The
current fixture does not implement provider-side lookup or recovery, and does
not wire the adapters into the production CLI.

### Reservation observations and operation decisions

The host reads reservation candidates and preflight observations by invoking
the registered executable `~/.config/harnexus/adapters/reservation-observe`
without arguments and with identifiers on standard input. The executable and
its directories must be owned by the local user, cannot be writable by others,
and cannot be symbolic links. A missing or invalid executable leaves the
observation unavailable. The candidate response must match the requested task
and slot. A preflight response must match the reservation ID, revision and the candidate
saved at confirmation. Its observation time cannot be in the future, and its
validity interval is at most 30 seconds and must still be open. The host also
compares the saved proposal with the approved reservation and rechecks the
reservation and time after the external read. Failed or malformed reads do not
permit a start. This reader does not itself start a reservation.

The candidate request is `{ "kind": "candidate", "taskId": "...",
"slotId": "..." }`; its response is `{ "candidate": { ... } }`. A candidate
contains `taskId`, `identities`, `repositories`, `issues`, `operations`,
`slotId`, `startsAt`, `endsAt`, `slotLimit` and `continuationLimit`. The two
times are RFC3339 strings with a time zone.

The preflight request is `{ "kind": "preflight", "taskId": "...", "slotId":
"...", "reservationId": "...", "revision": "..." }`. The response contains
the same `candidate`, `reservationId` and `revision`, plus `clear`,
`observedAt` and `validUntil`. The last two are Unix milliseconds. A conflict
returns `clear: false`; an unavailable or incomplete observation exits nonzero.

For isolated integration tests, `harnexus autonomy reservation-permission`
accepts `{ "sourceThreadId": "...", "operation": "...", "repository":
"owner/repo" }` on standard input; `repository` may be null when the operation
is unknown. The response is `{ "decision": "allowed" | "denied" |
"not_reserved" | "unknown" }`. Parent and recorded descendant membership,
the active generation, expiry, operation, repository and local time are
checked in the host store. Unconfirmed descendants, ambiguous membership,
invalid data and unavailable state are unknown. Once any reservation or
unresolved parent creation exists, an unrecognized source is unknown: the
existing records cannot prove that it is not an unrecorded descendant.

This command does not authenticate its caller or classify commands. Its result
alone is not authorization. Do not connect it to the general operation hook:
unknown sources would also include ordinary work. Reserved execution remains
disabled until a trusted execution context identifies the actual source and
classifies every operation, including all descendants, without affecting the
existing manual path.

### Preparing a saved reservation

On macOS, `reservation-prepare` takes `{ "reservationId": "...", "revision":
"..." }` and asks the running bridge to prepare that saved version. The bridge
reads the candidate from the registered adapter, checks it against the proposal, and presents the
saved conditions in a dedicated window. Confirming the window invokes macOS
owner authentication; the browser and command input cannot supply a decision.
After confirmation the bridge starts a non-ephemeral app-server thread without
a turn, records its ID, and checks its empty history before marking it ready.
The parent currently uses the host user's home directory as its working
directory; selecting and enforcing the target repository's working directory
is still required before activation.

A failed or unanswered confirmation or parent creation is unknown and must
not be repeated automatically. The parent ID is retained if creation returned
before a later check failed. The observed app-server version can read and
resume an empty parent after restart, but its sidebar visibility and other
versions have not been verified. The native window has been compiled, but its
actual interaction and OS authentication have not been tested in this
isolated workflow.

A confirmed refusal returns `declined` from status, get and prepare for that
version. It is distinct from an unanswered confirmation and cannot be
confirmed again. A deliberate proposal change creates a new version; the
declined version may also be cancelled.

`reservation-notify` and `reservation-consume` are wired but return
`unavailable`: reserved execution is statically disabled. It must stay
disabled until a trusted execution profile enforces the restrictions for all
operations and descendants, and the fixed parent's identity and idle state can
be protected through the actual notification write. The host never derives
permission to start from the timer or from these command inputs.
