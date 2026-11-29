# Cortex

Run any coding agent on your own machine. Drive it from an iPhone, a browser tab, a terminal, or another agent.

Cortex is one small program, `cortex-host`, that you start on the machine where your code lives. It starts the coding agents you already have (Claude Code, Codex, Grok Build, Cursor Agent, Gemini CLI, OpenCode) under the login already on that machine, and it runs local models (Ollama, LM Studio, any OpenAI-compatible server) with no account at all. A browser app and an iPhone app show the same sessions. Another agent can drive the same host over HTTP, MCP, or the command line.

| Approve an edit from a phone | Review what changed | Same task, three agents |
|---|---|---|
| ![An approval request on a phone, shown as a diff](docs/shots/web-phone-approval.png) | ![The changes view on a phone](docs/shots/web-phone-changes.png) | ![A race between Claude Code, Codex and a local model](docs/shots/ios-race.png) |

![The browser app on a desktop, showing an approval as a diff](docs/shots/web-desktop-approval.png)

Every screenshot in `docs/shots/` is a real session: Claude Code, Codex and a local Ollama model working in a small demo repository. Nothing in them is staged. The two desktop screenshots show those sessions replayed from their logs by the same browser app, with the machine's name replaced.

## Paste this to your agent

If a coding agent is already open in this folder, give it this:

```text
Set up Cortex on this machine for me. The source is in this folder.

1. Run `node --version`. If it is older than 22, stop and tell me.
2. Start the host and leave it running: `node packages/host/src/cli.js serve`
   It listens on 127.0.0.1:7717 and nothing else.
3. Run `node packages/host/src/cli.js agents` and tell me which agents are ready and which are missing.
4. Run `node packages/host/src/cli.js url` and give me the address to open in my browser.
   That address carries the host token. Show it to me and to nobody else.
5. Read http://127.0.0.1:7717/llms.txt. It is the whole guide for driving this host.

Rules: do not install anything, do not sign in to any vendor for me, do not change the
listen address, and do not approve any agent action on my behalf.
```

## Start it yourself

```sh
node packages/host/src/cli.js serve      # starts the host on 127.0.0.1:7717
node packages/host/src/cli.js url        # the address to open in a browser
node packages/host/src/cli.js agents     # which agents and local models are ready
node packages/host/src/cli.js run claude "Explain what this project does" --cwd .
```

Needs Node 22 or newer. There are no dependencies to install: the host uses the Node standard library and nothing else.

## What you can do with it

- **Start a session** with one agent in one folder, and follow it live.
- **Answer approvals.** An edit is shown as a diff. A command is shown as the command. Allow once, allow for the session, or deny with a note the agent reads.
- **Review the changes.** One tap shows every file that differs from the last commit, and the patch.
- **Race agents.** Give the same task to several agents at once and compare the answers side by side. When they may edit, each one works in its own git worktree.
- **Stop, continue, close.** A session keeps its history. The log is a plain text file you can read.

## Approval modes

| Mode | What waits for you |
|---|---|
| `ask` (the default) | Every edit and every command. |
| `edits` | Commands. File edits go ahead. |
| `full` | Nothing. The session log records each action that went ahead unasked. |

Codex is the exception: it runs inside its own sandbox instead of asking action by action. `ask` is read-only, `edits` may write inside the folder, `full` is unrestricted.

## Agents

| Agent | How Cortex drives it | State on our test machine |
|---|---|---|
| Claude Code | `claude -p` with stream-json and its permission prompt tool | Ran real turns with approvals |
| Codex | `codex exec --json` | Ran real turns |
| OpenCode | Agent Client Protocol | Ran real turns |
| Ollama, LM Studio, any OpenAI-compatible server | Built-in tool loop: read, list, search, write, run | Ran real turns on Ollama |
| Codex on a local model | `codex exec --oss` against Ollama | Starts and runs tools. In our one run the local model repeated the same read until we stopped it, so no answer yet |
| Grok Build | Agent Client Protocol | Protocol works. The vendor refused the turn: usage balance exhausted on that login |
| Cursor Agent | Agent Client Protocol | Starts. Not signed in on that machine, so no turn was run |
| Gemini CLI | Agent Client Protocol | Starts. The vendor refused that account type |
| goose, GitHub Copilot CLI, Qwen Code, Kiro CLI, Cline, Auggie, Kilo, Factory Droid, Kimi Code, Mistral Vibe, Amp, Junie, Devin | Agent Client Protocol, start command from the public ACP registry | Not run by us yet. Listed only when the command is installed |

