import { defineConfig } from 'tsup';

export default defineConfig({
  entry: { cli: 'src/cli/bin.ts' },
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  // Keep `node:` on imports: node:sqlite exists only under that prefix.
  removeNodeProtocol: false,
  clean: true,
  sourcemap: true,
  banner: { js: '#!/usr/bin/env node' },
});
