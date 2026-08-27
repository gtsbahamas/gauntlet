function recordAudit(entry: string): string {
  return entry.toUpperCase();
}

function neverExported(entry: string): number {
  return entry.length;
}

export { recordAudit };
