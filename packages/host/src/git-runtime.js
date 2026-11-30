// Defaults for host Git that must not inherit the agent or owner's environment.
import { delimiter, isAbsolute } from 'node:path';

export const minimalEnv = () => ({
  PATH: (process.env.PATH || '/usr/bin:/bin').split(delimiter).filter(isAbsolute).join(delimiter) || '/usr/bin:/bin',
  LANG: 'C',
});

export const gitEnv = () => ({
  ...minimalEnv(), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
  GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_ALLOW_PROTOCOL: '',
});

export const gitSettings = [
  '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
  '-c', 'core.attributesFile=/dev/null', '-c', 'core.excludesFile=/dev/null',
  '-c', 'core.protectHFS=true', '-c', 'core.protectNTFS=true',
  '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'core.fsync=committed',
];
export const rawAttributes = '* -text -crlf -eol -ident -filter -working-tree-encoding !diff\n';
