# Scorecard against T3 Code

The bar for this project is to be better than T3 Code. This page scores that bar row by row, and it is not met yet. Cortex is ahead on 9 rows, level on 13 and behind on 8.

Scored 2026-11-29. Cortex rows name a check you can run in this repository. T3 Code rows come from T3 Code's own README and user docs as read that day (file named in each row); where we did not read a primary source the row says "not assessed" instead of guessing.

## Not assessed

| # | Row | Cortex | T3 Code | Check |
|---|---|---|---|---|
| 30 | Sessions teach your memory, only with review | On request, Cortex exports a session transcript within its export limits and sends it to the local Cortex OS CLI to queue proposals for the person’s review. | Not assessed | Test "memory capture runs only on request and uses the exact proposal-only argv" in `packages/host/test/memory.test.js` |
| 31 | A plan you can watch run | Steps can start as sessions once the prerequisites end their first turns with `end_turn` or `stop_sequence`. The browser draws their graph with spawned children, and iPhone lists the plan steps with their states. | Not assessed | Test "plan steps wait for a completed turn and the graph shows the sessions that ran" in `packages/host/test/plans.test.js` |

Image attachments, text-to-speech, split views, and large-history performance on old hardware. We have not measured either product on these.

## Ahead today

| # | Row | Cortex | T3 Code | Check |
|---|---|---|---|---|
| 1 | Local models | Uses a built-in tool loop with Ollama, LM Studio or a configured OpenAI-compatible endpoint. A configured server can require an API key. | FAQ: "Does T3 Code support local models? No." (`docs/user/faq.md`) | Test "a local model reads a file through the built-in tools, with no account anywhere"; `docs/shots/ios-race.png` shows a real Ollama run |
| 2 | Safe default | New sessions start in `ask`. The built-in model loop asks about edits and commands unless a tool was allowed for the session. Cortex relays Claude Code requests. Usable ACP requests follow the host mode and can become prompts; automatic one-time approval requires an offered one-time choice. Cortex relays supported Codex app-server approvals with complete previews. | New threads default to Full access (`docs/user/permission-modes.md`) | `mode` default in `packages/host/src/ops.js`; tests "in ask mode an edit waits for the person" and "ACP records an automatic cancellation when full cannot select a one-time allowance" |
| 3 | Telemetry | None. No analytics, no update check | On by default, with an opt-out variable (`docs/user/telemetry.md`) | `rg -n -F "fetch(" packages/host/src` shows model server discovery and completions, the CLI and MCP client talking to the host, opt-in Web Push delivery and requests to configured peers. |
| 4 | One surface for people and agents | Routes, the host’s `/llms.txt`, OpenAPI and MCP tools use one operations list. MCP and `cortex-host call` expose request-and-reply operations. Live event feeds use HTTP. | Outside agents can connect over MCP (`docs/user/outside-agents.md`). An agent guide and OpenAPI document: not assessed | Test "llms.txt, openapi.json and MCP are generated from the one operations list" |
| 5 | Refusals an agent can act on | API refusals carry `code`, `message` and `fix`, with `field` for field errors. | Not assessed | Test "every refusal names the field and says how to fix it" |
| 6 | Race | Same task to several agents at once, a local model included, compared side by side | Not found in the docs we read | Test "a race gives the same task to several agents"; `docs/shots/web-desktop-race.png` |
| 7 | Weight | Zero runtime dependencies. The host used 67 MB and 82 MB of memory on our test machine with 15 and 6 stored sessions | Users report several GB under heavy use (issues #42557, #38239 in its tracker). That is a different load, so this is not a like-for-like benchmark | `ps -o rss= -p <pid>` on a running host |
| 8 | Log you can read | The host stores session metadata and the event log as plain text in `session.json` and `events.jsonl`. | Event-sourced store in a database (`docs/internals/01_architecture.md`) | Test "a session runs a turn" reads the files directly |
| 32 | Race, then merge | Prepare a Git branch from bounded worktree racer snapshots, then approve its pinned patch and checkout before applying it. | Frontier. No leader identified in this scorecard. | `node --test packages/host/test/merge.test.js` |

## Level

| # | Row | Both |
|---|---|---|
| 9 | Frontier agents through the vendor's own program and the person's own login | Yes |
| 10 | An Agent Client Protocol CLI can be added in config | Yes |
| 11 | Host can run on one machine without a Cortex account | Yes |
| 12 | MIT license | Yes |
| 13 | Approvals reach the phone while the app is open | Yes |
| 20 | Rollback | Retained start and end checkpoints, bounded folder comparisons between them, and restore for checkpoints with safe file and directory modes. Checks “two turns restore files without changing the project repository state”, “restore and undo preserve private file and directory modes”, and “per-turn changes compare only that turn and retain patch limits” in `packages/host/test/checkpoints.test.js`. |
| 17 | Notifications while the phone sleeps | T3 Code has mobile push. Cortex offers opt-in Web Push for the installed web app on supported phones. Native iPhone alerts are foreground only. Tests "approval push sends one encrypted POST per device with only the approval identifiers" and "the worker shows fixed notification text and sends only explicit allow or deny to the host" use a loopback push service and a simulated worker. |
| 18 | Pairing | QR pairing with a reachable LAN address and scoped device tokens. T3 Code also lists optional device approval. Cortex checks the invitation, scopes and revocation in `node --test packages/host/test/pair.test.js`. |
| 26 | Several accounts per provider | T3 Code supports this for Claude. Cortex has named configuration folders for Claude Code and Codex. Check “Claude and both Codex transports launch with the selected folder and keep unrelated configured env” in `packages/host/test/profiles.test.js`. |
| 23 | Worktree per session | T3 Code lets each thread have its own. Cortex sessions can create a worktree from HEAD when Git identifies the primary checkout and the destination is outside every checkout and Git metadata. Edits and full races use separate worktrees on the same conditions. Removal waits for agent shutdown and refuses Git locks or unforced local state. Check `session worktrees isolate agent edits and preserve the checkout`. |
| 27 | Work across machines | The clients can switch among saved hosts. Cortex delegates sessions to a named peer with a scoped device token; host-wide approval inboxes and notifications stay on the host that owns the session. Check `node --test packages/host/test/peers.test.js` for browser pairing, delegation, revocation and scope enforcement. T3 Code offers linked machines and delegated tasks. |
| 21 | Pull requests | Commit selected staged or worktree files without repository hooks or filters, push one fixed branch ref to one unrewritten remote URL without a repository Git proxy or repository HTTP proxy and extra-header settings, and open a draft or ready pull request after confirming its published head. The browser lists branch commits and shows a repository-wide diff against a base. Check `node --test packages/host/test/gitops.test.js`. |
| 22 | Terminal | In-app terminals. Cortex’s browser has a width-aware VT100 subset and its iPhone shows escape-stripped text; both follow application cursor-key mode. Close manages the PTY process group, including after the supervisor dies, but an independently re-sessioned job may outlive it. Resize does not change the listed size of an open terminal. Check `node --test packages/host/test/terminals.test.js`. |

## Behind today

| # | Row | Cortex | T3 Code | What closes it |
|---|---|---|---|---|
| 14 | iPhone app people can install | SwiftUI source and tests. Simulator screenshots in this repository. | In the App Store | App icon, export-compliance answer, App Store record, TestFlight, review |
| 15 | Android | Installable web app and native Kotlin/Compose source with pairing and event decoding tests. Native build and tests await Android toolchain verification. | Google Play | Google Play listing is the owner’s decision. |
| 16 | Desktop app and installers | Run the host from a source checkout, or build a platform-named host executable and an npm tarball together into a new local output directory. The shell installer accepts a local executable, HTTPS, or plain HTTP with an independently supplied SHA-256. | macOS, Windows, Linux apps; brew, winget, scoop and others | A public download, pending the owner's decision |
| 19 | Reach from outside the house | Bring your own private network | A managed tunnel, a Tailscale guide, managed SSH hosts | A guide first, then a built-in peer-to-peer path |
| 24 | Codex approvals | The app server starts read-only in ask. Cortex offers one-time approval for reviewable in-folder patches. Edits uses Codex’s workspace sandbox and declines explicit patch approvals. Supported command approvals require a complete preview in either mode. Trusted commands may run without asking. Full runs unrestricted. The exec JSON fallback uses its sandbox without Cortex approval prompts. | Supervised mode asks | See the Codex app-server fixture tests listed in claim C4. |
| 25 | ACP adapters without turns in the replay | ACP adapters for Grok Build, Cursor Agent and Gemini CLI. The replay contains no turns from these or the 13 registry adapters. | Lists more providers, among them Antigravity, Kiro, Pi, Muse Code | Run each to a completed turn and record it here |
| 28 | Install path | Source checkout only | Public releases every few days | A public repository and a package, both the owner's decision |
| 29 | People using it | None yet | 83,710 stars on its repository | Ship, then earn it |

## How to change a row

A row moves to "Ahead" or "Level" only with a check in this repository that passes, named in the row. A row about T3 Code changes only after reading its primary docs again and updating the date above.
