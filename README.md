# Cortex

Run supported coding agents on your own machine. <!-- claim:C1 --> Drive the host from an iPhone, a browser tab, a shell, or another agent. <!-- claim:C2 --> <!-- claim:C14 -->

Cortex starts supported coding CLIs. <!-- claim:C1 --> The built-in tool loop includes adapters for Ollama, LM Studio and configurable OpenAI-compatible servers. <!-- claim:C10 --> The browser and iPhone apps can follow sessions on the same host. <!-- claim:C2 -->

| Approve an edit from a phone | Review what changed | Same task, three agents |
|---|---|---|
| ![An approval request on a phone, shown as a diff](docs/shots/web-phone-approval.png) <!-- claim:C6 --> | ![The changes view on a phone](docs/shots/web-phone-changes.png) <!-- claim:C7 --> | ![A race between Claude Code, Codex and a local model](docs/shots/ios-race.png) <!-- claim:C9 --> |

![The browser app on a desktop, showing an approval as a diff](docs/shots/web-desktop-approval.png) <!-- claim:C38 -->

The screenshots show sessions from the demo repository. <!-- claim:C38 --> Allow plays the recorded decision. <!-- claim:C5 --> Deny simulates a refusal and stops the playback. <!-- claim:C5 --> Before the recorded edit, the Changes view is reconstructed. <!-- claim:C5 --> After the edit, the saved patch is shown for that session only. <!-- claim:C5 --> The replay sets its own pauses between events. <!-- claim:C5 --> While it plays, session status and counts are worked out from the events shown so far. <!-- claim:C5 --> No agent runs or receives input from the replay. <!-- claim:C5 -->

## Install

From a source checkout with Node.js 22 or later, start the host directly. <!-- claim:C33 -->

```sh
git clone https://github.com/cortex-onl/cortex-app.git
cd cortex-app
node packages/host/src/cli.js serve
```

To build the packaged host locally, use a Git checkout, the Git executable, npm and a Node.js 26 or later executable with `node --build-sea` support and an embedded SEA fuse. <!-- claim:C160 --> The packager reads the Git index for its file list. <!-- claim:C160 --> The build publishes a single executable for the build machine’s platform and architecture and an npm tarball together into a new `dist/` directory. <!-- claim:C160 --> It refuses to replace an existing output directory. <!-- claim:C160 --> Windows output has an `.exe` extension, and macOS output is ad hoc signed with `codesign`. <!-- claim:C160 --> The executable includes the browser client, host guide and OpenAPI document. <!-- claim:C160 --> The packager explains when Node.js lacks SEA support, including when the executable lacks the embedded fuse. <!-- claim:C162 -->

```sh
node scripts/package.mjs
# Example for a Linux x64 build
sh scripts/install.sh ./dist/cortex-host-linux-x64
export PATH="$HOME/.local/bin:$PATH"
cortex-host serve
```

The installer accepts a local file or an HTTP or HTTPS URL and uses curl for URLs. <!-- claim:C161 --> Plain HTTP requires `CORTEX_SHA256` from an independent source; local files and HTTPS URLs can also set it for verification. <!-- claim:C161 --> It installs to `$HOME/.local/bin` by default or `$CORTEX_PREFIX/bin` if a prefix is set. <!-- claim:C161 --> The prefix and its `bin` directory must be owned by the current user, must not be symbolic links, and must not be writable by the group or other users. <!-- claim:C161 -->

## Paste this to your agent

Give this block to a coding agent already open in this folder. <!-- claim:C40 -->

```text
Set up Cortex on this machine for me. The source is in this folder.

1. Run `node --version`. If it is older than 22, stop and tell me.
2. Start the host and leave it running: `node packages/host/src/cli.js serve`.
   The default address is 127.0.0.1:7717.
3. Run `node packages/host/src/cli.js agents` and tell me which agents passed detection.
4. Run `node packages/host/src/cli.js url` and give me the address to open in my browser.
   That address carries the host token. Show it to me and to nobody else.
5. Read http://127.0.0.1:7717/llms.txt for the operations the host exposes.

Rules: do not install anything, do not sign in to any vendor for me, do not change the
listen address, and do not approve any agent action on my behalf.
```

## Session worktrees

Set `worktree: true` on `sessions.create` to create a worktree on a new branch from HEAD when Git identifies the primary checkout and the host worktree directory is outside the source repository’s checkouts and Git metadata. <!-- claim:C43 --> Use `branch` to name it. <!-- claim:C43 -->

On `sessions.close`, choose `worktree: "remove"` to remove an unused, unlocked worktree with a checked-out branch after the agent process stops. <!-- claim:C43 --> Uncommitted changes, ignored files and populated submodule folders require `force: true`. <!-- claim:C43 --> The reply names the branch when Git still resolves it after removal. <!-- claim:C43 -->

## Start it yourself

```sh
node packages/host/src/cli.js serve
node packages/host/src/cli.js url
node packages/host/src/cli.js agents
node packages/host/src/cli.js run claude "Explain what this project does" --cwd .
```

The host needs Node 22 or newer and uses the Node standard library. <!-- claim:C33 --> The `url` command prints the browser address with the host token. <!-- claim:C40 --> It uses `CORTEX_HOST_URL` when set, or `http://127.0.0.1` with `CORTEX_HOST_PORT` or port 7717. <!-- claim:C40 --> When starting the host with `serve --port N`, give the client the matching `CORTEX_HOST_URL` or, for loopback, set `CORTEX_HOST_PORT=N`. <!-- claim:C40 -->

## What you can do with it

