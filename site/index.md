# Cortex

Run supported coding agents on your own machine. <!-- claim:C1 --> Answer approvals from your phone or browser. <!-- claim:C2 -->

Cortex is built and tested. <!-- claim:C35 --> The source is unreleased. <!-- claim:C17 --> The code carries the MIT license. <!-- claim:C32 -->

Cortex starts supported coding CLIs and can use a model server you provide. <!-- claim:C1 --> Cortex relays supported Codex app-server approvals with complete previews. <!-- claim:C4 --> In `ask`, the built-in model loop asks about edits and commands until you allow that tool for the session. <!-- claim:C3 --> Claude Code asks about the actions it would prompt for itself. <!-- claim:C3 -->

- [Replay a recorded session](https://www.cortex.onl/demo/). <!-- claim:C5 --> No agent runs and nothing is sent. <!-- claim:C5 --> If you press Deny the replay stops. <!-- claim:C5 --> That branch is not in the recording. <!-- claim:C5 -->
- [Guide for agents](https://www.cortex.onl/llms.txt)

## What you do with it

- **Approve.** The browser and iPhone can show commands and available text diff previews in approval requests. <!-- claim:C6 --> Choose an available answer. <!-- claim:C22 -->
- **Review.** See files changed since the last git commit, including new files, and a patch marked when incomplete. <!-- claim:C7 --> An agent can request the same patch. <!-- claim:C7 --> The clients commit named staged or worktree versions without repository hooks or filters, push one fixed branch ref to one unrewritten remote URL without a repository Git proxy or repository HTTP proxy and extra-header settings, and open a pull request only after confirming its published head. <!-- claim:C250 --><!-- claim:C251 --><!-- claim:C252 --> Branch review covers the whole repository. <!-- claim:C253 -->
- **Race.** Give one task to several agents at once and compare. <!-- claim:C8 --> In the recorded run Claude Code and Codex were right and Ollama was wrong. <!-- claim:C9 -->

## What works today

| Thing | State |
|---|---|
| Start, follow, stop and continue a session | Works <!-- claim:C35 --> |
| Preview a requested edit or command in the browser or on iPhone | Works <!-- claim:C6 --> |
| Review changes since the last git commit and see when the patch is incomplete | Works <!-- claim:C7 --> |
| Race several agents on one task | In `edits` and `full`, each racer gets its own worktree when the git repository has a commit, Git identifies its primary checkout, and the host worktree directory is outside every checkout and Git metadata. <!-- claim:C8 --> In `ask`, racers share the folder and use their usual approval rules. <!-- claim:C8 --> |
| Built-in tool loop for Ollama, LM Studio and OpenAI-compatible model servers | Recorded on Ollama. <!-- claim:C10 --> |
| Claude Code and Codex | Recorded turns completed. <!-- claim:C11 --> |
| OpenCode, Grok Build, Cursor Agent and Gemini CLI | ACP adapters included. <!-- claim:C12 --> |
| Thirteen more adapters from the public Agent Client Protocol registry | Listed when the command passes detection. <!-- claim:C13 --> |
| An agent driving the host over HTTP, MCP or the command line | Works <!-- claim:C14 --> |
| iPhone app | SwiftUI source and tests included. <!-- claim:C15 --> |
| Notifications while the native iPhone app sleeps | Unavailable <!-- claim:C16 --> |
| Android | Installable web app <!-- claim:C150 --> Native app source and tests included. <!-- claim:C151 --> |
| Public package or desktop app | Unavailable <!-- claim:C17 --> |

## Built for agents as much as for people

The routes, OpenAPI document, host’s `/llms.txt` and MCP tools use one operations list. <!-- claim:C18 --> MCP and `cortex-host call` expose the request-and-reply operations. <!-- claim:C14 --> Live event feeds use HTTP. <!-- claim:C14 -->

1. `agents.list` shows CLIs that passed their version check and models the servers listed. <!-- claim:C19 --> A CLI turn can still fail if the agent is signed out or the account cannot run it. <!-- claim:C19 -->
2. `sessions.create` starts a session in a folder. <!-- claim:C20 -->
3. `sessions.wait` can wait for a turn to finish or need approval. <!-- claim:C21 -->
4. `permissions.decide` sends the person’s answer. <!-- claim:C22 -->
5. `sessions.changes` returns a bounded git patch for changes since the last commit when no turn is requested. <!-- claim:C7 -->

```sh
curl -s http://127.0.0.1:7717/v1/sessions \
  -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"agent":"ollama","cwd":"/path/to/project","prompt":"What does this project do?"}'

curl -s "http://127.0.0.1:7717/v1/sessions/$ID/wait?timeout_s=120" \
  -H "Authorization: Bearer $TOKEN"
```

API refusals are JSON with `code`, `message` and `fix`. <!-- claim:C23 --> POST bodies over 2 MB get a 413 refusal. <!-- claim:C23 -->

- [Site guide for agents](https://www.cortex.onl/llms.txt)
- [Host guide](https://www.cortex.onl/cortex-host.llms.txt)
- [OpenAPI document](https://www.cortex.onl/openapi.json)

## What it does with your data

- The host listens on 127.0.0.1 unless you start it on another address. <!-- claim:C24 -->
- The claim call `POST /v1/pair` accepts a one-time code in the JSON body. <!-- claim:C25 --> The other `/v1` calls require a token. <!-- claim:C25 --> The owner token file is mode 0600 and the host stores only SHA-256 hashes of device tokens. <!-- claim:C25 -->
- The host has no telemetry, analytics or update check. <!-- claim:C26 --> The host contacts configured model servers and the built-in Ollama and LM Studio addresses for model discovery and completions. <!-- claim:C26 --> In the built-in model loop, prompts, tool definitions, tool results and the folder path go to the selected server. <!-- claim:C26 -->
- When a session approval is requested, the host attempts to send an encrypted message containing only the message type, session ID and approval ID to the push service for each active Web Push subscription. <!-- claim:C170 -->
- A host contacts another Cortex host only after a person adds it as a peer. <!-- claim:C191 --> Peer calls can send folder paths, prompts and approval notes, and delegated summaries can retain observed prompt and message snippets on the calling host. <!-- claim:C191 --> Plain HTTP does not encrypt that connection. <!-- claim:C191 -->
- Agent programs handle their own login. <!-- claim:C27 --> Cortex does not read, store or forward the login or start a sign-in. <!-- claim:C27 --> It starts the program with the host environment, plus any configured overrides. <!-- claim:C27 --> The vendor program may send work to its vendor under your account. <!-- claim:C27 -->
- For a model server you add, `api_key_env` names an environment variable the host reads and sends as a Bearer header to that server’s configured endpoints. <!-- claim:C28 --> The host does not write the header to session files. <!-- claim:C28 -->
- By default, sessions are plain text files under `~/.cortex/host/sessions`. <!-- claim:C29 --> `CORTEX_HOST_HOME` changes the host folder. <!-- claim:C29 -->
- Commands from the built-in model loop run without a sandbox. <!-- claim:C30 --> They ask in `ask` and `edits` unless you allowed that command tool for the session. <!-- claim:C3 --> They go ahead in `full`. <!-- claim:C3 -->

This site has no analytics and loads resources only from this site. <!-- claim:C31 --> The replay keeps a light or dark choice and a recording marker in your browser. <!-- claim:C31 --> Nothing typed in the replay is sent. <!-- claim:C31 -->

## Where it stands

Cortex needs Node 22 or newer and uses the Node standard library. <!-- claim:C33 --> The source is unreleased. <!-- claim:C17 -->

[Managed Cortex deployment](https://frontiercortex.com)
