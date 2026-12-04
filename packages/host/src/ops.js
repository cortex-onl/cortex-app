// HTTP routes, OpenAPI and the host guide use this list. MCP tools and the CLI's call
// command use its request-and-reply operations. Live event feeds use HTTP.
import { hostname } from 'node:os';
import { MODES, racerSpec } from './hub.js';
import { PROFILE_KEYS } from './profiles.js';
import { detectAgents } from './agents/index.js';
import { CODEX_PATCH } from './agents/codex-approval.js';
import { DEVICE_SCOPES } from './devices.js';
import { MAX_ACTIVE_PLAN_STEPS, MAX_PLAN_STEPS, Plans } from './plans.js';
import { spawnSession } from './spawn.js';
import { changes } from './changes.js';
import { Memory } from './memory.js';
import { RaceMerges } from './merge.js';
import { inspect } from './worktrees.js';
import { forbidden } from './peers.js';
import { ApiError, VERSION } from './util.js';

const PEER_NAME = { type: 'string', required: true, in: 'path', description: 'The configured peer name.' };
const ID = (what) => ({ type: 'string', required: true, in: 'path', description: `The ${what} id.` });

const profileName = { type: 'string', required: true, in: 'path', description: 'The profile name, using letters, digits, underscores or hyphens.' };
const profileChoice = { type: 'string', schema: { minLength: 1 }, description: 'A nonempty profile name from profiles.list for this agent. Omit to use the agent default.' };
const PLAN_STEP = {
  type: 'object',
  required: ['id', 'title', 'agent', 'mode', 'prompt', 'after'],
  properties: {
    id: { type: 'string', description: 'An id unique within the plan.' },
    title: { type: 'string' },
    agent: { type: 'string', description: 'An agent id from agents.list.' },
    mode: { type: 'string', enum: MODES },
    prompt: { type: 'string' },
    cwd: { type: 'string', description: 'Existing folder resolved when saving. Defaults to the working directory of the host process.' },
    worktree: { type: 'boolean', description: 'Create a separate git worktree for this step.' },
    after: { type: 'array', items: { type: 'string' }, description: 'Step ids whose first turns must finish with end_turn or stop_sequence.' },
  },
};

const terminalSize = (description) => ({ type: 'integer', strict: true, minimum: 1, maximum: 1000, description,
  fix: 'Send a whole number between 1 and 1000.' });
const TERMINAL_SIZE = {
  cols: terminalSize('Columns to set on a new PTY and pass to its shell as COLUMNS.'),
  rows: terminalSize('Rows to set on a new PTY and pass to its shell as LINES.'),
};

export { CODEX_PATCH };