- **Start a session** with one agent in one folder and follow it live. <!-- claim:C20 -->
- **Answer approvals.** Browser and iPhone approval cards render available command text and text diffs. <!-- claim:C6 --> The built-in model loop includes removed and added lines for text replacements that fit in the preview. <!-- claim:C6 --> Choose an available answer. <!-- claim:C22 --> Cortex shows supported Codex app-server command approvals and human checkpoints. <!-- claim:C4 --> The exec JSON fallback runs without Cortex approval prompts. <!-- claim:C4 --> Cortex requests the selected mode’s sandbox. <!-- claim:C4 --> Local Codex settings and configured arguments can override it. <!-- claim:C4 --> Full runs without an approval wait. <!-- claim:C4 --> In ask and edits, Cortex asks Codex to turn web search off and to start no MCP servers on app-server thread start, on thread resume, and on the exec JSON fallback. <!-- claim:C4 --> This app-server protocol has no approval for an MCP tool call. <!-- claim:C4 --> Full keeps Codex's web search and MCP server defaults. <!-- claim:C4 --> In edits, the app server records a completed file change only when the session folder still has the device and inode saved when the session was created, every parent of a changed path is a real directory, an added or updated path (for a move, its new path) is a regular file with one link, and a deleted path (for a move, its old path) is either gone or still a regular file with one link. <!-- claim:C4 --> The exec JSON fallback records each file change Codex reports after the device and inode check and the link check, without that path check. <!-- claim:C4 --> Cortex checks the device and inode saved when the session was created before the Codex transport starts, before each turn, and when recording an edit, and does not replace that saved identity. <!-- claim:C4 -->
- **Review the changes.** In a Git checkout, see changes in the session folder since the last commit, or against an empty tree before the first commit, and a patch marked when incomplete. <!-- claim:C7 --> Without a turn, a folder outside Git has no patch. <!-- claim:C7 --> Untracked files are included unless the repository’s .gitignore files or .git/info/exclude ignore them. <!-- claim:C7 --> An untracked nested Git repository is listed as its folder, without its files, and the patch is marked incomplete. <!-- claim:C7 --> Files Git’s content check finds binary are listed without their contents, and the patch is marked incomplete. <!-- claim:C7 --> That check ignores the project’s .gitattributes and reads only the start of each file, so a file the project marks binary, or one with binary bytes further in, can be shown as text. <!-- claim:C7 --> A file in the last commit that is removed from the index but kept on disk is listed as new, and the patch shows it deleted and added, within the patch limits. <!-- claim:C7 --> If the repository’s .gitignore files or .git/info/exclude cover the kept file, it is listed as deleted. <!-- claim:C7 --> A file added to the index but never committed is treated as untracked. <!-- claim:C7 --> A file name that is not valid UTF-8 is shown with replacement characters and can be listed as one with another name. <!-- claim:C7 --> When a listed name has a replacement character, that file’s contents are left out and the patch is marked incomplete. <!-- claim:C7 --> A repository is not reviewed, and the view says why, when its Git alternates name an object directory outside it, as `git clone --shared` and `--reference` set up, or one that does not exist. <!-- claim:C7 --> A folder whose `.git` file or link names a separate Git directory is reviewed only when it is a registered linked worktree or that directory’s core.worktree names the folder. <!-- claim:C7 --> The working-tree comparison uses raw file contents and skips submodule diffs, and a cone sparse checkout compares skip-worktree entries by their staged contents. <!-- claim:C7 -->
- **Race agents.** Give the same task to several agents and compare the answers side by side. <!-- claim:C8 --> In `edits` and `full`, each racer gets its own worktree when the git repository has a commit, Git identifies its primary checkout, and the host worktree directory is outside the source repository’s checkouts and Git metadata. <!-- claim:C8 --> In `ask`, racers share the folder and use their usual approval rules. <!-- claim:C8 -->
- **Race, then merge.** In the browser, compare bounded worktree racer snapshots against their common base and select changes file by file. <!-- claim:C240 --> On iPhone, pick one racer’s changes. <!-- claim:C240 --> Review the resulting patch on a separate branch, then request approval that shows the checkout and pinned patch. <!-- claim:C241 --> Applying always needs approval, including in `full`, and conservatively checks for ordinary and index-hidden checkout changes. <!-- claim:C242 --> Apply can refuse a path marked for Git’s union driver when both sides edit it. <!-- claim:C242 -->
- **Stop, continue, close.** You can interrupt a turn, send a follow-up to an idle session or close it and keep the log. <!-- claim:C35 -->

## Plans

In the browser, open **Plans**, choose **New plan**, and add steps with a prompt, an agent and an approval mode for each. <!-- claim:C230 --> Use **Run after** to select prerequisites, then save the plan and press **Run**. <!-- claim:C230 -->

A step can start after every prerequisite ends its first turn with `end_turn` or `stop_sequence`. <!-- claim:C231 --> A failed or interrupted step, another stop reason, or a session closed before the first turn finishes blocks dependent steps. <!-- claim:C231 --> Steps in other branches can still run. <!-- claim:C231 --> The host resolves each step's folder when saving the plan, defaulting to its working directory. <!-- claim:C231 --> The host records a step’s turn and runs its start checkpoint, then checks the recorded folder identity before the agent runs. <!-- claim:C231 --> It rechecks the identity before starting Codex or ACP, before opening or resuming a Codex thread or ACP session, and before dispatching a Codex app-server or ACP turn. <!-- claim:C231 --> Built-in model tools recheck the identity before running, including after an approval wait. <!-- claim:C231 --> **Cancel** requests interruption of active steps and keeps completed ones. <!-- claim:C231 -->

The browser graph connects started sessions and shows their current state, including the result of an idle session's latest turn. <!-- claim:C230 --> The step list shows the plan's first-turn outcomes and steps that are waiting or blocked. <!-- claim:C230 --> On iPhone, open **Plans** from the host menu to see step states and open their sessions. <!-- claim:C232 -->

Use `sessions.spawn` over HTTP, MCP or `cortex-host call` to start a child with the same approval mode or a stricter one, up to three spawn links from its root. <!-- claim:C233 --> A child of the same agent inherits the parent profile when profile is omitted only if that saved profile is still the one the parent used. <!-- claim:C233 --> If it was replaced, name the profile. <!-- claim:C233 --> An unknown profile is refused, and a profile for another agent is refused. <!-- claim:C233 --> A forwarded spawn that uses a profile needs a peer that advertises identity-bound profile spawning, which this version does. <!-- claim:C233 --> Plans and session parent links are stored in the host folder and survive restarts. <!-- claim:C234 -->

