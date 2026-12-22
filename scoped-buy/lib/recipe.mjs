import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import { getAddress } from 'viem';
import { CHAIN, delegate, requireThat } from './chain.mjs';

export const recipeFile = new URL('../local/scoped-buy.recipe.json', import.meta.url);

const schemaDigest = 'c7b6d35730d0b4f8b7f7db6def4db5d055df4bdc5e24b6152bc088568054fc1c';
const fn = delegate.abi.find(x => x.type === 'function' && x.name === 'executeBuy');
const details = {
  account: 'The v2 account holding the order funds.',
  sessionId: 'The current sealed session number as a decimal string.',
  grantId: 'The 32-byte identifier of the exact grant you reviewed.',
  choice: 'Candidate position as a decimal string, starting at 0.',
};

export function recipe(pin) {
  return {
    schema: 'oak-recipe/v1', project: 'lockout', name: 'scoped-buy',
    description: 'Choose one order from a sealed account. A partial fill or a loss halt with zero shares uses the grant.',
    chainId: CHAIN, contract: pin.address, function: fn,
    inputs: fn.inputs.map(({ name, type }) => ({ name, type, description: details[name] })),
    kind: 'tx',
  };
}

export function validate(data, pin) {
  const use = createRequire(join(process.env.OAK_HOME_DIR, 'package.json'));
  const schema = readFileSync(use.resolve('@oakagentkit/addon/schema/recipe.schema.json'));
  requireThat(createHash('sha256').update(schema).digest('hex') === schemaDigest, 'Unexpected Oak schema');
  const Ajv = use('ajv').default;
  const ajv = new Ajv({ strict: true });
  ajv.addFormat('eip55', { type: 'string', validate: x => {
    try { return getAddress(x) === x; } catch { return false; }
  } });
  requireThat(ajv.validate(JSON.parse(schema), data), 'Invalid Oak recipe');
  requireThat(isDeepStrictEqual(data, recipe(pin)) && fn.stateMutability === 'nonpayable',
    'Recipe differs from the verified deployment or execution ABI');
  return use('@oakagentkit/addon/recipes').loadRecipe(data);
}
