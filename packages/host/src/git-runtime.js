// Defaults for host Git that must not inherit the agent or owner's environment.
import { delimiter, isAbsolute } from 'node:path';

// Git discovery uses these directories, not an ambient PATH. Tests may unshift a
// stand-in directory for the life of one case; production leaves the list as shipped.
export const SYSTEM_BIN_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'];
export const systemPath = () => SYSTEM_BIN_DIRS.join(delimiter);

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
