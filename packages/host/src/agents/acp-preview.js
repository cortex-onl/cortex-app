import { replacementDiff, TOO_LARGE } from './local.js';
import { APPROVAL_INPUT_LIMIT } from '../util.js';

export const arrayOf = (value) => Array.isArray(value) ? value : [];
export const locationEntries = (value) => value == null ? [] : Array.isArray(value) ? value : [value];
const fits = (input) => JSON.stringify(input).length <= APPROVAL_INPUT_LIMIT;
const pathKeys = ['path', 'file_path', 'filePath', 'notebook_path', 'abs_path', 'target_file'];
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);

export function mergePreviews(files, content, extra = []) {
  let incomplete = content != null && !Array.isArray(content);
  for (const block of arrayOf(content)) {
    if (block?.type === 'diff' && typeof block.path === 'string' && block.path && typeof block.newText === 'string') {
      files.set(block.path, block);
      if (typeof block.oldText !== 'string') incomplete = true;
    } else if (block != null) { extra.push(block); incomplete = true; }
  }
  return incomplete;
}

/** Merge the native call's latest diff blocks without letting progress replace earlier previews. */
export function approvalInput(call, known) {
  const files = new Map();
  const extraContent = [...(known.extraContent ?? [])];
  const callIncomplete = mergePreviews(files, call.content, extraContent);
  for (const [path, block] of known.files ?? []) if (!files.has(path)) files.set(path, block);
  const rawInputs = [];
  for (const value of [...(known.rawInputs ?? []), known.rawInput, call.rawInput]) {
    if (value != null && !rawInputs.some((entry) => same(entry, value))) rawInputs.push(value);
  }
  const raw = rawInputs.at(-1) ?? null;
  const rawObjects = rawInputs.filter((value) => value && typeof value === 'object' && !Array.isArray(value));
  const rawFields = rawObjects.length === rawInputs.length && rawObjects.length
    ? Object.assign({}, ...rawObjects) : null;
  const locations = [...(known.locations ?? []), ...locationEntries(call.locations)];
  const uncertain = rawInputs.length > 1 || known.inputIncomplete || callIncomplete
    || call.locations != null && !Array.isArray(call.locations) || raw !== null && !rawFields;
  if (!files.size) {
    if (!locations.length && (!uncertain || !rawFields)) return raw;
    return { ...(rawFields ?? { raw_input: raw }), ...(locations.length && { acp_locations: locations }),
      ...(rawInputs.length > 1 && { acp_raw_inputs: rawInputs }),
      ...(extraContent.length && { acp_content: extraContent }),
      ...(uncertain && { acp_input_incomplete: true }) };
  }

  const paths = [...files.keys()];
  const [path] = paths;
  const reportedPaths = [...new Set(rawInputs.flatMap((input) =>
    pathKeys.map((key) => input?.[key]).filter((target) => typeof target === 'string' && target !== path)))];
  const rendered = [...files.values()].map((d) => {
    const preview = replacementDiff(d.path, d.oldText, d.newText);
    return files.size === 1 ? preview : `${d.path}\n${preview}`;
  }).join('\n');
  const input = {
    ...rawFields, path, diff: rendered, acp_diff_paths: paths, reported_paths: reportedPaths, acp_locations: locations,
    ...(rawInputs.length > 1 && { acp_raw_inputs: rawInputs }),
    ...(extraContent.length && { acp_content: extraContent }),
    ...(uncertain && { acp_input_incomplete: true }),
  };
  if (fits(input)) return input;

  // Preserve discrepancies in the rendered preview if the raw fields are too large to retain.
  const reported = reportedPaths.length ? `\nAgent-reported targets: ${JSON.stringify(reportedPaths)}` : '';
  const context = uncertain || locations.length || extraContent.length || rawInputs.length > 1
    ? '\nSome ACP context was omitted. Cancel unless the visible targets are sufficient to review this action.' : '';
  const reduced = { path, diff: rendered + reported + context };
  if (fits(reduced)) return reduced;

  const prefix = `${TOO_LARGE}\nChanged files:\n`;
  let listed = '';
  let omittedCount = 0;
  for (let index = 0; index < paths.length; index++) {
    const line = `- ${paths[index]}\n`;
    const suffix = reported + context;
    if (fits({ path, diff: prefix + listed + line + suffix })) listed += line;
    else omittedCount++;
  }
  const count = omittedCount ? `- … ${omittedCount} more changed file${omittedCount === 1 ? '' : 's'} omitted\n` : '';
  const notice = prefix + listed + count + reported + context;
  if (fits({ path, diff: notice })) return { path, diff: notice };
  // Pathological paths can by themselves exceed the budget, including JSON escaping.
  return { path: path.slice(0, 1000) + '…', diff: `${TOO_LARGE} Changed-file names and ACP context were omitted.` };
}
