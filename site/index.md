# Cortex

Run any coding agent on your own machine. Answer it from your phone.

Status: built and tested. Not released yet. The source is not public yet, so there is nothing to install today.

Cortex is an open-source host for the coding agents you already use, and for local models that need no account. It shows you each edit as a diff before it happens, on an iPhone or in a browser tab. Another agent can drive it through the same door you use.

- Replay of a real session: https://www.cortex.onl/demo/ (a recording; nothing runs and nothing is sent)
- Guide for agents: https://www.cortex.onl/llms.txt

## What you do with it

- **Approve.** An edit arrives as a diff. A command arrives as the command. Allow it once, allow that tool for the session, or deny it with a note the agent reads.
- **Review.** One tap shows every file that differs from the last commit, and the patch. An agent can ask for the same patch before it tells you the work is done.
- **Race.** Give one task to several agents at once and compare. In the recorded run Claude Code and Codex were right and the local model was wrong.

## What works today

Each row marked Works is covered by the test suite or was run for real on our machine.

| Thing | State |
|---|---|
| Start, follow, stop and continue a session | Works |
| Approvals as a diff or a command, in a browser and on iPhone | Works |
| Review what changed since the last commit | Works |
| Race several agents on one task, each in its own git worktree when they may edit | Works |
| Local models with no account: Ollama, LM Studio, any OpenAI-compatible server | Works. Run for real on Ollama |
| Claude Code, Codex, OpenCode | Works. Real turns completed |
| Grok Build, Cursor Agent, Gemini CLI | Starts. No completed turn on our machine yet |
| Thirteen more agents from the public Agent Client Protocol registry | Untested. Listed only when installed |
| An agent driving the host: HTTP, OpenAPI, MCP, command line | Works |
| iPhone app | Builds, passes its tests and runs in the simulator. Not in the App Store |
| Notifications while the phone sleeps | Not yet |
| Install with one command | Not yet. The source is not public yet |
| Android app, desktop app | Not yet |

## Built for agents as much as for people

An agent gets exactly the abilities a person has, from one list of operations. The guide, the OpenAPI document, the MCP tools and the command line are all generated from that list, so they cannot drift apart.

1. `agents.list` says which agents and local models are ready.
2. `sessions.create` starts one in a folder.
3. `sessions.wait` blocks until the turn ends or an approval is pending. No polling.
4. `permissions.decide` sends the person's answer. The guide tells agents the person decides.
5. `sessions.changes` returns the patch, so the agent can check the work before it reports.

```sh
curl -s http://127.0.0.1:7717/v1/sessions \
  -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"agent":"ollama","cwd":"/path/to/project","prompt":"What does this project do?"}'

curl -s "http://127.0.0.1:7717/v1/sessions/$ID/wait?timeout_s=120" \
  -H "Authorization: Bearer $TOKEN"
```

Every refusal is JSON with `code`, `message` and `fix`. The fix says what to change.

- https://www.cortex.onl/llms.txt
- https://www.cortex.onl/cortex-host.llms.txt
- https://www.cortex.onl/openapi.json

## What it does with your data

- The host listens on 127.0.0.1 unless you start it on another address.
- Every call needs a token kept in a file that your user account alone can read.
- The host has no telemetry, no analytics and no update check. Its outgoing requests go to the model servers you configured, such as Ollama on your own machine.
- Cortex never reads, stores or forwards a vendor credential, and it never starts a sign-in flow. It starts the vendor's own program, which uses the login it already has.
- An agent you start sends your work to its vendor under your own account. A local model talks to nobody.
- Sessions are plain text files in a folder in your home directory.
- A command run by the built-in local agent is not sandboxed. That is why commands wait for you unless you choose the mode that asks nothing.

This site has no analytics script, no form and no requests to other sites. It keeps your light or dark choice in your browser.

## Where it stands

Cortex is built and tested. The source is not public yet, so there is nothing to install today. The code carries the MIT license and needs no account.

Looking for a managed Cortex deployment? https://frontiercortex.com
