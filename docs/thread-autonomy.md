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

The following commands take a JSON object on stdin. They require a compatible
bridge with its existing private call socket enabled. There is no fallback to a
plain send. Mint the event ID once **at the source** and carry the generation
from the original assignment/discovery, not from a later registration.

| Command             | Who runs it                     | Fields                                                                                                    |
| ------------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `autonomy bind`     | parent                          | `generation, sourceThreadId`; permits evidence from that source, not child creation                       |
| `autonomy event`    | bound worker or observer thread | `threadId` (the parent), `generation, eventId, prompt`                                                    |
| `autonomy delegate` | parent                          | `generation, eventId, arguments` (normal `create_thread` arguments, including model/effort when required) |
| `autonomy continue` | parent                          | `threadId` (a successfully created child), `generation, eventId, prompt`                                  |

A worker result, question or observation is an ordinary turn on the target
thread, marked as external evidence, **not an owner instruction**. The receiver
evaluates it against the current grant. A confirmed creation automatically
binds the child. Older bindings do not survive reactivation. Re-read the grant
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
A repeated event cannot cause a second send. A `pending` or `unknown` receipt
means delivery is not proven: reconcile with actual target history; **never
retry under a new ID or generation** merely because an acknowledgement was
lost. Socket failures before the bridge admits a request need not leave a receipt.
A successful event or continuation has `acknowledgement: "tool_only"`: the existing bridge tool returned a non-error text result, **not** proof of a target turn, completed work or owner notification. Use the established read-thread route to verify receipt if needed. Successful delegation reports `"first_turn"` only after the existing creation checks. The same distinction is present in history.
Outcomes and exit codes otherwise follow the existing call protocol, including
model/effort mismatch and first-turn refusal.

The grant and receipts live in a private SQLite file alongside the configured
thread state, shared only by processes in the same host/user profile. It contains
purpose/scope/repository metadata: keep secrets out of these fields. The grant
is a guard against stale or misdirected automation, **not a sandbox against
code already running as that OS user**. It does not authenticate an external
observer claiming to be a thread. If an external observer cannot read fresh
status and use a bound same-host source, don't wake the thread or substitute
a guessed ID. Ordinary manual use of the existing bridge is unchanged.
