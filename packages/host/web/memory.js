// Loaded only on the live host, when the person asks to propose a session.
export function showMemoryProposal(h, result, { candidates, summary }) {
  result.replaceChildren(
    ...(summary ? [h('p', null, summary)] : []),
    ...(candidates.length ? [h('pre', null, candidates.join('\n'))] : []),
    h('p', null, 'Review them with ', h('code', null, 'cortex-os review'), '.'),
  );
}
