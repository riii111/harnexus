# harnexus

Give Claude a seat next to Codex in ChatGPT.

Lightweight and secure, with few dependencies.

<img width="445" height="511" alt="Claude chat in the Codex App" src="https://github.com/user-attachments/assets/c5424fe5-50a6-48b9-bc43-98259c427658" />

Ask Claude to implement a change and have Codex review it in a separate chat.
Open the review from the sidebar and keep talking to Codex there.

Or try asking your ChatGPT dot to bring Claude in to review a plan.

## Get started

On an Apple silicon Mac, install the ChatGPT desktop app and sign in to Claude Code.

Install harnexus with Homebrew:

```sh
brew install riii111/tap/harnexus
```

Without Homebrew, download the [latest macOS archive](https://github.com/riii111/harnexus/releases/latest), extract it into a fresh directory and run `./harnexus` from the extracted folder in place of `harnexus` below.
Keep the folder together. The first run needs internet access to install the Claude Agent SDK and other dependencies.

Quit the ChatGPT app completely, then open it with harnexus:

```sh
harnexus open-app
```

Start a new chat in your project and choose a Claude model.

To switch back, quit the app completely and reopen it from the Dock or Finder.
Your chats stay in place.

## How it works

![The Codex App connects through harnexus to the bundled Codex app-server and the Claude Agent SDK. Claude can use the app-server to create and message another chat.](docs/harnexus.svg)

harnexus is a local app-server proxy.
Through the bundled Codex app-server, Claude can:

- Start a new Codex chat in your project.
- Send a message to another thread and read its reply.

Try a second opinion before you write any code: ask Claude to sketch a plan and have Codex look for a simpler approach.

Claude chats run through Anthropic’s [official Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview).
harnexus checks your Claude Code login before sending a prompt and rejects API-key or third-party provider authentication.

[Claude plan limits apply](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan).

## Features

### Claude chats

Use Codex in a separate chat or a side chat.

Claude can archive chats when the work is done.
A chat that archives itself is archived after its reply, unless that turn is stopped or another message is waiting.

### Cursor chats

harnexus can also use the [official Cursor SDK](https://cursor.com/changelog/sdk-release) with a dedicated Cursor login. Sign in before opening the app:

```sh
harnexus cursor login
harnexus cursor models --json
```

For an organization, use `harnexus cursor login --team-id ID` with the intended team ID. One environment holds one login and team. Quit the ChatGPT app completely and reopen it with `harnexus open-app`, then choose a Cursor model in a new chat. If the models do not appear, retry the list command, restart the app and run `harnexus doctor` before signing in again. A new login prevents reading or resuming old Cursor conversations, even with the same account and team; an interrupted login can also invalidate the previous login.

The login and team setting are stored under `~/.config/harnexus/` (or `$XDG_CONFIG_HOME/harnexus/`). `harnexus cursor logout` removes the local login; revoke its issued key in the Cursor dashboard if needed. Conversations are stored locally under `~/.local/state/harnexus/cursor/`, or alongside the configured harnexus state file. Keep both stores private. A conversation can only resume with its original login, team and workspace. Older harnexus versions may not preserve its Cursor association.

If a turn stops with an unknown outcome, inspect its history and any changes before sending a new instruction; the previous operation may already have completed. Some history may be unavailable. Text input and local conversations are supported; images, cloud agents, IDE history, branching and rewind are not. File editing and shell execution are currently disabled for Cursor chats.

Use Cursor chats only in trusted workspaces: harnexus includes the workspace's `AGENTS.md` as instructions. Local execution still sends prompts and relevant context to Cursor for inference. SDK usage, including Auto, can incur charges; check your plan, organization policy and spending limits in Cursor before use. The `auto-smart` model is selectable only when Cost is available, and its display name then ends in `(Cost)`. The SDK's other usage-data transmission and opt-out behavior have not been verified here; consult Cursor's current privacy and organization settings.

### In-app browser

Ask a local Claude chat to check a page in the in-app browser.

### Claude Cloud sessions

Use [Claude Code cloud sessions](https://code.claude.com/docs/en/claude-code-on-the-web) from a new Claude chat:

- `/cloud <request>`: Start a new session.
- `/cloud <session ID or URL>`: Continue an existing session.

Each worker session opens its own chat in the same project.

- New sessions use Auto mode.
- Updates may take a few minutes to appear.
- Cloud chats are text-only.
- Stop Cloud sessions at claude.ai; the app only stops waiting for replies.

## Approvals

- Auto mode by default; requires a supported model and account.
- Claude Code permission rules still apply.
- The app's **Approve for me** setting does not control Claude approvals.

For manual approvals, quit the app and reopen with:

```sh
HARNEXUS_PERMISSION_MODE=default harnexus open-app
```

## Troubleshooting

harnexus is experimental and expects the app at `/Applications/ChatGPT.app`.
Set `HARNEXUS_APP_PATH` if yours is elsewhere.

If Claude is missing or a chat will not start, quit the app completely and run `harnexus open-app` again.

Run diagnostics:

```sh
harnexus doctor
```

Collect diagnostics for a bug report:

```sh
harnexus feedback --since 2h
```

Review the output before attaching it to a [bug report](https://github.com/riii111/harnexus/issues/new?template=bug-report.yml).

### Optional autonomous thread calls

[Thread autonomy](docs/thread-autonomy.md) allows a local thread to opt into
generation-bound calls from selected sources. It adds no scheduler or notifier.
