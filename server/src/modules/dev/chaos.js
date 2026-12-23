const defaultState = {
  creditBankFails: false,
  slowResponseMs: 0,
  stopAfterDebit: false,
};

let chaosState = { ...defaultState };

export function getChaosState() {
  return { ...chaosState };
}

export function setChaosState(patch = {}) {
  if (typeof patch.creditBankFails === 'boolean') {
    chaosState.creditBankFails = patch.creditBankFails;
  }
  if (typeof patch.slowResponseMs === 'number' && patch.slowResponseMs >= 0) {
    chaosState.slowResponseMs = Math.min(patch.slowResponseMs, 15000);
  }
  if (typeof patch.stopAfterDebit === 'boolean') {
    chaosState.stopAfterDebit = patch.stopAfterDebit;
  }
  return getChaosState();
}

export function resetChaosState() {
  chaosState = { ...defaultState };
  return getChaosState();
}