## Commit, push and open a pull request

In the browser or iPhone session’s **Changes** screen, select named files and enter a commit message. <!-- claim:C250 --> A selected staged version takes precedence over its worktree version, and Cortex skips commit hooks and executable Git filters. <!-- claim:C250 --> **Push** sends one branch ref to one configured destination with sending hooks disabled. <!-- claim:C251 --> A local receiver can run its own hooks. <!-- claim:C251 --> For a local destination, Cortex checks the folder before and after Git receives the push; a process that can write in that folder can still send it to another repository, and Cortex can still report the push as succeeded. <!-- claim:C251 --> **Open pull request** uses the host’s GitHub CLI. <!-- claim:C252 --> **Draft** is selected by default. <!-- claim:C252 --> If the client reports that GitHub CLI is signed out, run `gh auth login` on the host. <!-- claim:C252 -->

In the browser, **Review branch** shows the repository branch’s commits and a repository-wide bounded diff against a base available in the local checkout, including files outside a nested session folder. <!-- claim:C253 --> Enter a base branch or use the local remote-tracking default. <!-- claim:C253 --> Commit, push and pull request operations require the owner token or a device granted `git`. <!-- claim:C254 --> They refuse while the session has an active turn or pending approval. <!-- claim:C254 --> A race merge needs `control` to build and request it, and a credential with `approve` can answer the request with `allow`, which attempts the merge into the checkout. <!-- claim:C254 -->

`git.status`, `git.commit`, `git.push`, `git.pr` and `git.review` are available through HTTP, OpenAPI, the host guide, MCP and `cortex-host call`. <!-- claim:C255 -->

## Checkpoints and restore

The host attempts a Git checkpoint before each turn and after it completes or fails, including for folders without a Git repository, except after a turn cut short by a host restart. <!-- claim:C200 --> Checkpoints live in a separate bare repository at `<host home>/checkpoints/<session-id>.git`, and leave the project repository’s refs, index, stash and config alone. <!-- claim:C201 -->

In the browser and iPhone session timeline, **Changes between checkpoints** compares the folder at a turn’s start and end, and **Restore to before this turn** asks for confirmation. <!-- claim:C202 --> The comparison can include edits from outside the turn and uses the same patch limits as the folder-wide changes view. <!-- claim:C202 -->

Restore can overwrite checkpointed files and remove files added since the checkpoint. <!-- claim:C201 --> It uses recorded file and recreated directory modes, and refuses when the original folder has been replaced or the recorded permissions cannot be applied safely. <!-- claim:C208 --> Restore protects paths excluded by the folder’s `.gitignore` and the containing repository’s `info/exclude`, and refuses if it would overwrite an occupied ignored path. <!-- claim:C203 --> The host refuses restore while a turn is running or waiting for approval in the folder. <!-- claim:C204 --> A successful restore returns a negative checkpoint number as `saved_as`, which you can pass as `turn` with `at: "start"` to undo it while that checkpoint is retained. <!-- claim:C205 --> If a restore stops partway through, the host reports the undo number and blocks new turns and worktree removal in the overlapping workspace until recovery. <!-- claim:C209 -->

The default per-snapshot limits are 10,000 files and 100,000,000 bytes of file content after ignore rules. <!-- claim:C206 --> Set `checkpoints.max_files` and `checkpoints.max_bytes` in the host’s `config.json` to change them. <!-- claim:C206 --> If a snapshot is skipped, the session log records the reason, and restore requires a successful snapshot of the current files before it writes. <!-- claim:C206 --> Each session also has a 500,000,000-byte limit on retained Git objects, excluding temporary capture and restore files, configurable with `checkpoints.max_history_bytes`. <!-- claim:C214 --> When history reaches this limit, new snapshots can be skipped and older checkpoints remain until an admin deletes that session’s history with `sessions.purge_checkpoints`. <!-- claim:C214 --> Removing a worktree leaves its checkpoint list and diffs available while its history is retained. <!-- claim:C215 -->

The host exposes `sessions.checkpoints`, `sessions.restore`, `sessions.purge_checkpoints`, and the optional `turn` input on `sessions.changes` in HTTP, OpenAPI, the host guide, MCP and `cortex-host call`. <!-- claim:C207 -->

## Approval modes

| Mode | Built-in model loop |
|---|---|
| `ask` (default) | Edit and command tools ask unless allowed for the session. <!-- claim:C3 --> |
| `edits` | Edits go ahead. <!-- claim:C3 --> Commands ask unless allowed for the session. <!-- claim:C3 --> |
| `full` | The host skips approval prompts and records each action it auto-allows. <!-- claim:C3 --> |

Cortex relays Claude Code requests. <!-- claim:C3 --> Usable ACP requests follow the host mode and can become prompts; automatic one-time approval requires the agent to offer a one-time choice. <!-- claim:C3 -->

With the Codex app server, `ask` starts read-only. <!-- claim:C4 --> In `edits`, Codex can write within its workspace sandbox. <!-- claim:C4 --> In `ask`, Cortex offers one-time approval for supported Codex patch requests with a complete preview and verified in-folder targets. <!-- claim:C4 --> Existing targets must be regular files without links. <!-- claim:C4 --> Cortex refuses other patch requests in `ask`. <!-- claim:C4 --> Cortex shows the patch. <!-- claim:C4 --> Cortex rechecks the paths when you allow. <!-- claim:C4 --> A process that can already write there could still change the paths after that check. <!-- claim:C4 --> Cortex declines explicit patch requests in `edits`. <!-- claim:C4 --> Trusted Codex commands can run without asking in either mode. <!-- claim:C4 --> Supported command requests and human checkpoints can wait for your answer. <!-- claim:C4 --> Where Codex offers session approval for a plain command, Codex handles that decision. <!-- claim:C4 --> `full` runs unrestricted without Cortex approval prompts. <!-- claim:C4 --> In ask and edits, Cortex asks Codex to turn web search off and to start no MCP servers on app-server thread start, on thread resume, and on the exec JSON fallback. <!-- claim:C4 --> This app-server protocol has no approval for an MCP tool call. <!-- claim:C4 --> Full keeps Codex's web search and MCP server defaults. <!-- claim:C4 --> In edits, the app server records a completed file change only when the session folder still has the device and inode saved when the session was created, every parent of a changed path is a real directory, an added or updated path (for a move, its new path) is a regular file with one link, and a deleted path (for a move, its old path) is either gone or still a regular file with one link. <!-- claim:C4 --> The exec JSON fallback records each file change Codex reports after the device and inode check and the link check, without that path check. <!-- claim:C4 --> Cortex checks the device and inode saved when the session was created before the Codex transport starts, before each turn, and when recording an edit, and does not replace that saved identity. <!-- claim:C4 -->

