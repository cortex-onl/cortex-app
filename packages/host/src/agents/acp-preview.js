import { replacementDiff, TOO_LARGE } from './local.js';
import { APPROVAL_INPUT_LIMIT } from '../util.js';

export const arrayOf = (value) => Array.isArray(value) ? value : [];
export const locationEntries = (value) => value == null ? [] : Array.isArray(value) ? value : [null];
const fits = (input) => JSON.stringify(input).length <= APPROVAL_INPUT_LIMIT;
const pathKeys = ['path', 'file_path', 'filePath', 'notebook_path', 'abs_path', 'target_file'];

export function mergePreviews(files, content) {
  for (const block of arrayOf(content)) {
    if (block?.type === 'diff' && typeof block.path === 'string' && block.path && typeof block.newText === 'string') {
      files.set(block.path, block);
    }
  }
}

/** Merge the native call's latest diff blocks without letting progress replace earlier previews. */
export function approvalInput(call, known) {
  const raw = call.rawInput ?? known.rawInput ?? null;
  const files = new Map();
  mergePreviews(files, call.content);
  for (const [path, block] of known.files ?? []) if (!files.has(path)) files.set(path, block);
  const rawFields = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  const locations = [...(known.locations ?? []), ...locationEntries(call.locations)];
  const differentRaw = known.rawInput != null && call.rawInput != null
    && JSON.stringify(known.rawInput) !== JSON.stringify(call.rawInput);
  const extraContent = call.content != null && (!Array.isArray(call.content) || call.content.some((block) =>
    block?.type !== 'diff' || !files.has(block.path) || typeof block.newText !== 'string'));
  const uncertain = differentRaw || extraContent || raw !== null && !rawFields;
  if (!files.size) {
    if (!locations.length && (!uncertain || !rawFields)) return raw;
    return { ...(rawFields ?? { raw_input: raw }), ...(locations.length && { acp_locations: locations }),
      ...(uncertain && { acp_input_incomplete: true }) };
  }

  const paths = [...files.keys()];
  const [path] = paths;
  const reportedPaths = [...new Set([known.rawInput, call.rawInput].flatMap((input) =>
    pathKeys.map((key) => input?.[key]).filter((target) => typeof target === 'string' && target !== path)))];
  const rendered = [...files.values()].map((d) => {
    const preview = replacementDiff(d.path, typeof d.oldText === 'string' ? d.oldText : '', d.newText);
    return files.size === 1 ? preview : `${d.path}\n${preview}`;
  }).join('\n');
  const input = {
    ...rawFields, path, diff: rendered, acp_diff_paths: paths, reported_paths: reportedPaths, acp_locations: locations,
    ...(uncertain && { acp_input_incomplete: true }),
  };
  if (fits(input)) return input;

  // Preserve discrepancies in the rendered preview if the raw fields are too large to retain.
  const reported = reportedPaths.length ? `\nAgent-reported targets: ${JSON.stringify(reportedPaths)}` : '';
  const reduced = { path, diff: rendered + reported };
  if (fits(reduced)) return reduced;
  const omitted = { path, diff: TOO_LARGE + reported };
  if (fits(omitted)) return omitted;

  const notice = TOO_LARGE + (reported ? ' Additional agent-reported targets were omitted.' : '');
  if (fits({ path, diff: notice })) return { path, diff: notice };
  // A pathological path can by itself exceed the budget, including JSON escaping.
  return { path: path.slice(0, 1000) + '…', diff: notice };
}
