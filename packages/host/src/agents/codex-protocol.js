// Discovery uses offline schema generation. The live thread is still verified before its first turn.
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { MODES } from './codex-app-server.js';

const run = promisify(execFile);

function hasThreadSettings(schema) {
  const required = ['thread', 'cwd', 'approvalPolicy', 'approvalsReviewer', 'sandbox'];
  const reviewers = schema.definitions?.ApprovalsReviewer?.enum;
  const policies = schema.definitions?.SandboxPolicy?.oneOf;
  if (!required.every((field) => schema.required?.includes(field) && schema.properties?.[field])
      || !reviewers?.includes('user') || !Array.isArray(policies)) return false;
  return Object.values(MODES).every(({ sandboxPolicy: { type, ...settings } }) => {
    const policy = policies.find((entry) => entry.properties?.type?.enum?.includes(type) || entry.properties?.type?.const === type);
    return policy && Object.entries(settings).every(([field, value]) =>
      policy.properties[field]?.type === (Array.isArray(value) ? 'array' : typeof value));
  });
}

export async function checkCodexProtocol(path, env) {
  const dir = await mkdtemp(join(tmpdir(), 'cortex-codex-schema-'));
  try {
    await run(path, ['app-server', 'generate-json-schema', '--experimental', '--out', dir], {
      cwd: dir, env, timeout: 8000, killSignal: 'SIGKILL',
    });
    const load = async (name) => JSON.parse(await readFile(join(dir, name + '.json'), 'utf8'));
    const [start, resume, initialize, command] = await Promise.all([
      'v2/ThreadStartResponse', 'v2/ThreadResumeResponse', 'v1/InitializeParams', 'CommandExecutionRequestApprovalParams',
    ].map(load));
    if (!hasThreadSettings(start) || !hasThreadSettings(resume)
        || initialize.definitions?.InitializeCapabilities?.properties?.requiredHumanApproval?.type !== 'boolean'
        || !['kind', 'availableDecisions', 'additionalPermissions'].every((field) => command.properties?.[field])) {
      throw new Error('Required v2 schema fields are missing.');
    }
  } catch {
    throw Object.assign(new Error('The Codex app-server protocol is incompatible with this host.'), {
      code: 'agent_error',
      fix: 'Install a Codex CLI with the required v2 approval schema, then refresh agents.list and try again.',
      protocolIncompatible: true,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