Cortex declines the separate request for additional permissions for the turn. <!-- claim:C4 --> Approval of an individual command can authorize the additional permissions shown in its request. <!-- claim:C4 --> The Codex app-server approval reply has no field for a denial note. <!-- claim:C4 -->

The browser and iPhone send a plain deny. <!-- claim:C22 --> You can send a denial note through HTTP or the CLI to Claude Code and the built-in model loop. <!-- claim:C22 -->

For an ACP agent with a configured asking mode, the host requests that mode when the agent advertises it. <!-- claim:C44 --> The clients show a valid diff from a usable approval request when it fits the preview limit. <!-- claim:C44 --> A larger diff is replaced by a size notice. <!-- claim:C44 --> The host refuses unusable permission requests before building a preview. <!-- claim:C44 --> While the host waits for an ACP agent’s answer to a prompt, it records `permission.skipped` when the agent reports a completed edit or command in `ask`, or a completed command in `edits`, without authorization through Cortex. <!-- claim:C45 --> The browser and iPhone show that audit warning. <!-- claim:C45 --> The warning relies on the agent’s reports. <!-- claim:C45 -->

## Agents

| Agent | Adapter and status |
|---|---|
| Claude Code | `claude -p` with stream-json. <!-- claim:C1 --> Recorded with approvals. <!-- claim:C11 --> |
| Codex | App server, or `codex exec --json` when the app server is unsupported. <!-- claim:C4 --> The fallback runs without Cortex approval prompts. <!-- claim:C4 --> Cortex requests the selected mode’s sandbox. <!-- claim:C4 --> Local Codex settings and configured arguments can override it. <!-- claim:C4 --> Recorded turns completed. <!-- claim:C11 --> |
| Ollama, LM Studio, OpenAI-compatible model servers | Built-in tool loop for file reads, listing, search, writes and commands. <!-- claim:C10 --> The loop needs streaming chat completions that accept tool definitions and return streamed tool calls. <!-- claim:C10 --> Detection also needs model discovery. <!-- claim:C10 --> The replay includes an Ollama turn. <!-- claim:C10 --> A scripted test exercises an OpenAI-compatible endpoint. <!-- claim:C10 --> An LM Studio adapter is included. <!-- claim:C10 --> |
| Codex on a local model | `codex exec --oss` with the Ollama provider. <!-- claim:C10 --> |
| OpenCode, Grok Build, Cursor Agent, Gemini CLI | ACP adapters included. <!-- claim:C12 --> |
| goose, GitHub Copilot CLI, Qwen Code, Kiro CLI, Cline, Auggie, Kilo, Factory Droid, Kimi Code, Mistral Vibe, Amp, Junie, Devin | Thirteen registry adapters. <!-- claim:C13 --> Listed when their command passes detection. <!-- claim:C13 --> |

CLI detection checks the installed command’s version. <!-- claim:C19 --> For Codex, Cortex also checks the app-server help and generated approval schema. <!-- claim:C4 --> A turn can still fail if the CLI is signed out or the account cannot run it. <!-- claim:C19 -->

Add another Agent Client Protocol agent with a block in the host’s `config.json`. <!-- claim:C39 -->

```json
{ "agents": { "myagent": { "type": "acp", "command": "myagent", "args": ["acp"], "label": "My Agent" } } }
```

## Configuration profiles

Use **Profiles** in the browser to save configuration folder overrides for Claude Code or Codex. <!-- claim:C210 --> The program’s inherited settings and configuration can still determine its login and endpoint. <!-- claim:C210 --> In the browser or iPhone, choose a profile after picking the agent for a new session or race. <!-- claim:C211 --> To compare different profiles for the same agent, add another racer under that agent’s profile picker. <!-- claim:C211 -->

Set up each account in its own folder using the vendor program. <!-- claim:C210 --> For Claude Code, select the folder with `CLAUDE_CONFIG_DIR`. <!-- claim:C210 --> For Codex, use `CODEX_HOME`. <!-- claim:C210 -->

```sh
node packages/host/src/cli.js call profiles.set --name claude-work --agent claude --env '{"CLAUDE_CONFIG_DIR":"~/claude-work-config"}'
node packages/host/src/cli.js call profiles.set --name codex-work --agent codex --env '{"CODEX_HOME":"~/codex-work-config"}'
node packages/host/src/cli.js call sessions.create --agent claude --profile claude-work --cwd /path/to/project
node packages/host/src/cli.js call races.create --cwd /path/to/project --prompt 'Review the changes' --agents '[{"agent":"claude","profile":"claude-work"},{"agent":"codex","profile":"codex-work"}]'
```

Profiles accept existing folder paths. <!-- claim:C212 --> A name or folder value is refused when it contains AKIA, ASIA, ghp_, github_pat_ or -----BEGIN in that case, or when sk- starts a token. <!-- claim:C212 --> Inside one path segment, a run of 32 or more letters, digits, plus signs, equals signs, underscores or hyphens is refused unless it is lowercase words joined by single hyphens. <!-- claim:C212 --> Across slashes, a run of 32 or more base64 characters is refused when it contains + or =, or when two or more slash parts mix capital letters with lowercase letters or digits. <!-- claim:C212 --> The host expands `~/` relative to its user’s home and passes verified configuration folder overrides to the CLI. <!-- claim:C212 --> Codex checks the profile folder before each start, and a change between that check and the agent opening it is not detected. <!-- claim:C212 --> `HOME` changes everything the agent reads from its home directory. <!-- claim:C212 --> The built-in HTTP model loop continues to use its configured endpoint and account. <!-- claim:C212 -->
Keep saved configuration folders and session workspaces separate. <!-- claim:C212 --> Re-save profiles created before directory verification before using them in a session. <!-- claim:C212 -->

