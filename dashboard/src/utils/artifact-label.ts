export function endpointLabel(ep: { name?: string | null; url?: string | null }): string {
  const name = typeof ep.name === 'string' ? ep.name.trim() : '';
  if (name) return name;
  return ep.url || 'Endpoint';
}
