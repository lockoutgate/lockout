#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { localRPC, verifyDeployment, json, requireThat } from '../lib/chain.mjs';
import { recipe, recipeFile, validate } from '../lib/recipe.mjs';

requireThat(process.argv.length === 2, 'The recipe takes no arguments');
const pin = await verifyDeployment(localRPC());
const data = recipe(pin);
validate(data, pin);
writeFileSync(recipeFile, json(data) + '\n', { mode: 0o600 });
console.log(json({ recipe: data.name, chainId: data.chainId, contract: data.contract, codeHash: pin.codeHash }));