Listing profiles needs `read` because it returns names, agents and folder paths; adding and deleting need `admin` because a profile can affect the credentials and endpoints an agent uses. <!-- claim:C213 --> The host refuses to save a profile with a recognized credential shape, and lists a stored profile that has one as unavailable without its folders, under a stand-in name such as `unavailable-1` when an otherwise valid name has the shape. <!-- claim:C213 --> A stored name that is not a valid profile name makes listing fail with `profiles_storage_error`. <!-- claim:C213 --> Those checks match known shapes, so a credential in another form is not recognized. <!-- claim:C213 --> Close the sessions using a profile before changing its settings or deleting it. <!-- claim:C213 --> Run one host per host folder. <!-- claim:C213 -->

## For agents

- The HTTP routes, host’s `/llms.txt`, OpenAPI document and MCP tools use one operations list. <!-- claim:C18 -->
- From a checkout, `node packages/host/src/cli.js mcp` and `node packages/host/src/cli.js call <operation> --field value` expose the request-and-reply operations. <!-- claim:C14 --> When the package bin is on PATH, those commands are `cortex-host mcp` and `cortex-host call`. <!-- claim:C14 --> Live event feeds use HTTP. <!-- claim:C14 -->
- `sessions.wait` can wait for a turn to finish or need approval. <!-- claim:C21 -->
- `sessions.changes` returns a bounded Git patch against the last commit, or an empty tree before the first commit, when no turn is requested; a folder outside Git returns no patch. <!-- claim:C7 --> A cone sparse checkout compares skip-worktree entries by their staged contents, not their working-tree files, and lists changes inside the session folder. <!-- claim:C7 --> Untracked files are included unless the repository’s .gitignore files or .git/info/exclude ignore them; an excludes file set in Git configuration is not read. <!-- claim:C7 --> An untracked nested Git repository is listed as its folder, without its files, and the patch is marked incomplete. <!-- claim:C7 --> Files Git’s content check finds binary are listed without their contents, and the patch is marked incomplete. <!-- claim:C7 --> That check ignores the project’s .gitattributes and reads only the start of each file, so a file the project marks binary, or one with binary bytes further in, can be shown as text. <!-- claim:C7 --> A file in the last commit that is removed from the index but kept on disk is listed as new, and the patch shows it deleted and added, within the patch limits. <!-- claim:C7 --> If the repository’s .gitignore files or .git/info/exclude cover the kept file, it is listed as deleted. <!-- claim:C7 --> A file added to the index but never committed is treated as untracked. <!-- claim:C7 --> A file name that is not valid UTF-8 is shown with replacement characters and can be listed as one with another name. <!-- claim:C7 --> When a listed name has a replacement character, that file’s contents are left out and the patch is marked incomplete. <!-- claim:C7 --> A repository is not reviewed, and the view says why, when its Git alternates name an object directory outside it, as `git clone --shared` and `--reference` set up, or one that does not exist. <!-- claim:C7 --> A rename is shown as a deletion and an addition. <!-- claim:C7 --> Skip-worktree paths are not deletions. <!-- claim:C7 --> A `.git` file or link that names another repository is not a repository. <!-- claim:C7 --> A registered linked worktree still compares that worktree. <!-- claim:C7 --> A folder whose `.git` file or link names a separate Git directory is reviewed only when it is a registered linked worktree or that directory’s core.worktree names the folder. <!-- claim:C7 -->
- The host produces JSON refusals with an `error` object containing `code`, `message` and `fix`. <!-- claim:C23 --> A field error can also name the field. <!-- claim:C23 --> A peer’s response can be relayed with its original status and body. <!-- claim:C23 --> On authenticated, matched routes that read a request body, a body over 2 MB gets a 413 refusal. <!-- claim:C23 --> Pairing claims that reach JSON body reading also return 413 for a body over 2 MB. <!-- claim:C23 -->

## Notifications

To turn on Web Push, open Cortex as an installed web app in a secure context on a browser that supports Web Push and Web Locks. <!-- claim:C171 --> Turn on **Notify me when an approval is waiting** and grant notification permission when prompted. <!-- claim:C171 --> Codex notifications open the exact request for review. <!-- claim:C171 --> For other approvals, tap **Approval waiting** to open the session, or tap **Review to allow** to open the exact request and review it before answering. <!-- claim:C171 --> Where the platform offers notification actions, **Deny** sends a denial using the token saved for the worker. <!-- claim:C171 --> **Allow** sends an answer directly only after you separately opt in to **Allow from notifications without reviewing the action**. <!-- claim:C171 --> Turning off Web Push or changing the browser token disables notification actions before subscription cleanup. <!-- claim:C171 --> The browser keeps the previous credential for host cleanup until removal is confirmed and offers a retry if cleanup fails. <!-- claim:C171 -->

Separately turn on **Alerts** to show the approval title while a hidden tab receives events and has notification permission. <!-- claim:C171 --> The tab skips its alert when the browser and host both report the Web Push subscription active. <!-- claim:C171 -->

