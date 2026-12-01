# Cortex

Run supported coding agents on your own machine. <!-- claim:C1 --> Answer approvals from your phone or browser. <!-- claim:C2 -->

Cortex is built and tested. <!-- claim:C35 --> The source is unreleased. <!-- claim:C17 --> The code carries the MIT license. <!-- claim:C32 -->

Cortex starts supported coding CLIs and can use a model server you provide. <!-- claim:C1 --> In `ask`, Codex asks once for each in-folder patch with a complete preview. <!-- claim:C4 --> Cortex shows the patch. <!-- claim:C4 --> Cortex rechecks the paths when you allow. <!-- claim:C4 --> A process that can already write there could still change the paths after that check. <!-- claim:C4 --> Cortex shows supported Codex app-server command approvals and human checkpoints. <!-- claim:C4 --> The exec JSON fallback runs without Cortex approval prompts. <!-- claim:C4 --> Full runs without an approval wait. <!-- claim:C4 --> In `ask`, the built-in model loop asks about edits and commands until you allow that tool for the session. <!-- claim:C3 --> Claude Code asks about the actions it would prompt for itself. <!-- claim:C3 -->

- [Replay a recorded session](https://www.cortex.onl/demo/). <!-- claim:C5 --> Allow plays the recorded decision. <!-- claim:C5 --> Deny simulates a refusal and stops the playback. <!-- claim:C5 --> Before the recorded edit, the Changes view is reconstructed. <!-- claim:C5 --> After the edit, the saved patch is shown for that session only. <!-- claim:C5 --> No agent runs or receives input from the replay. <!-- claim:C5 -->
- [Guide for agents](https://www.cortex.onl/llms.txt)

## What you do with it

- **Approve.** The browser and iPhone can show commands and available text diff previews in approval requests. <!-- claim:C6 --> Choose an available answer. <!-- claim:C22 -->
- **Review.** See files changed since the last git commit, including new files, and a patch marked when incomplete. <!-- claim:C7 --> The working-tree comparison uses raw file contents and skips submodule diffs. <!-- claim:C7 --> An agent can request the same patch. <!-- claim:C7 --> The clients commit named staged or worktree versions without repository hooks or filters, push one fixed branch ref to one unrewritten remote URL without a repository Git proxy or repository HTTP proxy and extra-header settings, and open a pull request only after confirming its published head. <!-- claim:C250 --><!-- claim:C251 --><!-- claim:C252 --> Branch review covers the whole repository. <!-- claim:C253 -->
- **Race.** Give one task to several agents at once and compare. <!-- claim:C8 --> In the recorded run Claude Code and Codex were right and Ollama was wrong. <!-- claim:C9 -->

## What works today

| Thing | State |
|---|---|
| Start, follow, stop and continue a session | Works <!-- claim:C35 --> |
| Preview a requested edit or command in the browser or on iPhone | Works <!-- claim:C6 --> |
| Review changes since the last git commit and see when the patch is incomplete | Works <!-- claim:C7 --> |
| Race several agents on one task | In `edits` and `full`, each racer gets its own worktree when the git repository has a commit, Git identifies its primary checkout, and the host worktree directory is outside every checkout and Git metadata. <!-- claim:C8 --> In `ask`, racers share the folder and use their usual approval rules. <!-- claim:C8 --> |
| Built-in tool loop for Ollama, LM Studio and OpenAI-compatible model servers | The loop needs streaming chat completions that accept tool definitions and return streamed tool calls. <!-- claim:C10 --> Detection also needs model discovery. <!-- claim:C10 --> Recorded on Ollama. <!-- claim:C10 --> An LM Studio adapter is included. <!-- claim:C10 --> |
| Claude Code and Codex | Recorded turns completed. <!-- claim:C11 --> |
| OpenCode, Grok Build, Cursor Agent and Gemini CLI | ACP adapters included. <!-- claim:C12 --> |
| Thirteen more adapters from the public Agent Client Protocol registry | Listed when the command passes detection. <!-- claim:C13 --> |
| An agent driving the host over HTTP, MCP or the command line | Works <!-- claim:C14 --> |
| iPhone app | SwiftUI source and tests included. <!-- claim:C15 --> |
| Notifications while the native iPhone app sleeps | Unavailable <!-- claim:C16 --> |
| Android | Standalone web app in Chrome on Android over HTTPS. <!-- claim:C150 --> Native app source and tests included. <!-- claim:C151 --> |
| Public package or desktop app | No public download. <!-- claim:C17 --> Run from a source checkout with Node.js 22 or later. <!-- claim:C33 --> Use npm and a Node.js 26 or later executable with `--build-sea` and an embedded SEA fuse to build a single executable and an npm tarball locally. <!-- claim:C160 --> The shell installer, `sh scripts/install.sh`, accepts a local file or an HTTP or HTTPS URL and uses curl for URLs. <!-- claim:C161 --> Plain HTTP requires an independent `CORTEX_SHA256`. <!-- claim:C161 --> Local files and HTTPS URLs can also supply it for verification. <!-- claim:C161 --> |

## Built for agents as much as for people

The routes, OpenAPI document, host’s `/llms.txt` and MCP tools use one operations list. <!-- claim:C18 --> From a checkout, `node packages/host/src/cli.js mcp` and `node packages/host/src/cli.js call` expose the request-and-reply operations. <!-- claim:C14 --> When the package bin is on PATH, those commands are `cortex-host mcp` and `cortex-host call`. <!-- claim:C14 --> Live event feeds use HTTP. <!-- claim:C14 -->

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

- The host listens on 127.0.0.1 unless you set `--listen`. <!-- claim:C24 --> `docs/REACH.md` is the guide for a Tailscale or WireGuard address you already run. <!-- claim:C24 --> The host speaks plain HTTP. <!-- claim:C24 --> Do not bind a public address or forward a router port. <!-- claim:C24 -->
- The claim call `POST /v1/pair` accepts a one-time code in the JSON body. <!-- claim:C25 --> The other `/v1` calls require a token. <!-- claim:C25 --> At startup the host requires an existing owner token entry to be a regular file. <!-- claim:C25 --> It replaces an empty or whitespace token file and omits the new token from the warning. <!-- claim:C25 --> The owner token file is mode 0600. <!-- claim:C25 --> The host stores only SHA-256 hashes of tokens it issues to paired devices. <!-- claim:C25 -->
- The host has no telemetry, analytics or update check. <!-- claim:C26 --> The host contacts configured model servers and the built-in Ollama and LM Studio addresses for model discovery and completions. <!-- claim:C26 --> In the built-in model loop, prompts, tool definitions, tool results and the folder path go to the selected server. <!-- claim:C26 -->
- When an approval is requested, the host can send the push service an encrypted message containing only the message type, session ID and approval ID for each eligible Web Push subscription. <!-- claim:C170 -->
- A host contacts another Cortex host only after a person adds it as a peer. <!-- claim:C191 --> Peer calls can send folder paths, prompts and approval notes, and delegated summaries can retain observed prompt and message snippets on the calling host. <!-- claim:C191 --> Plain HTTP does not encrypt that connection. <!-- claim:C191 --> The calling host stores the peer’s full device token in mode 0600 `peers.json`. <!-- claim:C187 -->
- Agent programs handle their own login. <!-- claim:C27 --> If an ACP session fails to open, the host may send `authenticate` with an advertised method whose id contains `cached`, `token` or `key`. <!-- claim:C27 --> Interactive sign-in stays in the agent program. <!-- claim:C27 --> The host starts the program with the host environment, configured overrides and any named session profile, in that order. <!-- claim:C27 --> A profile supplies configuration folder overrides. <!-- claim:C210 --> Inherited settings and configuration can still determine login and endpoint. <!-- claim:C210 --> The program may send work to its vendor under your account. <!-- claim:C27 -->
- For a model server you add, `api_key_env` names an environment variable. <!-- claim:C28 --> If that variable is set and nonempty, the host sends its value as a Bearer header to that server’s configured endpoints. <!-- claim:C28 --> The host does not write the header to session files. <!-- claim:C28 -->
- By default, sessions are plain text files under `~/.cortex/host/sessions`. <!-- claim:C29 --> `CORTEX_HOST_HOME` changes the host folder. <!-- claim:C29 -->
- The built-in file tools resolve paths at the time of the call and refuse paths that resolve outside the session folder. <!-- claim:C41 --> The host rechecks the recorded folder’s identity before file I/O. <!-- claim:C41 --> The path checks assume that directory entries and links stay in place between the check and I/O. <!-- claim:C41 --> Directory listings show link names as entries and mark directories with a slash. <!-- claim:C41 -->
- Commands from the built-in model loop run without a sandbox. <!-- claim:C30 --> They ask in `ask` and `edits` unless you allowed that command tool for the session. <!-- claim:C3 --> They go ahead in `full`. <!-- claim:C3 --> On macOS and Linux, interrupt sends one SIGTERM to a running built-in command’s process group. <!-- claim:C35 --> Closing the session waits for the group and sends SIGKILL if it is still running. <!-- claim:C35 --> A process that leaves the group can keep running. <!-- claim:C35 -->

## Also on this host

- A session can create a Git worktree from HEAD when Git identifies the primary checkout and the destination is outside every checkout and Git metadata. <!-- claim:C43 -->
- The host attempts a checkpoint before a turn and after it completes or fails, and can restore checkpointed files. <!-- claim:C200 -->
- For an ACP agent with a configured asking mode, the host requests that mode when the agent advertises it. <!-- claim:C44 --> The clients show a valid diff from a usable approval request when it fits the preview limit. <!-- claim:C44 --> A larger diff is replaced by a size notice. <!-- claim:C44 --> The host refuses unusable permission requests before building a preview. <!-- claim:C44 -->
- When an ACP agent reports a completed edit or command in `ask`, or a completed command in `edits`, without authorization through Cortex, the host records `permission.skipped`. <!-- claim:C45 --> This includes completions reported after a denial or cancellation. <!-- claim:C45 --> The browser and iPhone show that audit warning. <!-- claim:C45 --> The warning relies on the agent’s reports. <!-- claim:C45 -->
- Named profiles pass configuration folder paths to Claude Code and both Codex transports. <!-- claim:C210 -->
- A saved plan can start a step after its prerequisites end their first turns with `end_turn` or `stop_sequence`. <!-- claim:C230 --> The browser draws the graph. <!-- claim:C230 -->
- `sessions.spawn` starts a child session at the parent mode or a stricter one, up to three spawn links from the root. <!-- claim:C233 -->
- On request, `memory.propose` can queue proposals for review from a local session with no turn in progress. <!-- claim:C220 -->
- The browser and iPhone can keep more than one host and switch among them. <!-- claim:C184 -->
- A host can delegate a session to a configured peer. <!-- claim:C189 --> Host-wide approval inboxes stay on the host that owns the session. <!-- claim:C189 -->
- After a race, the browser can select bounded worktree changes and the host can build them on a separate branch. <!-- claim:C240 --> Applying that branch requires approval and can stop on checkout conflicts. <!-- claim:C242 -->
- The clients can commit named files, push one fixed branch ref, and open a pull request after the published head matches. <!-- claim:C250 -->
- The browser and iPhone can open a terminal on the host. <!-- claim:C192 --> The browser draws a VT100 subset. <!-- claim:C192 --> If cleanup cannot be confirmed, the terminal stays listed for retry. <!-- claim:C194 --> On macOS, a background job can outlive a supervisor that died first or survive after its ancestry can no longer be verified. <!-- claim:C194 --> A job that creates its own session can outlive that close. <!-- claim:C194 -->
- Pair a phone from Devices, or with the CLI. <!-- claim:C181 --> Each invitation expires and works once. <!-- claim:C181 --> The default scopes are read and approve. <!-- claim:C181 -->

This site has no analytics and loads resources only from this site. <!-- claim:C31 --> The replay keeps a light or dark choice and a recording marker in your browser. <!-- claim:C31 --> Nothing typed in the replay is sent. <!-- claim:C31 -->

## Where it stands

Cortex needs Node 22 or newer and uses the Node standard library. <!-- claim:C33 --> The source is unreleased. <!-- claim:C17 -->

[Managed Cortex deployment](https://frontiercortex.com)
