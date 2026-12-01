import { MODES } from './hub.js';
import { requireWorkspace } from './session-workspace.js';
import { ApiError } from './util.js';

export function spawnSession(hub, createSession, { id, ...input }) {
  const parent = hub.must(id);
  const mode = input.mode ?? parent.mode;
  if (MODES.indexOf(mode) > MODES.indexOf(parent.mode)) {
    throw new ApiError(403, 'mode_wider_than_parent', `A child of a session in "${parent.mode}" cannot use "${mode}".`,
      'Omit mode to inherit it, or choose a stricter one.', 'mode');
  }
  let depth = 1;
  for (let ancestor = parent; ancestor.parent?.session; ancestor = hub.must(ancestor.parent.session)) {
    if (++depth > 3) throw new ApiError(422, 'spawn_too_deep', 'A child session can be at most three spawn links from its root.',
      'Use an ancestor fewer than three links from the root as the parent.', 'id');
  }
  const agent = input.agent ?? parent.agent;
  const inheritsFolder = input.cwd === undefined;
  if (inheritsFolder) requireWorkspace(parent.cwd, parent.checkpoint_workspace);
  const inheritsProfile = !Object.hasOwn(input, 'profile') && agent === parent.agent && parent.profile !== undefined;
  if (inheritsProfile && hub.profiles.idFor(parent.profile) !== parent.profile_id) {
    // A credential-shaped record stays on disk and is refused by its own code, including an implicit spawn.
    hub.profiles.envFor(parent.profile, agent);
    throw new ApiError(422, 'profile_replaced',
      'The parent profile was replaced, so this spawn will not choose an account.',
      'Name the profile in the spawn request.', 'profile');
  }
  return createSession({
    ...input, agent, mode, cwd: input.cwd ?? parent.cwd,
    ...(inheritsFolder ? { workspace_id: parent.checkpoint_workspace } : {}),
    model: input.model ?? (agent === parent.agent ? parent.model : undefined),
    ...(inheritsProfile ? { profile: parent.profile } : {}),
  }, { session: id });
}
