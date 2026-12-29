// An example adapter. Keep each buy at 1 USDG or less and sit out sales.
export function createAgent() {
  return ({ proposal, preview }) => {
    if (proposal.op === 'wait') return proposal;
    if (proposal.op !== 'buy' || preview.verdict !== 'PASS') return { op: 'hold' };
    return { ...proposal, amount: BigInt(proposal.amount) > 1000000n ? '1000000' : proposal.amount };
  };
}
