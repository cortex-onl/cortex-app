# Cortex

Run supported coding agents on your own machine. <!-- claim:C1 --> Answer approvals from your phone or browser. <!-- claim:C2 -->

Cortex starts supported coding CLIs and can use a model server you provide. <!-- claim:C1 --> Cortex shows supported Codex app-server command approvals and human checkpoints. <!-- claim:C4 --> The exec JSON fallback runs without Cortex approval prompts. <!-- claim:C4 --> Full runs without an approval wait. <!-- claim:C4 -->

- [Replay a recorded session](https://www.cortex.onl/demo/). <!-- claim:C5 --> No agent runs or receives input from the replay. <!-- claim:C5 -->
- [Guide for agents](https://www.cortex.onl/llms.txt)

## What you do with it

- **Approve.** Browser and iPhone approval cards render available command text and text diffs. <!-- claim:C6 -->
- **Review.** In a Git checkout, see changes in the session folder since the last commit, or against an empty tree before the first commit, and a patch marked when incomplete. <!-- claim:C7 --> Untracked files are included unless the repository’s .gitignore files or .git/info/exclude ignore them. <!-- claim:C7 --> An untracked nested Git repository is listed as its folder, without its files, and the patch is marked incomplete. <!-- claim:C7 --> Files Git’s content check finds binary are listed without their contents, and the patch is marked incomplete. <!-- claim:C7 --> That check ignores the project’s .gitattributes and reads only the start of each file, so a file the project marks binary, or one with binary bytes further in, can be shown as text. <!-- claim:C7 --> A file in the last commit that is removed from the index but kept on disk is listed as new, and the patch shows it deleted and added, within the patch limits. <!-- claim:C7 --> If the repository’s .gitignore files or .git/info/exclude cover the kept file, it is listed as deleted. <!-- claim:C7 --> A file added to the index but never committed is treated as untracked. <!-- claim:C7 --> A file name that is not valid UTF-8 is shown with replacement characters and can be listed as one with another name. <!-- claim:C7 --> When a listed name has a replacement character, that file’s contents are left out and the patch is marked incomplete. <!-- claim:C7 --> A repository is not reviewed, and the view says why, when its Git alternates name an object directory outside it, as `git clone --shared` and `--reference` set up, or one that does not exist. <!-- claim:C7 --> A folder whose `.git` file or link names a separate Git directory is reviewed only when it is a registered linked worktree or that directory’s core.worktree names the folder. <!-- claim:C7 --> The working-tree comparison uses raw file contents and skips submodule diffs, and a cone sparse checkout compares skip-worktree entries by their staged contents. <!-- claim:C7 -->
- **Race.** Give one task to several agents at once and compare. <!-- claim:C8 --> In the recorded run Claude Code and Codex were right and Ollama was wrong. <!-- claim:C9 -->

## What works today

| Thing | State |
|---|---|
| Start, follow, stop and continue a session | Works <!-- claim:C35 --> |
| Review changes in a Git checkout since its last commit, with the exceptions under Review, and see when the patch is incomplete | Works <!-- claim:C7 --> |
| Race several agents on one task | Works <!-- claim:C8 --> |
| Claude Code and Codex | Recorded turns completed. <!-- claim:C11 --> |
| OpenCode, Grok Build, Cursor Agent and Gemini CLI | ACP adapters included. <!-- claim:C12 --> |
| Thirteen more adapters from the public Agent Client Protocol registry | Listed when the command passes detection. <!-- claim:C13 --> |
| An agent driving the host over HTTP, MCP or the command line | Works <!-- claim:C14 --> |
| iPhone app | SwiftUI source and tests included. <!-- claim:C15 --> |
| Notifications while the native iPhone app sleeps | Unavailable <!-- claim:C16 --> |
| Android app | Native app source and tests included. <!-- claim:C151 --> |
| Host | Run from a source checkout with Node.js 22 or later. <!-- claim:C33 --> |

## Built for agents as much as for people

The routes, OpenAPI document, host’s `/llms.txt` and MCP tools use one operations list. <!-- claim:C18 --> A running host serves its guide at `/llms.txt` and its OpenAPI document at `/openapi.json` without a token. <!-- claim:C18 --> On the default address, those are `http://127.0.0.1:7717/llms.txt` and `http://127.0.0.1:7717/openapi.json`. <!-- claim:C18 --> From a checkout, `node packages/host/src/cli.js mcp` and `node packages/host/src/cli.js call` expose the request-and-reply operations. <!-- claim:C14 --> When the package bin is on PATH, those commands are `cortex-host mcp` and `cortex-host call`. <!-- claim:C14 --> Live event feeds use HTTP. <!-- claim:C14 -->

1. `sessions.create` starts a session in a folder. <!-- claim:C20 -->
2. `sessions.wait` can wait for a turn to finish or need approval. <!-- claim:C21 -->
3. `permissions.decide` sends the person’s answer. <!-- claim:C22 --> If the change or command it approves changed while the request was pending, the host sends a Deny instead and says why. <!-- claim:C22 -->

```sh
curl -s http://127.0.0.1:7717/v1/sessions \
  -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"agent":"ollama","cwd":"/path/to/project","prompt":"What does this project do?"}'

curl -s "http://127.0.0.1:7717/v1/sessions/$ID/wait?timeout_s=120" \
  -H "Authorization: Bearer $TOKEN"
```

For this example, set `TOKEN` to the owner token (with `CORTEX_HOST_TOKEN` unset, `node packages/host/src/cli.js token` in the checkout prints it for the host folder in `CORTEX_HOST_HOME`, by default `~/.cortex/host`), use an existing folder, and have Ollama running with at least one model, with no configured model server or ACP agent using the ID `ollama`. <!-- claim:C20 --> The first call returns the session’s `id`; set `ID` to it for the second. <!-- claim:C20 -->

- [Site guide for agents](https://www.cortex.onl/llms.txt)

## Where it runs

- The host listens on 127.0.0.1 unless you set `--listen`. <!-- claim:C24 --> `docs/REACH.md` is the guide for a Tailscale or WireGuard address you already run. <!-- claim:C24 --> The host speaks plain HTTP. <!-- claim:C24 --> Do not bind a public address or forward a router port. <!-- claim:C24 -->
- Pair a phone from Devices, or with the CLI. <!-- claim:C181 --> Each invitation expires and works once. <!-- claim:C181 --> The default scopes are read and approve. <!-- claim:C181 -->

## What it does with your data

- The claim call `POST /v1/pair` accepts a one-time code in the JSON body. <!-- claim:C25 --> All other `/v1` operations require a token. <!-- claim:C25 --> Configured browser origins can preflight without a token. <!-- claim:C25 --> The owner token file is mode 0600. <!-- claim:C25 --> The host stores only SHA-256 hashes of tokens it issues to paired devices in `devices.json`, also mode 0600. <!-- claim:C25 -->
- The host has no telemetry, analytics or update check. <!-- claim:C26 --> To list models, the host contacts configured model servers and the built-in Ollama and LM Studio addresses on 127.0.0.1, unless a configured model server or ACP agent uses the ID `ollama` or `lmstudio`. <!-- claim:C26 --> A listing can come from an earlier scan while a new one runs; `agents.list` with `fresh=true` waits for a new one. <!-- claim:C26 --> When the Codex CLI is installed and answers its version check, the host also checks the built-in Ollama address, unless a configured model server or ACP agent uses the ID `codex-local`. <!-- claim:C26 --> Completions go only to the selected server. <!-- claim:C26 --> A session records that server’s address before its first completion request, and sends nothing more if that ID later names another address or an agent. <!-- claim:C26 --> A session with history saved before Cortex kept this record sends nothing. <!-- claim:C26 --> When the GitHub CLI is installed, Git status runs `gh auth status`, which can make network requests. <!-- claim:C26 --> In the built-in model loop, prompts, tool definitions, tool results and the folder path go to the selected server. <!-- claim:C26 -->
- When an approval is requested, the host can send the push service an encrypted message containing only the message type, session ID and approval ID for each eligible Web Push subscription. <!-- claim:C170 -->
- Peer operations contact only the peer origins you add. <!-- claim:C191 --> The calling host stores the peer’s full device token in mode 0600 `peers.json`. <!-- claim:C187 --> Peer calls can send folder paths, prompts and approval notes, and delegated summaries can retain observed prompt and message snippets on the calling host. <!-- claim:C191 --> Plain HTTP does not encrypt that connection. <!-- claim:C191 -->
- Agent programs handle their own login. <!-- claim:C27 --> The program may send work to its vendor under your account. <!-- claim:C27 -->
- For a model server you add, `api_key_env` names an environment variable. <!-- claim:C28 --> Set it to a nonblank API key that is valid in an HTTP header, and the host sends it as a Bearer credential with completion requests to `{base_url}/chat/completions` and with model-list requests to `{base_url}/models`, or to the server’s `list` URL if you set one, which can be on another host. <!-- claim:C28 --> Plain HTTP does not encrypt the key or the requests. <!-- claim:C28 --> Model-server error text and output can be stored in session files. <!-- claim:C28 -->
- By default, sessions are plain text files under `~/.cortex/host/sessions`. <!-- claim:C29 --> The host also attempts a Git checkpoint of the session folder before each turn and after it completes or fails, except after a turn cut short by a host restart. <!-- claim:C200 --> A checkpoint leaves out files that .gitignore files or the repository’s .git/info/exclude ignore when it is taken, so Restore cannot bring those back. <!-- claim:C200 --> A checkpoint taken before a file was ignored still holds that file. <!-- claim:C200 --> Restoring it brings the file back once it is gone from the folder, if Restore’s other safety checks pass; while an ignored file is at that path, Restore refuses. <!-- claim:C200 --> Checkpoints are Git objects under `~/.cortex/host/checkpoints`. <!-- claim:C201 --> `CORTEX_HOST_HOME` changes the host folder. <!-- claim:C29 -->
- Commands from the built-in model loop run without a sandbox. <!-- claim:C30 --> They ask in `ask` and `edits` unless you allowed that command tool for the session. <!-- claim:C3 --> They go ahead in `full`. <!-- claim:C3 -->

The site configuration sets a Content Security Policy with a same-origin default. <!-- claim:C31 --> When the browser allows storage, the site saves the chosen theme, and the replay saves a recording marker and the theme it shows. <!-- claim:C31 --> The replay answers the browser app’s fetch calls in the page and forwards none to the network. <!-- claim:C31 -->

## Where it stands

The source is at [github.com/cortex-onl/cortex-app](https://github.com/cortex-onl/cortex-app), and its README shows how to run the host from a checkout. <!-- claim:C17 --> The code carries the MIT license. <!-- claim:C32 --> The host needs Node 22 or newer. <!-- claim:C33 -->

[Managed Cortex deployment](https://frontiercortex.com)
