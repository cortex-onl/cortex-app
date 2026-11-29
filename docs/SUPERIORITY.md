# Scorecard against T3 Code

The bar for this project is to be better than T3 Code. This page scores that bar row by row, and it is not met yet. Cortex is ahead on 8 rows, level on 5 and behind on 16.

Scored 2026-11-29. Cortex rows name a check you can run in this repository. T3 Code rows come from T3 Code's own README and user docs as read that day (file named in each row); where we did not read a primary source the row says "not assessed" instead of guessing.

## Ahead today

| # | Row | Cortex | T3 Code | Check |
|---|---|---|---|---|
| 1 | Local models | Runs Ollama, LM Studio and any OpenAI-compatible server with a built-in tool loop, no account | FAQ: "Does T3 Code support local models? No." (`docs/user/faq.md`) | Test "a local model reads a file through the built-in tools, with no account anywhere"; `docs/shots/ios-race.png` shows a real Ollama run |
| 2 | Safe default | New sessions start in `ask`: every edit and command waits | New threads default to Full access (`docs/user/permission-modes.md`) | `mode` default in `packages/host/src/ops.js`; test "in ask mode an edit waits for the person" |
| 3 | Telemetry | None. No analytics, no update check | On by default, with an opt-out variable (`docs/user/telemetry.md`) | `grep -rn "fetch(" packages/host/src` lists three call sites, all to model servers the person configured |
| 4 | One surface for people and agents | Routes, `/llms.txt`, `/openapi.json`, MCP tools and the CLI are generated from one list | Outside agents can connect over MCP (`docs/user/outside-agents.md`). An agent guide and OpenAPI document: not assessed | Test "llms.txt, openapi.json and MCP are generated from the one operations list" |
| 5 | Refusals an agent can act on | Every error carries `code`, `message`, `fix`, and `field` when one field is wrong | Not assessed | Test "every refusal names the field and says how to fix it" |
| 6 | Race | Same task to several agents at once, a local model included, compared side by side | Not found in the docs we read | Test "a race gives the same task to several agents"; `docs/shots/web-desktop-race.png` |
| 7 | Weight | Zero dependencies. The host is about 1,800 lines and the browser app about 700. The host used 67 MB and 82 MB of memory on our test machine with 15 and 6 stored sessions | Users report several GB under heavy use (issues #42557, #38239 in its tracker). That is a different load, so this is not a like-for-like benchmark | `ps -o rss= -p <pid>` on a running host; `wc -l packages/host/src/*.js packages/host/src/agents/*.js packages/host/web/*` |
| 8 | Log you can read | A session is `session.json` plus `events.jsonl`, plain text | Event-sourced store in a database (`docs/internals/01_architecture.md`) | Test "a session runs a turn" reads the files directly |

## Level

| # | Row | Both |
|---|---|---|
| 9 | Frontier agents through the vendor's own program and the person's own login | Yes |
| 10 | Any Agent Client Protocol agent can be added | Yes |
| 11 | No account needed to use it on one machine | Yes |
| 12 | MIT license | Yes |
| 13 | Approvals reach the phone while the app is open | Yes |

## Behind today

| # | Row | Cortex | T3 Code | What closes it |
|---|---|---|---|---|
| 14 | iPhone app people can install | Builds, passes 11 tests, runs in the simulator | In the App Store | App icon, export-compliance answer, App Store record, TestFlight, review |
| 15 | Android | None | Google Play | A second client on the same operations |
| 16 | Desktop app and installers | A Node program and a browser tab that can be installed as a web app | macOS, Windows, Linux apps; brew, winget, scoop and others | A packaged binary and one install command |
| 17 | Notifications while the phone sleeps | None | Mobile push | Apple push plus a small relay the person can self-host |
| 18 | Pairing | Paste a link | QR, LAN pairing, scoped tokens, optional device approval | QR on the host page and in the terminal; per-device tokens |
| 19 | Reach from outside the house | Bring your own private network | A managed tunnel, a Tailscale guide, managed SSH hosts | A guide first, then a built-in peer-to-peer path |
| 20 | Rollback | The changes view shows the folder against its last commit | Checkpoints per turn with rollback, per-turn diffs | A checkpoint ref per turn and a restore operation |
| 21 | Pull requests | None | Commit, push, open and review pull requests in the app | Operations for commit, push, open; a review screen |
| 22 | Terminal | None | Terminals in the app | A terminal operation with its own approval scope |
| 23 | Worktree per session | Only in races | Each thread can have its own | A `worktree` field on `sessions.create` |
| 24 | Codex approvals | By sandbox per mode | Supervised mode asks | Drive Codex through its app server |
| 25 | Built-in providers we have not run | Grok Build, Cursor Agent and Gemini CLI start but no turn has completed on our machine (account state); 13 registry agents are untested | Lists more providers, among them Antigravity, Kiro, Pi, Muse Code | Run each to a completed turn and record it here |
| 26 | Several accounts per provider | One login per program | Supported for Claude | A per-session environment block |
| 27 | Work across machines | One host per client pairing | Linked machines and delegated tasks | Several pairings in the clients; host-to-host calls |
| 28 | Install path | Source checkout only | Public releases every few days | A public repository and a package, both the owner's decision |
| 29 | People using it | None yet | 83,710 stars on its repository | Ship, then earn it |

## Not assessed

Image attachments, text-to-speech, split views, and large-history performance on old hardware. We have not measured either product on these.

## How to change a row

A row moves to "Ahead" or "Level" only with a check in this repository that passes, named in the row. A row about T3 Code changes only after reading its primary docs again and updating the date above.