Any other agent that speaks the Agent Client Protocol is one block in `~/.cortex/host/config.json`:

```json
{ "agents": { "myagent": { "type": "acp", "command": "myagent", "args": ["acp"], "label": "My Agent" } } }
```

Cortex never reads, stores or forwards a vendor credential, and it never starts a sign-in flow. It starts the vendor's own unmodified program, and that program uses whatever login it already has. If a program is not signed in, Cortex says so and tells you the command to run yourself.

## For agents

The host is built so that an agent has exactly the abilities a person has.

- `GET /llms.txt` is the guide, written for an agent, generated from the same list as the routes.
- `GET /openapi.json` describes every operation.
- `cortex-host mcp` serves every operation as an MCP tool on stdio.
- `cortex-host call <operation> --field value` does the same from a shell, with JSON out.
- `sessions.wait` blocks until a session needs attention, so an agent does not poll.
- `sessions.changes` returns the patch, so an agent can check the work before it reports.
- Every refusal is JSON with `code`, `message`, `fix` and, when one field is wrong, `field`.

The guide tells agents that the person decides approvals.

## The iPhone app

The app is in `apps/ios` (SwiftUI, iOS 17 or newer). It is not in the App Store. To build it: `xcodegen generate` in `apps/ios`, then build the `Cortex` scheme.

It pairs with a host by a link (`cortex://pair?url=...&token=...`, or the address the host prints), keeps the token in the Keychain, and opens `cortex://session/<id>`, `cortex://session/<id>/changes`, `cortex://race/<id>` and `cortex://new`.

The host listens on 127.0.0.1 unless you start it otherwise. A phone reaches it when you start the host on an address your phone can reach, for example your machine's address on a private network you control:

```sh
node packages/host/src/cli.js serve --listen <address> --allow-host <name the phone will use>
```

Anyone who can reach that address and has the token can run agents on your machine. Keep it on a network you trust. The app does not yet notify you while the phone is asleep.

## What the host does with your data

- It listens on 127.0.0.1 unless you pass `--listen`.
- Every `/v1` call needs the token in `~/.cortex/host/token`. That file is readable by your user only.
- Requests under a host name the host was not started with are refused, which stops a web page from reaching it through DNS tricks.
- The host itself sends nothing anywhere. It has no telemetry, no analytics and no update check. Its only outgoing requests go to the model servers you configured, such as Ollama on your own machine.
- An agent you start talks to its own vendor under your own account. A local model talks to nobody.
- Sessions are plain files in `~/.cortex/host/sessions/<id>/`: `session.json` and `events.jsonl`.
- The built-in local agent's file tools refuse paths outside the session folder. A command it runs is not sandboxed, which is why commands wait for you in `ask` and `edits`.

## What is not here yet

Read `docs/SUPERIORITY.md` for the full scorecard, including where other tools are ahead. The short list: no notifications while the phone sleeps, no QR pairing, no Android or desktop app, no App Store listing, no packaged install, and Codex approvals are by sandbox instead of action by action.

## Layout

```
packages/host/src     the host: operations, sessions, approvals, agent adapters
packages/host/web     the browser app (no build step)
packages/host/test    the test suite (node --test)
apps/ios              the iPhone app and its tests
scripts/shots.mjs     screenshots through headless Chrome
scripts/build-site.mjs  the site's generated parts, and the guard on what it publishes
site/                 the public site, with a replay of a recorded session
docs/                 scorecard, claims, screenshots
```

```sh
npm test    # the host suite: scripted agent and a fake local model, no network, no vendor login
```

MIT license.
