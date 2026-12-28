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

## Use two ChatGPT accounts on one Mac

To keep personal and work chats separate, run `harnexus install-launchers` with the Xcode Command Line Tools installed.
Drag the green **Personal** and blue **Work** apps from `~/Applications/Harnexus` to the Dock.
Open each launcher, sign in once and choose distinct light and dark themes in Appearance so you can tell the windows apart.
The running ChatGPT apps keep their usual icons.
If you move or upgrade harnexus, move the old launcher folder aside and reinstall the launchers.

You can also run `harnexus open-app --profile personal` or `harnexus open-app --profile work`.
Both profiles start fresh and leave your usual ChatGPT data alone.
Each stores its own login data, Codex history, MCP settings and harnexus thread records under `~/.local/state/harnexus/profiles/`.
Your macOS account still has access to both profiles and shares files including `~/.agents/skills`.
Profile support relies on unofficial ChatGPT launch options.

Opening a named profile enables a local socket that lets processes running as you create and message threads.
Use `harnexus call --profile work < request.json` or substitute `personal`.
If that profile is offline, the call fails without contacting another profile.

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

Ask Cursor to review code in a trusted workspace.
It can read and edit files and run commands.

The [official Cursor SDK](https://cursor.com/changelog/sdk-release) sends prompts and relevant context to Cursor.
Check your plan and spending limits. Even Auto can incur charges.

Quit ChatGPT, then sign in once with `harnexus cursor login`.
To select a team, use `harnexus cursor login --team-id ID` instead.
**Signing in again makes previous Cursor chats inaccessible**, even with the same account.

Run `harnexus open-app` and choose a Cursor model in a new chat.
If none appear, run `harnexus cursor models --json` and `harnexus doctor`.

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
