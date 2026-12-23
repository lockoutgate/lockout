// JSON.parse retains the last occurrence. Check the original spelling, including
// escaped property names, before an ambiguous choice can reach a tool.
export function ambiguousScopedCall(text: string, message: unknown) {
  const request = message as { method?: string; params?: { name?: string; arguments?: { choice?: number } } };
  if (request?.method !== 'tools/call' || !request.params ||
      typeof request.params.name !== 'string' || !request.params.name.startsWith('scoped_buy_')) return false;
  if (Object.keys(request.params).some(k => !['name', 'arguments', '_meta'].includes(k))) return true;
  const stack: Set<string>[] = [];
  for (const match of text.matchAll(/"(?:\\.|[^"\\])*"\s*:?|[{}]/g)) {
    const token = match[0];
    if (token === '{') stack.push(new Set());
    else if (token === '}') stack.pop();
    else if (token.endsWith(':')) {
      const field = JSON.parse(token.slice(0, -1)) as string;
      const keys = stack.at(-1)!;
      if (keys.has(field) || field === '__proto__') return true;
      keys.add(field);
      if (field === 'choice' && [0, 1, 2].includes(request.params.arguments?.choice ?? -1) &&
          !/^\s*[012]\s*[,}]/.test(text.slice(match.index! + token.length))) return true;
    }
  }
  return false;
}
