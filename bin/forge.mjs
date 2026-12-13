#!/usr/bin/env node
import { enableCompileCache } from 'node:module';
import { resolve } from 'node:path';

if (process.platform !== 'win32' || import.meta.dirname.length < 200) enableCompileCache({
  directory: resolve(import.meta.dirname, '..', '.forge', 'cache', `compile-cache-${process.platform}-${process.arch}-${process.version}`),
  portable: true,
  readOnly: process.argv.includes('--check'),
});
const { main } = await import('../src/cli.ts');
process.exitCode = await main(process.argv.slice(2));
