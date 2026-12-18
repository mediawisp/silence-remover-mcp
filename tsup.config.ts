import { readFileSync } from 'node:fs';
import { defineConfig } from 'tsup';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string };

export default defineConfig({
  // `cli` is the executable (CLI and MCP server share it); `index` is the typed library entry.
  entry: { cli: 'src/cli.ts', index: 'src/index.ts' },
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  clean: true,
  splitting: true,
  // Readable output on purpose: this package is meant to be audited, and size is dominated by the 1.2 MB model, not the code.
  minify: false,
  sourcemap: false,
  // The list of everything that went into the bundle: THIRD-PARTY-NOTICES.md is generated from it and a test checks it.
  metafile: true,
  dts: { entry: { index: 'src/index.ts' } },
  define: {
    __PKG_VERSION__: JSON.stringify(pkg.version),
  },
});
