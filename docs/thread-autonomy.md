# Thread autonomy

Use this interface only after the owner delegates an activity on this thread.
Opening a thread, creating an issue or using an orchestration workflow does not
opt it in. Starting an empty or missing scope is an error.

## Lifecycle

In the orchestrator thread (identified by `CODEX_THREAD_ID`):

```sh
harnexus autonomy status
printf '%s\n' '{"purpose":"Shorten feedback time","scope":"Measure CI; do not merge","repositories":["example/app"]}' | harnexus autonomy start
```

`start` returns `{threadId,active,generation,purpose,scope,repositories,issues,expiresAt}`.
`issues` is optional; `expiresAt` is an optional ISO UTC deadline. Otherwise the grant
lasts until explicit stop. Neither thread exit nor issue closure ends it. An
identical active start preserves the generation; changed settings require an
explicit stop and restart. A first registration has no previous generation.
After a stop or expiration, start must include `previousGeneration` from status.
Stop accepts `{"generation":"<current>"}` on stdin and is idempotent. A stale stop
cannot cancel a newer registration. `status [THREAD]` can return
`{threadId,active:false,generation:null}` for an unregistered thread;
`list` returns only active registrations. These commands need no running bridge.

## Deliver work without a notification action

The following commands take a JSON object on stdin. Except for local
`bind`, they require a compatible bridge with its existing private call socket enabled. There is no fallback to a
plain send. Mint the event ID once **at the source** and carry the generation
from the original assignment/discovery, not from a later registration.

| Command             | Who runs it                     | Fields                                                                                                    |
| ------------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `autonomy bind`     | parent                          | `generation, sourceThreadId`; permits evidence from that source, not child creation                       |
| `autonomy event`    | bound worker or observer thread | `threadId` (the parent), `generation, eventId, prompt`                                                    |
| `autonomy delegate` | parent                          | `generation, eventId, arguments` (normal `create_thread` arguments, including model/effort when required) |
| `autonomy continue` | parent                          | `threadId` (a successfully created child), `generation, eventId, prompt`, optional `model, thinking`      |

A child created by the parent can request its own reviewer under the same
grant. Include `parentThreadId` (the registered parent) and its original
`generation` in each call:

| Command             | Who runs it | Additional fields                                                                            |
| ------------------- | ----------- | -------------------------------------------------------------------------------------------- |
| `autonomy delegate` | worker      | `parentThreadId`, `eventId`, `arguments`                                                     |
| `autonomy continue` | worker      | `parentThreadId`, `threadId` (its reviewer), `eventId`, `prompt`; optional `model, thinking` |
| `autonomy event`    | reviewer    | `parentThreadId`, `threadId` (the worker that created it), `eventId`, `prompt`               |

Only a child created by the parent can create a reviewer. A reviewer can report
to the worker that created it, and only that worker can continue the reviewer.
The caller must carry the fixed review target in the assignment and check the
result against that target. An observer-only binding does not grant these calls.

A worker result, question or observation is an ordinary turn on the target
thread, marked as external evidence, **not an owner instruction**. The receiver
evaluates it against the current grant. A confirmed creation automatically
binds the child. When the native first turn carries the marker for this exact
request and passes the normal start checks, the child can report before the
create acknowledgement returns. An unrelated turn from the same parent cannot
claim that marker. Older bindings do not survive reactivation. Re-read the grant
before acting on paused work or revising a plan; do not use a manual call to
work around refusal. No issue, external service, notification emitter or
long-running observation process is required. The commands invoke no explicit
owner notification. The hosting app, its ordinary notifications and model
behavior are independent; this interface does not mute OS/app notifications.

The bridge atomically records admission before dispatch and checks the same
authority again when writing the native request, including after an app-line
buffer or write queue. Stop blocks fresh work; it **cannot retract a write
already handed to the native transport** or cancel a running child. Its
acknowledgement may arrive later. Allow it to finish, or use the existing
explicit cancellation workflow if independently authorized.

