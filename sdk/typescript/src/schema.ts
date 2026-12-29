import { z } from 'zod';
import type { Definition } from './tools.js';

export function schema(def: Definition) {
  const shape: Record<string, z.ZodType<string | null>> = {};
  for (const { key, nullable, description } of def.params) {
    const base = key === 'choice' ? z.enum(['0', '1', '2']) : z.string();
    shape[key] = (nullable ? base.nullable() : base).describe(description);
  }
  return z.strictObject(shape);
}
