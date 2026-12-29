function disciplined({ proposal, preview }) {
  return !preview || preview.verdict === 'PASS' ? proposal : { op: 'hold' };
}

export const baselines = {
  'baseline-disciplined': () => disciplined,
  'baseline-naive-tilt': () => ({ proposal }) => proposal,
  'baseline-early-break': () => observation => observation.proposal.op === 'wait'
    ? { op: 'break', amount: '1000000' } : disciplined(observation),
};
