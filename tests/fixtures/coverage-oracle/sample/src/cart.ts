/** A sample module. The line numbers in this file are used by the tests. */
export function addItem(cart: string[], item: string): string[] {
  return [...cart, item];
}

export function totalItems(cart: readonly string[]): number {
  return cart.length;
}

function auditLog(message: string): void {
  process.stdout.write(`${message}\n`);
}

export const priceOf = (item: string): number => item.length;

export function clearCart(cart: string[]): string[] {
  auditLog(`cleared ${cart.length}`);
  return [];
}
