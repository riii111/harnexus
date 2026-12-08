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

These commands take a JSON object on stdin. Except for `bind`, they need a
compatible bridge with its call socket enabled; there is no fallback to a plain
send. Mint the event ID once **at the source** and carry the generation from
the original assignment or discovery, not from a later registration.

| Command             | Who runs it                     | Fields                                                                                                    |
| ------------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `autonomy bind`     | parent                          | `generation, sourceThreadId`; permits evidence from that source, not child creation                       |
| `autonomy event`    | bound worker or observer thread | `threadId` (the parent), `generation, eventId, prompt`                                                    |
| `autonomy delegate` | parent                          | `generation, eventId, arguments` (normal `create_thread` arguments, including model/effort when required) |
| `autonomy continue` | parent                          | `threadId` (a successfully created child), `generation, eventId, prompt`, optional `model, thinking`      |

A child created by the parent can request its own reviewer under the same
grant. Each call adds `parentThreadId` (the registered parent) and carries the
parent's original `generation`:

| Command             | Who runs it | Additional fields                                                                            |
| ------------------- | ----------- | -------------------------------------------------------------------------------------------- |
| `autonomy delegate` | worker      | `parentThreadId`, `eventId`, `arguments`                                                     |
| `autonomy continue` | worker      | `parentThreadId`, `threadId` (its reviewer), `eventId`, `prompt`; optional `model, thinking` |
| `autonomy event`    | reviewer    | `parentThreadId`, `threadId` (the worker that created it), `eventId`, `prompt`               |

A reviewer reports only to the worker that created it, and only that worker can
continue it. The caller carries the fixed review target in the assignment and
checks the result against it. An observer-only binding grants none of these
calls.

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

### Acknowledge a completed child result

A delegated worker or reviewer can add `completedResult: true` to its final
`autonomy event`; interim questions and blockers go as ordinary events. When
the bridge can identify the child's exact running turn, it adds the flag to the
delivered envelope. A bridge without this support still delivers the event,
without the flag.

After accepting that result, its direct receiver passes
`{threadId,generation,sourceThreadId,eventId}` from the envelope to
`harnexus autonomy acknowledge`, which tries to clear the child's sidebar
unread mark. The mark is cleared only when the recorded turn finished
successfully and is the latest turn, with only its original delegated input.
Earlier unread turns are cleared with it when each is a completed result of the
same delegation; otherwise nothing is cleared. Manual unread marks, unrelated
results, a stopped grant and an unsupported app keep their marks.

- A bridge restart keeps the marks but no longer clears a result whose live
  turn it does not know.
- An older connection or a separately updated Desktop cache gives no ordering
  guarantee, and the bridge never writes the Desktop cache.
- An unknown update outcome is not a reason to retry.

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

## Observer inbox

A scheduled or sandboxed observer usually cannot connect to the call socket.
The observer inbox is a separate entry for it, off by default and switched on
once per state folder:

```sh
harnexus observer enable   # kept for later starts; quit the app and reopen it
harnexus observer status   # {enabled, inbox}
harnexus observer probe    # run from the observer itself
harnexus observer disable  # a running bridge refuses requests at once
```

An observer needs to read the state folder and write the temporary folder; a
sandbox that allows no write cannot use the inbox. It creates no thread and
sends no message. `probe` exits 0 when a running bridge answered. Otherwise its
JSON names the failed `step` (`beacon`: no bridge has opened an inbox; `write`:
the request could not be left; `answer`: no bridge answered in time) and the
error `code`.
