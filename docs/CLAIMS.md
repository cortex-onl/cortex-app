# Claims

Every sentence this project says in public has to be true of the code. This page lists each claim and the proof. If a proof stops passing, the sentence goes or is changed to say exactly what the code does.

Run the host suite with `npm test`. Test names below are from `packages/host/test/host.test.js`.

## Claims we make

| Claim | Proof |
|---|---|
| The host listens on 127.0.0.1 unless you pass `--listen` | `packages/host/src/cli.js`, the `serve` command: `flags.listen \|\| '127.0.0.1'` |
| Every `/v1` call needs the token, and the token file is readable by your user only | Test "the token file is private and every /v1 call needs it" |
| A request under another host name is refused | Test "a request under another host name is refused (DNS rebinding)" |
| The host has no telemetry, no analytics and no update check | `grep -rn "fetch(\|http.request\|https.request\|net.connect" packages/host/src` shows requests to configured model servers and, in `client.js`, from the CLI to the host itself. Nothing else |
| The host has no dependencies | `packages/host/package.json` has no `dependencies` field |
| Cortex never reads, stores or forwards a vendor credential, and never starts a sign-in flow | No adapter in `packages/host/src/agents/` opens a credential file or passes a token. Each starts the vendor's program and reads its output. When an Agent Client Protocol agent says it is not signed in, `acp.js` may ask that agent to use a credential the agent already holds (the protocol's `authenticate` call with a cached, token or key method name). It sends a method name and nothing else, and skips every interactive method |
| In `ask`, every edit and command waits for the person | Tests "in ask mode an edit waits for the person; allow lets it through" and "a local model asking to run a command waits for the person" |
| Deny reaches the agent | Test "deny reaches the agent as a refusal" |
| `full` records what went ahead unasked | Test "full mode never waits, and says so in the log" |
| A local model runs with no account | Test "a local model reads a file through the built-in tools, with no account anywhere" |
| The local agent's file tools refuse paths outside the session folder | Test "the local tools cannot read outside the project folder" |
| An agent can wait instead of polling | Test "a session runs a turn; an agent can wait for the end and read the answer" |
| Every refusal says how to fix it | Test "every refusal names the field and says how to fix it" |
| Documents cannot drift from the routes | Test "llms.txt, openapi.json and MCP are generated from the one operations list" |
| Sessions survive a restart | Test "after a restart, sessions are still there and a turn cut short says why" |
| The changes view shows new files too | Test "changes shows what is different in the folder since its last commit, new files included" |
| A registry agent is listed only when installed | Test "a registry agent is listed only when its command is installed and answers like a CLI" |
| The screenshots are real sessions | Taken with `scripts/shots.mjs` and the simulator against a host running Claude Code, Codex and Ollama in `/private/tmp/cx-demo/greeter` |

## Limits we state

| Limit | Where it is stated |
|---|---|
| A command run by the built-in local agent is not sandboxed | README, "What the host does with your data" |
| Codex approvals are by sandbox, not action by action | README, "Approval modes" |
| Grok Build, Cursor Agent and Gemini CLI have not completed a turn on our machine | README, "Agents" |
| Thirteen registry agents have not been run by us | README, "Agents"; `support: "registry"` in `agents.list` |
| No notifications while the phone sleeps; the app is not in the App Store | README, "The iPhone app" |
| An agent you start sends your work to its vendor under your account | README and `/llms.txt` |

## Claims we do not make

- That Cortex is better than any named product in every way. See `docs/SUPERIORITY.md` for the rows where it is behind.
- That a vendor permits any particular use of its program or plan. Each vendor's terms govern its own program, and the person running it is the one bound by them.
- Anything about speed, cost savings, or the quality of an agent's work.
- That the host is safe to expose to a network you do not control.