`history [THREAD]` shows the last 200 receipts (newest first): generation,
event ID, caller, kind, outcome and Unix timestamp in milliseconds, without
prompts. Inspect original content and turns through existing thread history.
Only a proven `not_sent` receipt allows a retry using the same parent,
generation, caller, operation, event ID and serialized input. Save the original
input unchanged. Retrying marks it pending atomically; concurrent retries do
not create a second send. A generic rejection is not proof of non-delivery.
A `pending` or `unknown` receipt
means delivery is not proven: reconcile with actual target history; **never
retry under a new ID or generation** merely because an acknowledgement was
lost. Socket failures before the bridge admits a request need not leave a receipt.
A successful event or continuation has `acknowledgement: "tool_only"`: the existing bridge tool returned a non-error text result, **not** proof of a target turn, completed work or owner notification. Use the established read-thread route to verify receipt if needed. Successful delegation reports `"first_turn"` only after the existing creation checks and explicitly says whether the child was bound. A stopped grant never binds it again. The same distinction is present in history.
Outcomes and exit codes otherwise follow the existing call protocol, including
model/effort mismatch and first-turn refusal.

### Acknowledge a completed child result

A delegated worker or reviewer can add `completedResult: true` to its final
`autonomy event`. Use the ordinary event for interim questions and blockers.
If the bridge can identify the child’s exact running turn, it adds the flag
to the delivered envelope. A newer CLI still sends the event without the flag
when the bridge does not support acknowledgement.

After checking and accepting that result, its direct receiver can pass
`{threadId,generation,sourceThreadId,eventId}` from the envelope to
`harnexus autonomy acknowledge`. The bridge tries to clear the child's
sidebar unread mark through the native app server's read-state revision.
Acknowledge before stopping the grant, and only after deciding that the
result has been handled. If the result delivery or child's turn is still
finishing, the bridge waits briefly before trying to clear the unread mark.
The recorded result must be the latest successfully
completed turn and have only its original delegated input. An earlier unread
turn may be cleared with it only when the bridge can verify the whole unread
suffix belongs to this delegation (for example, waiting for review before
finishing). It inspects at most 16 turns; missing history, manual input or
unread marks, unrelated turns, and unsupported apps leave the badge in place.
Native turns use the app server's receipt. For newly delegated threads
whose turns Harnexus projects, the bridge supplies the same read-state
protocol on compatible Desktop connections and saves its receipt with the
autonomy state. Normal sidebar marks use that same revision. Stopping
autonomy ends automatic acknowledgements and keeps the current read state. A
bridge restart preserves marks but does not automatically clear an earlier
result whose live turn is no longer known.

An older connection or a separately updated Desktop cache does not supply
that protocol's ordering guarantee. The bridge does not write the Desktop
cache directly. Notification delivery and sidebar read state are separate.
An unknown update outcome is not a reason to retry.

### Reconcile a child whose creation did not return an acknowledgement

Use the existing workflow's explicit `resolve --sent` only after the owner has
verified the child came from the exact original delegation, not merely that a
thread exists. From that same parent it calls `harnexus autonomy recover` with
`{generation,eventId,threadId,verified:true}` on stdin. Recovery takes no action
on the app; it checks the exact outgoing receipt, native handoff, and any
already recorded child ID. On the same active generation it returns `bound:true`
and restores both directions of communication. If the exact historical receipt
matches but that generation has stopped or changed, it returns `bound:false`
so only the workflow's history can be reconciled. Recovery never starts or
re-activates autonomy for either thread, resends the creation, or alters the
meaning of observer-only `bind`.

For a reviewer created by a worker, the same worker can recover its own
delegation by including the registered `parentThreadId` in those fields. The
registered parent can also recover it. The caller must verify the exact
delegation through the existing resolver before recovery.

The grant and receipts live in a private SQLite file alongside the configured
thread state, shared only by processes in the same host/user profile. It contains
purpose/scope/repository metadata: keep secrets out of these fields. The grant
is a guard against stale or misdirected automation, **not a sandbox against
code already running as that OS user**. It does not authenticate an external
observer claiming to be a thread. If an external observer cannot read fresh
status and use a bound same-host source, don't wake the thread or substitute
a guessed ID. Ordinary manual use of the existing bridge is unchanged.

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

The bridge keeps the inbox as a private folder under its temporary folder and
names it in a file beside the thread state. A request is a file left there, so
an observer needs to read the state folder and write the temporary folder, and
no socket or network access. A sandbox that allows no write at all cannot use
it. `enable` and `disable` write the state folder, which such a sandbox
normally refuses, so an observer cannot switch the inbox on for itself.

The inbox shares no operation with the call socket: it cannot create a thread
or send a message, and it does not open the socket. It currently answers only
the query `probe` sends, which changes nothing and wakes no thread. `probe`
exits 0 when a running bridge answered. Otherwise its JSON names the failed
`step` (`beacon`: no bridge has opened an inbox; `write`: the request could not
be left; `answer`: no bridge answered in time) and the error `code`.
