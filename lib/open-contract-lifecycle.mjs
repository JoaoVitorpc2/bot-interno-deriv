/**
 * Small schema helpers shared by the Deriv contract hooks and Node's built-in
 * test runner. Keep these independent from React and the WebSocket transport.
 */
export function isContractClosed(contract) {
  const isSet = value => value === true || value === 1 || value === '1';
  if (isSet(contract?.is_sold) || isSet(contract?.is_expired)) return true;

  return typeof contract?.status === 'string'
    && contract.status.trim() !== ''
    && contract.status.toLowerCase() !== 'open';
}

/**
 * New proposal_open_contract messages express bid_price as a string, while the
 * sell endpoint requires price to be a JSON number. Null means invalid input.
 */
export function parseSellPrice(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  if (typeof value === 'string' && value.trim() === '') return null;

  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}
