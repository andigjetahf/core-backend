export function auditLog(event: string, details: Record<string, unknown> = {}): void {
  const entry = {
    timestamp: new Date().toISOString(),
    tag: 'SECURITY_AUDIT',
    event,
    ...details,
  };
  console.log(`[SECURITY_AUDIT] ${JSON.stringify(entry)}`);
}