export const OPS = [
  { name: 'host.info', method: 'GET', scope: 'read', path: '/v1', summary: 'What this host is, which agents passed detection, and local sessions and approvals that need attention.', input: {} },
  { name: 'agents.list', method: 'GET', scope: 'read', path: '/v1/agents', summary: 'Known adapters and model lists. A CLI must pass detection to be available. A turn can still fail if it is signed out or the account cannot run it. Unavailable registry entries are omitted.',
    input: { fresh: { type: 'boolean', description: 'Detect again instead of using the result from the last 30 seconds.' } } },
  { name: 'profiles.list', method: 'GET', scope: 'read', path: '/v1/profiles', summary: 'List saved profile names, agents, folder paths and the configuration keys shown for each agent.', input: {} },
  { name: 'profiles.set', method: 'PUT', scope: 'admin', path: '/v1/profiles/{name}', summary: 'Save configuration folder overrides in a named profile. A name or folder value is refused when it contains AKIA, ASIA, ghp_, github_pat_ or -----BEGIN in that case, or when sk- starts a token. Inside one path segment, a run of 32 or more letters, digits, plus signs, equals signs, underscores or hyphens is refused unless it is lowercase words joined by single hyphens. Across slashes, a run of 32 or more base64 characters is refused when it contains + or =, or when two or more slash parts mix capital letters with lowercase letters or digits. HOME changes everything the agent reads from its home directory. The agent can still use inherited settings for login and endpoints.',
    input: { name: profileName, agent: { type: 'string', required: true, description: 'The CLI agent id from agents.list.' },
      env: { type: 'object', required: true, description: 'Existing configuration folders separate from open workspaces. The host lists agent-specific keys in profiles.list. The supported keys are ' + PROFILE_KEYS.join(', ') + '.',
        schema: { minProperties: 1, properties: Object.fromEntries(PROFILE_KEYS.map((key) => [key, { type: 'string' }])), additionalProperties: false } } } },
  { name: 'profiles.delete', method: 'DELETE', scope: 'admin', path: '/v1/profiles/{name}', summary: 'Delete a profile after all sessions using it have closed.', input: { name: profileName } },
  { name: 'sessions.create', method: 'POST', scope: 'control', path: '/v1/sessions', summary: 'Start a session with one agent in one folder. With "prompt" the first turn starts at once.',
    input: {
      agent: { type: 'string', required: true, description: 'An agent id from agents.list, for example claude, codex, grok, cursor, gemini, opencode, ollama.' },
      cwd: { type: 'string', required: true, description: 'Absolute path of a workspace separate from saved profile folders.' },
      profile: { ...profileChoice, preserveSupplied: true },
      prompt: { type: 'string', description: 'The first message. Leave out to create an idle session.' },
      model: { type: 'string', description: 'Model name. For adapters that need a model, omit to use the configured or first detected model. Other CLIs choose their own default.' },
      mode: { type: 'string', enum: MODES, default: 'ask', description: `For the built-in model loop, ask prompts for edits and commands, and edits allows file edits. Claude Code submits actions when it asks for permission. Usable ACP requests follow the host mode and can become prompts; automatic allowance requires an offered one-time choice. The host skips built-in model loop, Claude Code and ACP prompts in full or for tools allowed for the session. The Codex app server starts read-only in ask, allows sandboxed workspace writes in edits and runs unrestricted in full. ${CODEX_PATCH} Cortex shows the patch. Cortex rechecks the paths when you allow. A process that can already write there could still change the paths after that check. Cortex declines explicit patch requests in edits. Cortex shows supported Codex app-server command approvals and human checkpoints. Trusted Codex commands can run without asking. The exec JSON fallback runs without Cortex approval prompts. Cortex requests the selected mode’s sandbox. Local Codex settings and configured arguments can override it. Full runs without an approval wait. In ask and edits, Cortex asks Codex to turn web search off and to start no MCP servers on app-server thread start, on thread resume, and on the exec JSON fallback. This app-server protocol has no approval for an MCP tool call. Cortex stops the turn when it sees a web search or MCP tool item in ask or edits and records a warning. Full keeps Codex\'s web search and MCP server defaults. In edits, the app server records a completed file change only when the session folder still has the device and inode saved when the session was created, every parent of a changed path is a real directory, an added or updated path (for a move, its new path) is a regular file with one link, and a deleted path (for a move, its old path) is either gone or still a regular file with one link. The exec JSON fallback records each file change Codex reports after the device and inode check and the link check, without that path check. Cortex checks the device and inode saved when the session was created before the Codex transport starts, before each turn, and when recording an edit, and does not replace that saved identity. In ask and edits, if a file change reported by Codex in either transport names a hard link or symbolic link in any path component inside the session folder, Cortex stops the turn and records a warning, because Codex may have written through that link before Cortex saw the change.` },
      title: { type: 'string', description: 'A short name for the session.' },
      worktree: { type: 'boolean', default: false, description: 'Create a worktree from HEAD when Git identifies the primary checkout and the host worktree directory is outside every checkout and Git metadata.' },
      branch: { type: 'string', description: 'New branch name for the worktree. Defaults to cortex/<session-id>.' },
      peer: { type: 'string', description: 'Create the session on this configured peer. The folder must exist there.' },
      request_id: { type: 'string', description: 'Idempotency key for delegated creation. Reuse it to reconcile an incomplete attempt.' },
      _delegation_id: { type: 'string', description: 'Host-to-host idempotency key. Direct clients should not send it.' },
    } },
  { name: 'folders.inspect', method: 'GET', scope: 'read', path: '/v1/folders/inspect', summary: 'Check whether a folder is in a git working tree.', input: { cwd: { type: 'string', required: true, description: 'Folder to inspect.' } } },
  { name: 'sessions.list', method: 'GET', scope: 'read', path: '/v1/sessions', summary: 'Local sessions and last observed delegated sessions, most recently active first. Peer callers see local sessions.',
    input: { state: { type: 'string', enum: ['idle', 'running', 'waiting', 'closed'], description: 'Only sessions in this state. waiting means an approval is pending.' }, limit: { type: 'integer', default: 200, description: 'How many to return.' } } },
  { name: 'sessions.get', method: 'GET', scope: 'read', path: '/v1/sessions/{id}', summary: 'One session with its state, usage and last message.', input: { id: ID('session') } },
  { name: 'sessions.prompt', method: 'POST', scope: 'control', path: '/v1/sessions/{id}/turns', summary: 'Send a message to an idle session. Returns at once; follow with sessions.wait.',
    input: { id: ID('session'), text: { type: 'string', required: true, description: 'The message for the agent.' } } },
  { name: 'sessions.wait', method: 'GET', scope: 'read', path: '/v1/sessions/{id}/wait', summary: 'Block until the session needs attention: the turn finished or failed, or an approval is pending. The call for agents and scripts.',
    input: { id: ID('session'), after: { type: 'integer', default: 0, description: 'Only consider events after this sequence number. Use next_after from the previous answer.' }, timeout_s: { type: 'integer', default: 60, description: 'Give up after this many seconds (1 to 600) and return reason "timeout".' } } },
  { name: 'sessions.events', method: 'GET', scope: 'read', path: '/v1/sessions/{id}/events', stream: true, summary: 'Read the session log after the event cursor. Delegated sessions also have a separate cursor for local Git outcome warnings. Request text/event-stream to replay and follow live events.',
    input: { id: ID('session'), after: { type: 'integer', default: 0, description: 'Return events after this sequence number.' }, limit: { type: 'integer', default: 1000, description: 'How many session events to return (JSON only).' },
      after_outcome: { type: 'integer', strict: true, minimum: 0, description: 'Delegated Git warnings after this cursor. For JSON, continue from next_after_outcome.' },
      outcome_limit: { type: 'integer', strict: true, minimum: 1, maximum: 1000, description: 'How many delegated Git warnings to return in the outcomes list (JSON only, default 100).' } } },
  { name: 'sessions.changes', method: 'GET', scope: 'read', path: '/v1/sessions/{id}/changes', summary: 'List changes in a Git checkout since its last commit, or against an empty tree before the first commit, or between two checkpoints, which can include edits from outside the turn. Without a turn, a folder outside Git returns no patch. Return a bounded patch and explain when it is incomplete. A working-tree comparison uses raw file contents and skips submodule diffs. A cone sparse checkout compares skip-worktree entries by their staged contents, not their working-tree files, and lists changes inside the session folder. Untracked files are included unless the repository’s .gitignore files or .git/info/exclude ignore them; an excludes file set in Git configuration is not read. A rename is shown as a deletion and an addition. Skip-worktree paths are not deletions. A .git file or link that names another repository is not a repository. A registered linked worktree still compares that worktree.',
    input: { id: ID('session'), max_bytes: { type: 'integer', default: 200000, description: 'Limit the patch to about this many characters. The patch also includes at most 40 new files. Incomplete patches set "truncated".' },
      turn: { type: 'integer', strict: true, description: 'Compare the folder at this turn’s start and end checkpoints. Omit to review a Git checkout’s changes since its last commit, or against an empty tree before the first commit.' } } },
  { name: 'git.status', method: 'GET', scope: 'read', path: '/v1/sessions/{id}/git', summary: 'Read the branch, upstream, available ahead and behind counts, staged and unstaged files, five recent commits, and GitHub CLI sign-in status. The sign-in check runs `gh auth status`, which can contact the GitHub hosts the CLI is signed in to.',
    input: { id: ID('session') } },
  { name: 'git.commit', method: 'POST', scope: 'git', path: '/v1/sessions/{id}/git/commits', summary: 'Commit named files in the session folder, preferring staged versions. Refuse while a Git operation such as a merge or rebase is in progress.',
    input: { id: ID('session'), message: { type: 'string', required: true, strict: true, schema: { minLength: 1, maxLength: 5000 }, description: 'Commit message, 1 to 5000 characters.' },
      paths: { type: 'array', required: true, strict: true, items: { type: 'string' }, schema: { minItems: 1 }, description: 'At least one individual file path in the session folder. Repeat --paths for multiple files with the CLI.' } } },
  { name: 'git.push', method: 'POST', scope: 'git', path: '/v1/sessions/{id}/git/push', summary: 'Push one branch ref to one configured destination with sending hooks disabled. Local receivers can run their own hooks. For a local destination, Cortex checks the folder before and after Git receives the push; a process that can write in that folder while the push runs can still send it to another repository, and Cortex can still report the push as succeeded.',
    input: { id: ID('session'), remote: { type: 'string', strict: true, description: 'Configured remote name. Defaults to the remote in the branch’s `branch.<name>.remote` setting, or origin when that is unset. A setting that is empty or cannot be read is refused with `no_remote`, and a local remote (`.`) requires an explicit remote.' },
      branch: { type: 'string', strict: true, description: 'Local branch name. Defaults to the current branch.' } } },
  { name: 'git.pr', method: 'POST', scope: 'git', path: '/v1/sessions/{id}/git/pulls', summary: 'Open a pull request with the host’s signed-in GitHub CLI for the verified GitHub host and repository after checking the exact published branch ref.',
    input: { id: ID('session'), title: { type: 'string', required: true, strict: true, description: 'Pull request title.' },
      body: { type: 'string', strict: true, default: '', description: 'Pull request description.' },
      base: { type: 'string', strict: true, description: 'Base branch. Defaults to the GitHub repository’s default branch.' },
      draft: { type: 'boolean', default: true, strict: true, description: 'Open as a draft.' } } },
  { name: 'git.review', method: 'GET', scope: 'read', path: '/v1/sessions/{id}/git/review', summary: 'Read the repository branch’s commits and repository-wide bounded patch against a locally available base.',
    input: { id: ID('session'), base: { type: 'string', strict: true, description: 'Base branch name. Defaults to the local remote-tracking HEAD.' },
      max_bytes: { type: 'integer', default: 200000, description: 'Limit the patch to about this many characters.' } } },
  { name: 'sessions.checkpoints', method: 'GET', scope: 'read', path: '/v1/sessions/{id}/checkpoints', summary: 'List the retained checkpoints for this session and whether checkpoint storage is available.',
    input: { id: ID('session') } },
  { name: 'sessions.purge_checkpoints', method: 'DELETE', scope: 'admin', path: '/v1/sessions/{id}/checkpoints',
    summary: 'Delete this session’s stored checkpoint files and undo history from the host.', input: { id: ID('session') } },
  { name: 'sessions.restore', method: 'POST', scope: 'control', path: '/v1/sessions/{id}/restore', summary: 'Restore checkpointed files in the original session folder after saving a current checkpoint. Return the saved checkpoint number as saved_as.',
    input: { id: ID('session'), turn: { type: 'integer', required: true, strict: true, description: 'The checkpoint’s turn number or a saved_as number from a previous restore.' },
      at: { type: 'string', enum: ['start', 'end'], default: 'start', description: 'The checkpoint at the start or end of the specified turn. Use start for saved_as.' } } },
  { name: 'sessions.interrupt', method: 'POST', scope: 'control', path: '/v1/sessions/{id}/interrupt', summary: 'Request interruption of the current turn and cancel its pending approvals. On macOS and Linux, send one SIGTERM to the current built-in model command’s process group and return immediately.', input: { id: ID('session') } },
  { name: 'sessions.close', method: 'DELETE', scope: 'control', path: '/v1/sessions/{id}', summary: 'Close the session and wait for the agent to stop before reporting success. On macOS and Linux, wait for a built-in model command’s process group and send SIGKILL if it is still running. A process that left the group can keep running. The log stays on disk.', input: { id: ID('session'), worktree: { type: 'string', enum: ['keep', 'remove'], default: 'keep', description: 'Keep the session worktree, or remove it when unused, unlocked and on a branch.' }, force: { type: 'boolean', default: false, description: 'Allow removal with uncommitted changes, ignored files or populated submodule folders.' } } },
  { name: 'sessions.spawn', method: 'POST', scope: 'control', path: '/v1/sessions/{id}/children', summary: 'Create a child session up to three spawn links from its root. The child inherits the parent mode or uses a stricter one. A child of the same agent inherits the parent profile when profile is omitted only if that saved profile is still the one the parent used. If it was replaced, name the profile. An unknown profile is refused, and a profile for another agent is refused. A forwarded spawn that uses a profile needs a peer that advertises identity-bound profile spawning, which this version does.',
    input: {
      id: ID('parent session'),
      agent: { type: 'string', description: 'An agent id from agents.list. Defaults to the parent agent.' },
      profile: { ...profileChoice, preserveSupplied: true, description: 'A nonempty profile name from profiles.list for this agent. Omit to inherit the parent profile when the child uses the same agent and that saved profile is still the one the parent used. If it was replaced, name the profile. An unknown profile is refused, and a profile for another agent is refused. A forwarded spawn that uses a profile needs a peer that advertises identity-bound profile spawning, which this version does.' },
      cwd: { type: 'string', description: 'Folder for the child. Omit to use the parent folder if its recorded identity still matches.' },
      mode: { type: 'string', enum: MODES, description: 'The child approval mode. Omit to inherit the parent mode.' },
      prompt: { type: 'string', description: 'First message. Omit to create an idle child.' },
      title: { type: 'string', description: 'A short name for the child.' },
      model: { type: 'string', description: 'Model name. Defaults to the parent model when using the same agent.' },
      worktree: { type: 'boolean', default: false, description: 'Create a separate git worktree for the child.' },
    } },
  { name: 'sessions.graph', method: 'GET', scope: 'read', path: '/v1/graph', summary: 'Get sessions with their current state and links between recorded plan sessions and spawned children.',
    input: { plan: { type: 'string', description: 'Limit the graph to this plan and descendants of its sessions. Omit for the whole host.' } } },
  { name: 'plans.create', method: 'POST', scope: 'control', path: '/v1/plans', summary: 'Save a plan with steps and an acyclic list of prerequisites for each step.',
    input: {
      title: { type: 'string', required: true, description: 'A short name for the plan.' },
      steps: { type: 'array', required: true, items: PLAN_STEP, schema: { maxItems: MAX_PLAN_STEPS }, description: `Up to ${MAX_PLAN_STEPS} steps with id, title, agent, mode, prompt and an after list of prerequisite step ids.` },
    } },
  { name: 'plans.run', method: 'POST', scope: 'control', path: '/v1/plans/{id}/run', summary: `Start a saved plan once. At most ${MAX_ACTIVE_PLAN_STEPS} plan first turns are scheduled at a time across the host. Each prerequisite must finish its first turn with end_turn or stop_sequence. Without read scope, return only the plan id and status.`,
    input: { id: ID('plan') } },
  { name: 'plans.get', method: 'GET', scope: 'read', path: '/v1/plans/{id}', summary: 'Get a plan with step states, session ids and any step errors.',
    input: { id: ID('plan') } },
  { name: 'plans.list', method: 'GET', scope: 'read', path: '/v1/plans', summary: 'List saved plans and their step states, newest first.', input: {} },
  { name: 'plans.cancel', method: 'POST', scope: 'control', path: '/v1/plans/{id}/cancel', summary: 'Cancel a plan, request interruption of its active steps and keep completed steps. Without read scope, return only the plan id and status.',
    input: { id: ID('plan') } },
  { name: 'permissions.list', method: 'GET', scope: 'read', path: '/v1/permissions', summary: 'Approval requests waiting on this host. For a delegated session, switch to its peer or use sessions.wait.', input: {} },
  { name: 'permissions.decide', method: 'POST', scope: 'approve', path: '/v1/permissions/{id}', summary: 'Answer an approval request.',
    input: { id: ID('approval request'), decision: { type: 'string', required: true, enum: ['allow', 'allow_session', 'deny'], description: 'Use a choice from the pending request’s decisions when present. For Codex and ACP, allow_session uses the agent’s offered session or persistent choice. For other agents, allow_session allows the tool for the rest of the session. Allow approves this once. ACP deny cancels the request when the agent offers no one-time refusal.' }, note: { type: 'string', description: 'A denial note sent to Claude Code or the built-in model loop.' },
      session: { type: 'string', description: 'Require this approval to belong to the given session ID.' } } },
  { name: 'races.create', method: 'POST', scope: 'control', path: '/v1/races', summary: 'Give the same prompt to two or more agents at once and compare. In edits and full, each racer gets its own worktree when the git repository has a commit, Git identifies its primary checkout, and the host worktree directory is outside every checkout and Git metadata. In ask, racers share the folder and use their usual approval rules.',
    input: {
      prompt: { type: 'string', required: true, description: 'The task every agent receives.' },
      cwd: { type: 'string', required: true, description: 'Absolute path of a project folder separate from saved profile folders.' },
      agents: { type: 'array', required: true, description: 'Racers as agent ids, agent:model strings, or objects with agent and optional model and profile fields.',
        items: { oneOf: [{ type: 'string' }, { type: 'object', required: ['agent'],
          properties: { agent: { type: 'string' }, model: { type: 'string' }, profile: { type: profileChoice.type, ...profileChoice.schema, description: profileChoice.description } } }] } },
      mode: { type: 'string', enum: MODES, default: 'ask', description: 'The approval mode for every racer.' },
    } },
  { name: 'races.list', method: 'GET', scope: 'read', path: '/v1/races', summary: 'Races on this host, newest first.', input: {} },
  { name: 'races.get', method: 'GET', scope: 'read', path: '/v1/races/{id}', summary: 'One race with the state and last message of each racer.', input: { id: ID('race') } },
  { name: 'races.compare', method: 'GET', scope: 'read', path: '/v1/races/{id}/compare', summary: 'Compare one bounded racer snapshot at a time with the race base and list the files each pair changed in common. Non-UTF-8 text patches are refused by name.',
    input: { id: ID('race') } },
  { name: 'races.merge', method: 'POST', scope: 'control', path: '/v1/races/{id}/merge', summary: 'Build a Git branch from selected racer changes and return its patch or the files that conflict.',
    input: { id: ID('race'), pick: { type: 'array', required: true, items: { type: 'object', required: ['racer'],
      properties: { racer: { type: 'string' }, files: { type: 'array', items: { type: 'string' } } } },
      description: 'Each entry names a racer session id. Omit files to take all its changes, or list paths from races.compare.' },
      message: { type: 'string', required: true, description: 'Commit message for the selected changes.' } } },
  { name: 'races.apply', method: 'POST', scope: 'control', path: '/v1/races/{id}/apply', summary: 'Request approval showing the checkout and pinned patch before merging the built race branch. Every application requires approval and a conservatively clean checkout. Apply can refuse a path marked for Git’s union driver when both sides edit it.',
    input: { id: ID('race'), sha: { type: 'string', description: 'The expected merge commit from races.get, if already shown to the reviewer.' } } },
  { name: 'push.key', method: 'GET', scope: 'read', path: '/v1/push/key', summary: 'Validate the HTTPS or single-mailbox mailto VAPID contact and get the base64url public key for browser push.', input: {} },
  { name: 'push.subscribe', method: 'POST', scope: 'approve', path: '/v1/push/subscriptions', summary: 'Register a device for approval notifications within the host and credential limits.', input: {
    endpoint: { type: 'string', required: true, description: 'The browser push subscription endpoint.' },
    keys: { type: 'object', required: true, description: 'The browser subscription keys as an object with base64url p256dh and auth fields.',
      schema: { properties: { p256dh: { type: 'string' }, auth: { type: 'string' } }, required: ['p256dh', 'auth'] } },
    name: { type: 'string', description: 'An optional name of up to 128 characters for the device.' },
    registration_id: { type: 'string', description: 'Optional browser enrollment ID, push_ followed by 32 lowercase hexadecimal digits. It becomes the subscription ID.' },
  } },
  { name: 'push.list', method: 'GET', scope: 'read', path: '/v1/push/subscriptions', summary: 'List subscription IDs, endpoint origins and device names for this token. Eligible subscriptions visible to this token are included. This token\'s own ineligible subscriptions are included with eligible set to false. Another credential\'s ineligible subscriptions are omitted.', input: {} },
  { name: 'push.unsubscribe', method: 'DELETE', scope: 'approve', path: '/v1/push/subscriptions/{id}', summary: 'Remove a device from push notifications.', input: { id: ID('push subscription') } },
  { name: 'push.test', method: 'POST', scope: 'approve', path: '/v1/push/test', summary: 'Attempt a test notification for the eligible subscriptions of this device or across credentials with the owner token, and count push-service responses and request failures. The sent count records HTTP 2xx responses from the service. A credential can start one delivery batch every five seconds.', input: {} },
  { name: 'terminals.open', method: 'POST', scope: 'terminal', path: '/v1/terminals', summary: 'Open an interactive shell in a session folder or an existing folder. Returns the terminal ID, folder, shell and process ID.',
    input: {
      session_id: { type: 'string', description: 'Open in a session running on this host. Takes precedence over cwd.' },
      cwd: { type: 'string', description: 'An existing folder on the host. Required when session_id is omitted.' },
      ...TERMINAL_SIZE,
    } },
  { name: 'terminals.write', method: 'POST', scope: 'terminal', path: '/v1/terminals/{id}/input', bodyOnly: true, summary: 'Send up to 64 KiB of UTF-8 input to an open terminal.',
    input: { id: ID('terminal'), data: { type: 'string', strict: true, allowEmpty: true, required: true, description: 'Terminal input in the JSON body.', fix: 'Send data as a JSON string.' } } },
  { name: 'terminals.output', method: 'GET', scope: 'terminal', path: '/v1/terminals/{id}/output', stream: true, streamOnly: true, summary: 'Stream terminal output over HTTP as text/event-stream with base64 data objects. Replays up to the last 256 KiB, then streams live output.',
    input: { id: ID('terminal') } },
  { name: 'terminals.resize', method: 'POST', scope: 'terminal', path: '/v1/terminals/{id}/size', summary: 'Record columns and rows for a later terminal opened without them. The live PTY is unchanged. List reports the opening dimensions.',
    input: { id: ID('terminal'), cols: { ...TERMINAL_SIZE.cols, required: true }, rows: { ...TERMINAL_SIZE.rows, required: true } } },
  { name: 'terminals.close', method: 'DELETE', scope: 'terminal', path: '/v1/terminals/{id}', summary: 'Close a terminal after confirming its managed PTY processes stopped. If cleanup cannot be confirmed, the terminal stays listed for retry. On Linux the host can retry when it can verify the original PTY session. On macOS, a background job can outlive a supervisor that died first or survive after its ancestry can no longer be verified. A job that creates an independent session may outlive close.',
    input: { id: ID('terminal') } },
  { name: 'terminals.list', method: 'GET', scope: 'terminal', path: '/v1/terminals', summary: 'List open terminals and those still closing or whose cleanup could not be confirmed.',
    input: {} },
  { name: 'devices.pair', method: 'POST', scope: 'admin', path: '/v1/devices/pairings', summary: 'Create an expiring, single-use pairing code, phone and browser links, and a QR for the phone link.',
    input: { name: { type: 'string', description: 'A label for the device.' },
      scopes: { type: 'array', items: { type: 'string', enum: DEVICE_SCOPES }, default: ['read', 'approve'], description: 'Scopes to grant. A device can grant only scopes it holds. Control grants host-account trust and can start agents in full mode. Approve can allow requested agent actions. Request git explicitly for commit, push and pull request operations. Terminal runs as the host account and can read that account’s files and owner credentials; revoking the device invalidates only its device token.' },
      ttl_s: { type: 'integer', minimum: 1, maximum: 3600, default: 600, description: 'How many seconds the pairing code is valid.' } } },
  { name: 'devices.claim', method: 'POST', scope: 'admin', path: '/v1/pair', summary: 'Exchange a pairing code for its device token and scopes once.',
    input: { code: { type: 'string', required: true, description: 'The single-use pairing code.' }, name: { type: 'string', description: 'A label for the device that is claiming the code.' } } },
  { name: 'devices.list', method: 'GET', scope: 'admin', path: '/v1/devices', summary: 'List paired devices and their scopes and activity. A revocation date saved in the device list is returned without reading the revocation marker. Otherwise a marker file holding a valid date supplies the date, and a marker that cannot be checked, is not a regular file or holds no valid date is revocation_unavailable and has no date.', input: {} },
  { name: 'devices.revoke', method: 'DELETE', scope: 'admin', path: '/v1/devices/{id}', summary: 'Revoke a device token, disconnect its active event streams on this host and stop starting push deliveries for it.', input: { id: ID('device') } },
  { name: 'memory.status', method: 'GET', scope: 'read', path: '/v1/memory', summary: 'Report whether the memory CLI is in an absolute directory on PATH and its version if recognized.', input: {} },
  { name: 'memory.propose', method: 'POST', scope: 'control', path: '/v1/sessions/{id}/memory', summary: 'Queue memory proposals from a local session with no turn in progress, within the export limits, and return the candidates and summary.',
    input: { id: ID('session') } },
  { name: 'peers.add', method: 'PUT', scope: 'admin', path: '/v1/peers/{name}', summary: 'Register or update a Cortex peer using its device token.',
    input: { name: PEER_NAME, url: { type: 'string', required: true, description: 'HTTP or HTTPS origin of the peer.' },
      token: { type: 'string', required: true, description: 'The peer device token. Send it in the JSON body.' } } },
  { name: 'peers.list', method: 'GET', scope: 'read', path: '/v1/peers', summary: 'List peer names, URLs and last reach results.', input: {} },
  { name: 'peers.remove', method: 'DELETE', scope: 'admin', path: '/v1/peers/{name}', summary: 'Remove a configured peer.', input: { name: PEER_NAME } },
  { name: 'peers.call', method: 'POST', scope: 'control', path: '/v1/peers/{name}/call', summary: 'Forward a non-streaming Cortex operation on a safe /v1 route advertised with recognized scope metadata by the peer. Peer, device, terminal, event, chained delegation and delegated-memory operations are excluded. Complete replies retain the peer status and body, and non-JSON bodies use application/octet-stream. A lost reply to a forwarded Git write, session create, spawn, close, restore or memory capture can leave its outcome unknown.',
    input: { name: PEER_NAME, op: { type: 'string', required: true, description: 'An eligible operation ID from the peer’s OpenAPI document.' },
      input: { type: 'object', required: true, description: 'The peer operation’s input, including any path parameters.' } } },
  { name: 'events.feed', method: 'GET', scope: 'read', path: '/v1/events', stream: true, streamOnly: true, summary: 'An HTTP-only live stream (text/event-stream) of new stored events from sessions owned by this host.', input: {} },
];