The host accepts browser push endpoints from Apple, Google, Mozilla and Microsoft by default. <!-- claim:C172 --> The host administrator can add exact URLs in `push.extra_endpoints` in `config.json` and set the VAPID contact with `push.subject`. <!-- claim:C172 --> The host requires an absolute HTTPS URL or a single-mailbox mailto URL as the VAPID contact before registering a subscription. <!-- claim:C172 --> Web Push requires a private host folder. <!-- claim:C172 --> Every ancestor of the push directory is checked. <!-- claim:C172 --> A non-sticky group-writable ancestor is accepted only when it is owned by the host account, its group is the effective group of the host process, and it is not world-writable, so members of that group are trusted. <!-- claim:C172 --> A sticky ancestor is accepted when it is owned by the host account or by root, without a group or world write check. <!-- claim:C172 --> The push directory itself must be owned by the host account and have no group or world permissions. <!-- claim:C172 --> The host does not contact push services until a device is subscribed. <!-- claim:C170 --> Racer approvals go through the ordinary best-effort Web Push queue to eligible subscriptions, which can be absent, full, or fail. <!-- claim:C170 --> Race-merge requests are not sent by Web Push and are approved in the browser or the iPhone app. <!-- claim:C170 --> The iPhone Race view shows their approval card. <!-- claim:C170 --> The authenticated `push.test` operation attempts an encrypted test notification for the paired device’s own subscriptions. <!-- claim:C172 --> The owner token can test eligible subscriptions across credentials. <!-- claim:C172 --> The host limits each credential to eight stored subscriptions, eligible under the current config or not, and caps new enrollments at 64 stored subscriptions across credentials. <!-- claim:C172 --> Test notifications for a credential are limited to one delivery batch every five seconds. <!-- claim:C172 --> Each host process runs at most four push deliveries at once with a bounded queue. <!-- claim:C172 --> Its `sent` count records HTTP 2xx responses from the push service. <!-- claim:C172 -->

## Android

