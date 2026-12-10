# Cortex

Run supported coding agents on your own machine. <!-- claim:C1 --> Answer approvals from your phone or browser. <!-- claim:C2 -->

Cortex starts supported coding CLIs and can use a model server you provide. <!-- claim:C1 --> Cortex shows supported Codex app-server command approvals and human checkpoints. <!-- claim:C4 --> The exec JSON fallback runs without Cortex approval prompts. <!-- claim:C4 --> Full runs without an approval wait. <!-- claim:C4 -->

- [Replay a recorded session](https://www.cortex.onl/demo/). <!-- claim:C5 --> No agent runs or receives input from the replay. <!-- claim:C5 -->
- [Guide for agents](https://www.cortex.onl/llms.txt)

## What you do with it

- **Approve.** Browser and iPhone approval cards render available command text and text diffs. <!-- claim:C6 -->
- **Review.** In a Git checkout, see the session folder’s changes since the last commit, or against an empty tree before the first commit, as a bounded patch. <!-- claim:C7 --> The host runs Git with some settings of its own, so the list and the patch can differ from `git status` and `git diff`: some files are listed without their contents, some repository layouts are refused with a reason, and an unusual file name, index state or setting can change how a file is shown or leave it out. <!-- claim:C7 --> The review summary identifies truncation at the response character limit or the new-file limit. <!-- claim:C7 -->
- **Race.** Give one task to several agents at once and compare. <!-- claim:C8 --> In the recorded run Claude Code and Codex were right and Ollama was wrong. <!-- claim:C9 -->

## What works today

| Thing | State |
|---|---|
| Start, follow, stop and continue a session | Works <!-- claim:C35 --> |
| Review a bounded patch of the changes in a Git checkout since its last commit, as described under Review | Works <!-- claim:C7 --> |
| Race several agents on one task | Works <!-- claim:C8 --> |
| Claude Code and Codex | Recorded turns completed. <!-- claim:C11 --> |
| OpenCode, Grok Build, Cursor Agent and Gemini CLI | ACP adapters included. <!-- claim:C12 --> |
| Thirteen more adapters from the public Agent Client Protocol registry | **Untested** Listed when the command passes detection. <!-- claim:C13 --> |
| An agent driving the host over HTTP, MCP or the command line | Works <!-- claim:C14 --> |
| iPhone app | SwiftUI source and tests included. <!-- claim:C15 --> |
| Notifications while the native iPhone app sleeps | Unavailable <!-- claim:C16 --> |
| Android app | Native app source and tests included. <!-- claim:C151 --> |
| Host | Run from a source checkout with Node.js 22 or later. <!-- claim:C33 --> |

## Built for agents as much as for people

The routes, OpenAPI document, host’s `/llms.txt` and MCP tools use one operations list. <!-- claim:C18 --> A running host serves its guide at `/llms.txt` and its OpenAPI document at `/openapi.json` without a token. <!-- claim:C18 --> On the default address, those are `http://127.0.0.1:7717/llms.txt` and `http://127.0.0.1:7717/openapi.json`. <!-- claim:C18 --> From a checkout, `node packages/host/src/cli.js mcp` and `node packages/host/src/cli.js call` expose the request-and-reply operations. <!-- claim:C14 --> When the package bin is on PATH, those commands are `cortex-host mcp` and `cortex-host call`. <!-- claim:C14 --> Live event feeds use HTTP. <!-- claim:C14 -->

1. `sessions.create` starts a session in a folder. <!-- claim:C20 -->
2. `sessions.wait` can wait for a turn to finish or need approval. <!-- claim:C21 -->
3. `permissions.decide` sends the person’s answer. <!-- claim:C22 --> The reply gives the decision the host recorded, which can be a Deny where the answer was Allow. <!-- claim:C22 -->

```sh
curl -s http://127.0.0.1:7717/v1/sessions \
  -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"agent":"ollama","model":"MODEL","cwd":"/path/to/project","prompt":"What does this project do?"}'

curl -s "http://127.0.0.1:7717/v1/sessions/$ID/wait?timeout_s=120" \
  -H "Authorization: Bearer $TOKEN"
```

For this example, set `TOKEN` to the owner token (with `CORTEX_HOST_TOKEN` unset, `node packages/host/src/cli.js token` in the checkout prints it for the host folder in `CORTEX_HOST_HOME`, by default `~/.cortex/host`), use an existing folder, have Ollama running with no configured model server or ACP agent using the ID `ollama`, and replace `MODEL` with a model that `ollama list` shows. <!-- claim:C20 --> If the first call returns the session’s `id`, set `ID` to it for the second. <!-- claim:C20 -->

- [Site guide for agents](https://www.cortex.onl/llms.txt)

## Where it runs

- The host listens on 127.0.0.1 unless you set `--listen`. <!-- claim:C24 --> `docs/REACH.md` is the guide for a Tailscale or WireGuard address you already run. <!-- claim:C24 --> The host speaks plain HTTP. <!-- claim:C24 --> Do not bind a public address or forward a router port. <!-- claim:C24 -->
- To pair an iPhone, issue an invitation with read scope from Devices or with the CLI. <!-- claim:C181 --> Each invitation expires and works once. <!-- claim:C181 --> When pairing scopes are omitted, the host uses read and approve if the issuer holds both. <!-- claim:C181 --> The admin-only Devices screen preselects admin. <!-- claim:C181 -->

## What it does with your data

- The claim call `POST /v1/pair` accepts a one-time code in the JSON body. <!-- claim:C25 --> All other `/v1` operations require a token. <!-- claim:C25 --> Configured browser origins can preflight without a token. <!-- claim:C25 --> The host stores only SHA-256 hashes of tokens it issues to paired devices in `devices.json`. <!-- claim:C25 --> Where the file system enforces POSIX file modes, the owner token file and `devices.json` are mode 0600. <!-- claim:C25 --> On Windows the host does not limit who can read these files; Windows permissions decide that. <!-- claim:C25 -->
- The host has no telemetry, analytics or update check. <!-- claim:C26 --> To list models, the host can contact the model servers you configure and the built-in Ollama and LM Studio addresses on 127.0.0.1. <!-- claim:C26 --> When Cortex dispatches a turn, the session’s agent ID selects its adapter. <!-- claim:C26 --> If you change what that ID names, a resumed session’s next turn can go to the new server or agent. <!-- claim:C26 --> The browser and iPhone load Git status in the live Changes view of a Git checkout. <!-- claim:C26 --> The host runs `git status` in the session folder with your Git configuration, so Git can run the clean filters that configuration sets. <!-- claim:C26 --> When the GitHub CLI is installed, Git status can run `gh auth status`, which can make network requests. <!-- claim:C26 --> In the built-in model loop, the session’s messages, tool definitions, tool results and the folder path go to the session’s model server. <!-- claim:C26 --> If Node is set to use a proxy from the environment (`NODE_USE_ENV_PROXY`), the host’s HTTP requests, to model servers, peers and the push service included, can go through that proxy, and the proxy can read any request sent over plain HTTP. <!-- claim:C26 -->
- When an approval is requested, the host can send the push service an encrypted message containing only the message type, session ID and approval ID for each eligible Web Push subscription. <!-- claim:C170 -->
- Peer operations send their requests to the peer origins you add, through a proxy if Node is set to use one. <!-- claim:C191 --> The calling host stores the peer’s full device token in `peers.json`, which is mode 0600 where the file system enforces POSIX file modes. <!-- claim:C187 --> On Windows the host does not limit who can read that file; Windows permissions decide that. <!-- claim:C187 --> Peer calls can send folder paths, prompts and approval notes, and delegated summaries can retain observed prompt and message snippets on the calling host. <!-- claim:C191 --> Plain HTTP does not encrypt that connection. <!-- claim:C191 -->
- Agent programs handle their own login. <!-- claim:C27 --> The program may send work to its vendor under your account. <!-- claim:C27 -->
- For a model server you add, `api_key_env` names an environment variable. <!-- claim:C28 --> Set it to a nonblank API key that is valid in an HTTP header, and the host sends it as a Bearer credential with completion requests to `{base_url}/chat/completions` and with model-list requests to `{base_url}/models`, or to the server’s `list` URL if you set one, which can be on another host. <!-- claim:C28 --> Plain HTTP does not encrypt the key or the requests. <!-- claim:C28 --> Model-server error text and output can be stored in session files. <!-- claim:C28 -->
- By default, sessions are plain text files under `~/.cortex/host/sessions`. <!-- claim:C29 --> The host also attempts a Git checkpoint of the session folder before each turn and after it completes or fails, except after a turn cut short by a host restart. <!-- claim:C200 --> Checkpoints are meant to leave out files the project’s Git ignore rules cover, and can still hold some of them, including files ignored after a checkpoint was taken. <!-- claim:C200 --> Restore can overwrite, recreate or delete files in the session folder to match a checkpoint, and can overwrite, recreate or delete an ignored file. <!-- claim:C200 --> Checkpoints are Git objects under `~/.cortex/host/checkpoints`. <!-- claim:C201 --> `CORTEX_HOST_HOME` changes the host folder. <!-- claim:C29 -->
- Commands from the built-in model loop run without a sandbox. <!-- claim:C30 --> They ask in `ask` and `edits` unless you allowed that command tool for the session. <!-- claim:C3 --> They go ahead in `full`. <!-- claim:C3 -->

The site configuration sets a Content Security Policy with a same-origin default. <!-- claim:C31 --> When the browser allows storage, the site saves the chosen theme, and the replay saves a recording marker and the theme it shows. <!-- claim:C31 --> The replay answers the browser app’s fetch calls in the page and forwards none to the network. <!-- claim:C31 -->

## Where it stands

The source is at [github.com/cortex-onl/cortex-app](https://github.com/cortex-onl/cortex-app), and its README shows how to run the host from a checkout. <!-- claim:C17 --> The code carries the MIT license. <!-- claim:C32 --> The host needs Node 22 or newer. <!-- claim:C33 -->

[Managed Cortex deployment](https://frontiercortex.com)