// A claim is authorized by its invitation code.
export function isPairingClaim(op) {
  return op?.name === 'devices.claim' && op.method === 'POST' && op.path === '/v1/pair';
}

/** Bind each operation name to the function that performs it. */
export function bindOps({ hub, adapters, config, push, devices, peers, delegated, terminals }) {
  const raceMerges = new RaceMerges(hub);
  const memory = new Memory(hub);
  /** A local agent named without a model gets the largest one installed. Vendor agents choose their own. */
  async function defaultModel(agentId) {
    const adapter = adapters.get(agentId);
    if (!adapter?.needs_model) return undefined;
    const found = (await detectAgents(adapters, config)).find((a) => a.id === agentId);
    const model = config.agents?.[agentId]?.model || found?.models?.[0];
    if (!model) {
      throw new ApiError(400, 'missing_field', `${adapter.label} needs a model and none was found on this machine.`,
        'Send "model", or install one first (for Ollama: `ollama pull <model>`), then call agents.list with fresh=true.', 'model');
    }
    return model;
  }

  const delegatedCreates = new Map();
  const createSession = async (input, parent, context = {}) => {
    const key = input._delegation_id;
    if (key) {
      if (!context.fromPeer || !/^delegate_[a-f0-9]{12}$/.test(key)) throw forbidden();
      const scoped = `${context.identity.id}:${key}`;
      const existing = [...hub.sessions.values()].find((session) => session.delegation_id === scoped);
      if (existing) return hub.view(existing);
      if (delegatedCreates.has(scoped)) return delegatedCreates.get(scoped);
      const pending = createSession({ ...input, _delegation_id: undefined, delegation_id: scoped }, parent, context);
      delegatedCreates.set(scoped, pending);
      try { return await pending; } finally { delegatedCreates.delete(scoped); }
    }
    if (!Object.hasOwn(input, 'expected_profile_id')) hub.profiles.envFor(input.profile, input.agent);
    return hub.createSession({ ...input, model: input.model || await defaultModel(input.agent) }, parent);
  };
  const plans = new Plans(hub, defaultModel);

  return {
    'host.info': async (_input, { fromPeer, identity } = {}) => {
      const agents = await detectAgents(adapters, config);
      const sessions = hub.list({ limit: 100000, localOnly: fromPeer });
      return {
        name: 'cortex-host', version: VERSION, machine: hostname(), scopes: identity?.scopes,
        docs: { for_agents: '/llms.txt', openapi: '/openapi.json' },
        modes: MODES, agents_ready: agents.filter((a) => a.available).map((a) => a.id),
        counts: {
          sessions: sessions.length, running: sessions.filter((s) => s.state === 'running').length,
          waiting: sessions.filter((s) => s.state === 'waiting').length, pending_permissions: hub.pending().length,
        },
      };
    },
    'agents.list': async ({ fresh }) => ({ agents: await detectAgents(adapters, config, { fresh }) }),
    'profiles.list': (_input, { identity }) => ({ ...hub.profiles.list(), can_manage: identity.scopes.includes('admin') }),
    'profiles.set': (input) => hub.profiles.set(input),
    'profiles.delete': ({ name }) => hub.profiles.delete(name),
    'sessions.create': (input, context) => input.peer ? delegated.create(input, context) : createSession(input, undefined, context),
    'folders.inspect': async ({ cwd }) => inspect(cwd),
    'sessions.list': async (input, { fromPeer } = {}) => ({ sessions: hub.list({ ...input, localOnly: fromPeer }) }),
    'sessions.get': async ({ id }) => hub.view(hub.must(id)),
    'sessions.prompt': async ({ id, text }) => hub.prompt(id, text),
    'sessions.wait': async ({ id, after, timeout_s }) => hub.wait(id, { after, timeout_s }),
    'sessions.events': async ({ id, after, limit }) => { hub.must(id); const events = hub.store.readEvents(id, after, limit); return { events, next_after: events.length ? events[events.length - 1].seq : after }; },
    'sessions.changes': async ({ id, max_bytes, turn }) => {
      const session = hub.must(id);
      return hub.profiles.withWorkspace(session, () => turn === undefined
        ? changes(session.cwd, max_bytes) : hub.checkpoints.changes(session, turn, max_bytes));
    },
    'sessions.checkpoints': async ({ id }) => hub.checkpoints.list(hub.must(id)),
    'sessions.purge_checkpoints': async ({ id }) => hub.checkpoints.purge(hub.must(id)),
    'sessions.restore': async ({ id, turn, at }) => {
      const session = hub.must(id);
      return hub.profiles.withWorkspace(session, () => hub.restore(id, turn, at));
    },
    'git.status': ({ id }) => hub.git.status(hub.must(id)),
    'git.commit': ({ id, ...input }) => hub.git.commit(hub.must(id), input),
    'git.push': ({ id, ...input }) => hub.git.push(hub.must(id), input),
    'git.pr': ({ id, ...input }) => hub.git.pull(hub.must(id), input),
    'git.review': ({ id, ...input }) => hub.git.review(hub.must(id), input),
    'sessions.interrupt': async ({ id }) => hub.interrupt(id),
    'sessions.close': async ({ id, worktree, force }) => hub.close(id, { worktree, force }),
    'sessions.spawn': (input) => spawnSession(hub, createSession, input),
    'sessions.graph': ({ plan }, { fromPeer } = {}) => plans.graph(plan, { localOnly: fromPeer }),
    'plans.create': (input) => plans.create(input),
    'plans.run': ({ id }, { identity }) => plans.run(id, identity.scopes.includes('read')),
    'plans.get': ({ id }) => plans.get(id),
    'plans.list': () => plans.list(),
    'plans.cancel': ({ id }, { identity }) => plans.cancel(id, identity.scopes.includes('read')),
    'permissions.list': async () => { await raceMerges.ready; return { permissions: hub.pending() }; },
    'permissions.decide': async (input, context) => input.id.includes(':')
      ? delegated.decide(input, context) : hub.decide(input.id, input.decision, input.note, input.session),
    'races.create': async (input) => {
      const agents = (input.agents || []).map(racerSpec);
      for (const { profile, agent } of agents) hub.profiles.envFor(profile, agent);
      for (const racer of agents) {
        if (racer.model === undefined) racer.model = await defaultModel(racer.agent);
      }
      return hub.createRace({ ...input, agents });
    },
    'push.key': () => push.key(),
    'push.subscribe': (input, context) => push.subscribe(input, context.identity.id),
    'push.list': (_input, { identity }) => push.list(identity.id),
    'push.unsubscribe': ({ id }, { identity }) => push.unsubscribe(id, identity.id),
    'push.test': (_input, { identity }) => push.test(identity.id),
    'races.list': async () => ({ races: hub.listRaces() }),
    'races.get': async ({ id }) => { await raceMerges.ready; return hub.getRace(id); },
    'races.compare': ({ id }) => raceMerges.compare(hub.mustRace(id)),
    'races.merge': ({ id, pick, message }) => raceMerges.merge(hub.mustRace(id), pick, message),
    'races.apply': ({ id, sha }) => raceMerges.requestApply(hub.mustRace(id), sha),
    'terminals.open': (input) => {
      if (!input.session_id) return terminals.open(input);
      const session = hub.must(input.session_id);
      if (delegated.pointer(session.id)) {
        throw new ApiError(403, 'op_not_forwardable', 'This session runs on another host.',
          'Connect to the host running the session and open its terminal there.', 'session_id');
      }
      return terminals.open({ ...input, cwd: session.cwd, workspace: session.checkpoint_workspace });
    },
    'terminals.write': (input) => terminals.write(input),
    'terminals.output': ({ id }) => terminals.output(id),
    'terminals.resize': (input) => terminals.resize(input),
    'terminals.close': ({ id }) => terminals.close(id),
    'terminals.list': () => terminals.list(),
    'devices.pair': (input, context) => devices.pair(input, context),
    'devices.claim': (input) => devices.claim(input),
    'devices.list': () => devices.list(),
    'devices.revoke': ({ id }) => devices.revoke(id),
    'memory.status': () => memory.status(),
    'memory.propose': ({ id }, { fromPeer, recheck, signal } = {}) => {
      if (delegated?.pointer(id)) {
        if (fromPeer) throw forbidden();
        throw new ApiError(409, 'memory_transcript_unavailable', 'The session transcript belongs to a different host.',
          'Switch to the host running the session to propose memory.');
      }
      return memory.propose(id, recheck, signal);
    },
    'peers.add': (input) => peers.add(input),
    'peers.list': () => peers.list(),
    'peers.remove': ({ name }) => peers.remove(name),
    // A raw call names a session on the peer. A local session with the same ID says nothing about that remote
    // parent, so a forwarded spawn without a profile still needs a peer that advertises identity-bound spawning.
    'peers.call': ({ name, op, input }, context) => peers.call(peers.must(name), op, input, context),
  };
}