Open your Cortex host over HTTPS in Chrome on Android, then use Chrome’s install option to open Cortex as a standalone web app. <!-- claim:C150 --> In the installed app, approval notifications require Web Push and Web Locks support, opt-in and notification permission. <!-- claim:C171 --> See [notification setup](#notifications). <!-- claim:C171 -->

The native Android source and its pairing and event decoding tests are in `apps/android`. <!-- claim:C151 --> Its screens cover sessions, event previews, approvals and changes. <!-- claim:C151 --> The native Android app uses HTTPS, or HTTP to an address written as local (a loopback, private, link-local or shared-range IP, a `.local` name or a name without a dot), with a warning that the connection is not encrypted. <!-- claim:C151 --> It judges an HTTP address as written, not where a name resolves, and a saved HTTP pairing sends its token to whatever answers at that address, including on another network. <!-- claim:C151 --> Open the host’s phone pairing link from a QR scanner that opens `cortex://` links, or paste it into Cortex. <!-- claim:C151 --> The client encrypts the device token with an Android Keystore key before saving it. <!-- claim:C151 -->

## The iPhone app

The SwiftUI app and its tests are in `apps/ios`. <!-- claim:C15 --> It targets iOS 17 or newer. <!-- claim:C15 --> To build it, run `xcodegen generate` in `apps/ios` and build the `Cortex` scheme. <!-- claim:C15 -->

The app keeps its host token in the Keychain. <!-- claim:C36 --> It opens `cortex://session/<id>`, `cortex://session/<id>/changes`, `cortex://race/<id>` and `cortex://new`. <!-- claim:C36 -->

The host listens on 127.0.0.1 unless you start it on another address. <!-- claim:C24 --> To connect from a phone, choose an address it can reach on a private network you control. <!-- claim:C36 --> `docs/REACH.md` is the guide for a Tailscale or WireGuard address. <!-- claim:C24 --> The host speaks plain HTTP. <!-- claim:C24 --> Do not bind a public address or forward a router port. <!-- claim:C24 -->

```sh
node packages/host/src/cli.js serve --listen ADDR --allow-host NAME
```

The iPhone app has no background push. <!-- claim:C16 -->

## Pairing a phone

Use HTTPS when pairing over a network. <!-- claim:C181 --> HTTP sends the pairing code, device token and host traffic in plaintext. <!-- claim:C181 --> An observer can read that traffic, and someone able to modify the network path can alter it. <!-- claim:C181 --> At a reverse proxy, preserve the public Host and Origin headers and allow the public host name with `--allow-host`. <!-- claim:C181 --> Check that the invitation uses the HTTPS address before opening or sharing it. <!-- claim:C181 --> Open the host page at that address with the owner token and choose **Devices**, then **Pair a device**. <!-- claim:C181 -->

You can also use the CLI with `CORTEX_HOST_URL` set to that reachable address. <!-- claim:C181 -->

```sh
CORTEX_HOST_URL=https://cortex.example node packages/host/src/cli.js pair --scopes read,approve --name "Phone"
```

Scan the QR with the iPhone Camera app to open the pairing link in Cortex, or paste the phone link into Cortex. <!-- claim:C181 --> An iPhone invitation must include `read`. <!-- claim:C181 --> For a browser, open the browser link. <!-- claim:C181 --> Each invitation expires and works once across both links. <!-- claim:C182 -->

The default scopes let the device view sessions and answer approvals. <!-- claim:C182 --> Treat `control` as trust in the host account. <!-- claim:C182 --> It can start and prompt agents in `full`, which can run actions under the host account without an approval wait. <!-- claim:C182 --> It also lets a device interrupt and close sessions, start races, and restore checkpoints. <!-- claim:C182 --> Give `admin` to devices that should list, revoke or pair devices. <!-- claim:C182 --> Request `git` by name to grant commit, push and pull request creation. <!-- claim:C254 --> Select `terminal` explicitly to run shells as the host account, which can read that account’s files and owner credentials. <!-- claim:C256 --> Revoking that device invalidates its device token, not credentials the shell could read. <!-- claim:C256 --> An admin device can grant only scopes it holds. <!-- claim:C182 --> Use **Devices** to revoke a paired token, disconnect its event streams on this host and stop starting push deliveries for it. <!-- claim:C183 -->

Use one running host per `CORTEX_HOST_HOME`. <!-- claim:C183 -->

## Memory proposals

With Cortex OS on the session host’s PATH and `control` on your browser or iPhone connection, choose **Propose to memory** after the session finishes to see the candidates and summary. <!-- claim:C220 -->
The host runs Cortex OS only when someone calls a memory operation. <!-- claim:C221 -->
`memory.propose` writes a private transcript to `<host home>/memory-out/<session-id>.jsonl` inside the account home folder and passes it to the local Cortex OS CLI to queue proposals. <!-- claim:C221 --> The export limits are 32 MiB each for the log and transcript and 4 MiB per event line. <!-- claim:C221 -->
Nothing is stored as memory without the person's review in Cortex OS. <!-- claim:C221 -->
On the host, use `cortex-os review` to review and promote proposals. <!-- claim:C220 -->
`memory.status` checks the absolute directories on the host’s PATH for the CLI and reports its version when the probe returns a recognized version. <!-- claim:C222 -->

## Several machines

Open **Hosts** in the browser to paste a browser pairing link or switch between saved hosts. <!-- claim:C184 --> The list checks `GET /v1` on each host with a three-second timeout and shows approvals pending locally on that host when available. <!-- claim:C184 --> For cross-origin use, set `browser_origins` in each host’s `config.json` to an array of the other exact HTTP or HTTPS origins it should work with and restart the hosts. <!-- claim:C185 --> When TLS terminates before the host, set `public_origin` to the exact public HTTPS origin so generated pairing links retain HTTPS. <!-- claim:C185 --> Each host still checks its allowed Host names and requires a token for authenticated calls. <!-- claim:C185 --> Manage Web Push from the paired host’s own page. <!-- claim:C184 -->

On iPhone, scan another host’s QR or choose **Add host** in the host menu to paste its link. <!-- claim:C186 --> Choose the active host in the same menu. <!-- claim:C186 --> The app keeps one Keychain item per host URL. <!-- claim:C186 -->

To link two hosts, ask the remote host’s owner to issue a device pairing with the narrowest scopes needed. <!-- claim:C187 --> Grant `read` and `control` for starting and following delegated sessions, and add `approve` only if this host should answer requests there. <!-- claim:C187 --> Claim the invitation with `devices.claim`, then give the returned token and the remote origin to `peers.add` on the calling host. <!-- claim:C187 --> Revoke the device on the remote host to invalidate its token. <!-- claim:C188 -->

Use `sessions.create` with `peer` set to the name from `peers.list` and `cwd` set to a folder on that peer. <!-- claim:C189 --> Reuse `request_id` if a delegated creation attempt ends without a reply; the calling host keeps an incomplete intent and the peer returns the same created session for that key. <!-- claim:C189 --> The calling host lists the last observed session with its peer name and forwards requests for the session, including prompts, waits, events, child creation and approval decisions. <!-- claim:C189 --> Its host-wide approval count, inbox, event feed and notifications cover local sessions only; a delegated session marked waiting names the peer where its approval inbox and notifications live. <!-- claim:C189 --> For other request-and-reply operations, `peers.call` requires `control`, the scope metadata advertised by a Cortex peer and a non-streaming safe `/v1` route. <!-- claim:C190 --> It refuses peer, device, terminal, event, chained delegation and delegated-memory operations. <!-- claim:C190 --> It returns complete peer replies, retaining JSON content type and labeling other bodies as binary, except that a successful forwarded `plans.run` or `plans.cancel` returns only `id` and `status` to a caller without `read` scope. <!-- claim:C190 --> A lost reply to a forwarded Git write, session create, spawn, close, restore or memory capture can leave its outcome unknown. <!-- claim:C190 -->

## Terminal

Open **Terminal** from the host or from a session running on that host in the browser or iPhone app. <!-- claim:C192 --> A session terminal opens only while its recorded folder identity is unchanged. <!-- claim:C193 --> For a host terminal, enter an existing folder; the host reports its canonical path once it has confirmed the terminal’s process. <!-- claim:C193 --> If it cannot confirm it, the open fails with `terminal_unavailable`; on macOS, for example, when `ps` takes longer than 1.5 seconds. <!-- claim:C193 --> The browser draws a VT100 subset with cursor movement, erasure, 16- and 256-color SGR, alternate screen and normal or application cursor keys. <!-- claim:C192 --> The iPhone app shows plain text with escape sequences stripped and follows normal or application cursor-key mode. <!-- claim:C192 -->

The `terminal` scope lets a device run interactive shells as the account running the host, read files available to that account, and access the host’s open terminals. <!-- claim:C256 --> Treat it like host-account access, not an execution boundary. <!-- claim:C256 --> The host token and host-only service variables are not copied into the shell environment, but the shell can still read account files. <!-- claim:C256 --> The owner token has it, and pairing grants it only when explicitly selected by an identity that already holds it. <!-- claim:C256 -->

The host keeps up to 256 KiB of recent output bytes in memory per open terminal and sends replay and live chunks as base64. <!-- claim:C194 --> Terminal input and output stay out of the session log. <!-- claim:C194 --> An interactive shell can still save its own command history. <!-- claim:C193 --> The supervisor attempts to stop managed PTY processes on close, shutdown or host death. <!-- claim:C194 --> Close reports success after confirming cleanup. <!-- claim:C194 --> If cleanup cannot be confirmed, the terminal stays listed with the reason and can be retried while the host is running. <!-- claim:C194 --> On Linux the supervisor can find jobs still in the verified PTY session after the shell exits, and the host can use that session for recovery after supervisor death. <!-- claim:C194 --> On macOS, a background job can outlive a supervisor that died first or survive after its ancestry can no longer be verified. <!-- claim:C194 --> A job that creates an independent process session may outlive terminal management. <!-- claim:C194 -->

Terminals try compatible system `script` programs on macOS or Linux. <!-- claim:C193 --> Open sets the PTY dimensions and supplies `COLUMNS` and `LINES`. <!-- claim:C195 --> Resize records defaults for new terminals opened without explicit dimensions and leaves the live PTY unchanged. <!-- claim:C195 --> List reports the opening dimensions even if a command such as `stty` changes the live PTY size. <!-- claim:C195 -->

## What the host does with your data

- The claim call `POST /v1/pair` accepts a one-time code in the JSON body. <!-- claim:C25 --> All other `/v1` operations require a token. <!-- claim:C25 --> Configured browser origins can preflight without a token. <!-- claim:C25 --> At startup the host requires an existing owner token entry to be a regular file. <!-- claim:C25 --> It replaces an empty or whitespace token file and omits the new token from the warning. <!-- claim:C25 --> The owner token file is mode 0600. <!-- claim:C25 --> The host stores only SHA-256 hashes of tokens it issues to paired devices in `devices.json`, also mode 0600. <!-- claim:C25 -->
- The host refuses requests with a Host header outside its supported names. <!-- claim:C37 -->
- The host has no telemetry, analytics or update check. <!-- claim:C26 --> To list models, the host contacts configured model servers and the built-in Ollama and LM Studio addresses on 127.0.0.1, unless a configured model server or ACP agent uses the ID `ollama` or `lmstudio`. <!-- claim:C26 --> A listing can come from an earlier scan while a new one runs; `agents.list` with `fresh=true` waits for a new one. <!-- claim:C26 --> When the Codex CLI is installed and answers its version check, the host also checks the built-in Ollama address, unless a configured model server or ACP agent uses the ID `codex-local`. <!-- claim:C26 --> Completions go only to the selected server. <!-- claim:C26 --> A session records that server’s address before its first completion request, and sends nothing more if that ID later names another address or an agent. <!-- claim:C26 --> A session with history saved before Cortex kept this record sends nothing. <!-- claim:C26 --> The browser and iPhone load Git status in the live Changes view of a Git checkout. <!-- claim:C26 --> When the GitHub CLI is installed, Git status runs `gh auth status`, which can make network requests. <!-- claim:C26 --> In the built-in model loop, prompts, tool definitions, tool results and the folder path go to the selected server. <!-- claim:C26 -->
- When an approval is requested, the host can send the push service an encrypted message containing only the message type, session ID and approval ID for each eligible Web Push subscription. <!-- claim:C170 --> Racer approvals go through the ordinary best-effort Web Push queue to eligible subscriptions, which can be absent, full, or fail. <!-- claim:C170 --> Race-merge requests are not sent by Web Push and are approved in the browser or the iPhone app. <!-- claim:C170 --> The iPhone Race view shows their approval card. <!-- claim:C170 -->
- Peer operations contact only the peer origins you add. <!-- claim:C191 --> Check that an origin is your Cortex host before adding it. <!-- claim:C191 --> A peer call sends its operation arguments, which can include folder paths, prompts and approval notes, plus the remote device token. <!-- claim:C191 --> Delegated session summaries copied to the calling host can retain observed prompt and message snippets. <!-- claim:C189 --> Plain HTTP does not encrypt this connection; use HTTPS or an encrypted private network for a nonloopback peer. <!-- claim:C191 --> The calling host stores the peer’s full device token in mode 0600 `peers.json`. <!-- claim:C187 -->
- Agent programs handle their own login. <!-- claim:C27 --> If an ACP session fails to open, the host may send `authenticate` with an advertised method whose id contains `cached`, `token` or `key`. <!-- claim:C27 --> Interactive sign-in stays in the agent program. <!-- claim:C27 --> For a session turn, the host starts the program with the host environment, configured overrides and any named session profile, in that order. <!-- claim:C27 --> Startup detection can run the program’s version check with the host environment alone. <!-- claim:C27 --> A profile supplies configuration folder overrides. <!-- claim:C210 --> Inherited settings and configuration can still determine login and endpoint. <!-- claim:C210 --> The program may send work to its vendor under your account. <!-- claim:C27 -->
- For a model server you add, `api_key_env` names an environment variable. <!-- claim:C28 --> Set it to a nonblank API key that is valid in an HTTP header, and the host sends it as a Bearer credential with completion requests to `{base_url}/chat/completions` and with model-list requests to `{base_url}/models`, or to the server’s `list` URL if you set one, which can be on another host. <!-- claim:C28 --> Plain HTTP does not encrypt the key or the requests. <!-- claim:C28 --> The request header is kept separate from session history. <!-- claim:C28 --> Model-server error text and output can be stored in session files. <!-- claim:C28 -->
- By default, sessions are plain text files under `~/.cortex/host/sessions`, including `session.json` and `events.jsonl`. <!-- claim:C29 --> The host also attempts a Git checkpoint of the session folder before each turn and after it completes or fails, except after a turn cut short by a host restart. <!-- claim:C200 --> A checkpoint leaves out files that .gitignore files or the repository’s .git/info/exclude ignore when it is taken, so Restore cannot bring those back. <!-- claim:C200 --> A checkpoint taken before a file was ignored still holds that file. <!-- claim:C200 --> Restoring it brings the file back once it is gone from the folder, if Restore’s other safety checks pass; while an ignored file is at that path, Restore refuses. <!-- claim:C200 --> Checkpoints are Git objects under `~/.cortex/host/checkpoints`. <!-- claim:C201 --> `CORTEX_HOST_HOME` changes the host folder. <!-- claim:C29 -->
- The built-in file tools resolve paths at the time of the call and refuse paths that resolve outside the session folder. <!-- claim:C41 --> The host rechecks the recorded folder’s identity before file I/O. <!-- claim:C41 --> The path checks assume that directory entries and links stay in place between the check and I/O. <!-- claim:C41 --> Directory listings omit `.git` and `node_modules`, show at most 300 entries without saying when more exist, show link names as entries and mark directories with a slash. <!-- claim:C41 --> Its shell commands run without a sandbox. <!-- claim:C30 --> They ask in `ask` and `edits` unless you allowed that command tool for the session. <!-- claim:C3 --> They go ahead in `full`. <!-- claim:C3 -->

## Local builds

See [Install](#install) to run the host from a source checkout or build the executable and npm tarball locally. <!-- claim:C17 --><!-- claim:C160 --> Native Android source and tests are included. <!-- claim:C151 -->

[Read the scorecard](docs/SUPERIORITY.md).

## Layout

```
packages/host/src       operations, sessions, approvals, agent adapters
packages/host/web       browser app
packages/host/test      host test suite
apps/ios                iPhone app and tests
apps/android            Android app source and tests
scripts/shots.mjs       screenshots through headless Chrome
scripts/build-site.mjs  generated site files and publish guard
site/                   public site and replay
docs/                   scorecard, claims, screenshots
```

```sh
npm test
```

MIT license. <!-- claim:C32 -->
