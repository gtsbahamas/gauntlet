/**
 * Nothing in this module is reached by the sample suite, which is what makes it
 * the fixture for the whole-file case: 0 of 4 statements executed.
 */
export function renderReceipt(items: readonly string[]): string {
  return items.join('\n');
}

export function renderTotal(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}
