import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';

/**
 * Besides style, this config encodes the package's security promises so they are enforced on every commit:
 *   - no network: nothing in `src/` may import a network module or use `fetch`, `WebSocket`, ...
 *   - no shell: `child_process` is only importable by the ffmpeg bridge, and only `execFile` (no shell) may be used there.
 *   - stdout belongs to the MCP protocol: `console.log` is banned, so a stray debug line cannot corrupt a session.
 *   - the audio core is environment agnostic: no Node built-ins, no DOM.
 */
const NETWORK_MODULES = ['http', 'https', 'http2', 'net', 'tls', 'dgram', 'dns', 'dns/promises'];
const networkPaths = [...NETWORK_MODULES, ...NETWORK_MODULES.map((name) => `node:${name}`)].map((name) => ({
  name,
  message: 'This package makes no network requests, ever. Do not import network modules.',
}));
const childProcessPaths = ['child_process', 'node:child_process'].map((name) => ({
  name,
  message: 'Only src/engine/ffmpeg.ts may start a process, and only with execFile (never a shell).',
}));
const unsafeSpawnNames = ['exec', 'execSync', 'execFileSync', 'spawn', 'spawnSync', 'fork'];
const unsafeSpawnPaths = ['child_process', 'node:child_process'].map((name) => ({
  name,
  importNames: unsafeSpawnNames,
  message: 'Use execFile with an argument array. Never exec/spawn/fork: they invite shell injection.',
}));

const NETWORK_GLOBALS = ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource'];
const DOM_GLOBALS = ['window', 'document', 'navigator', 'localStorage'];
const NODE_ONLY_GLOBALS = ['process', 'Buffer', 'require', '__dirname', '__filename', 'setImmediate'];
const restrictGlobals = (names) => names.map((name) => ({ name, message: `\`${name}\` is not allowed here.` }));

export default defineConfig(
  { ignores: ['dist/**', 'node_modules/**', 'coverage/**', 'tests/fixtures/**', '.tmp/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.{ts,mjs,js}'],
    rules: {
      '@typescript-eslint/consistent-type-imports': ['error', { prefer: 'type-imports', fixStyle: 'inline-type-imports' }],
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      eqeqeq: ['error', 'always'],
    },
  },
  {
    // Everything that ships.
    files: ['src/**/*.ts'],
    rules: {
      'no-console': ['error', { allow: ['warn', 'error'] }],
      'no-restricted-imports': ['error', { paths: [...networkPaths, ...childProcessPaths] }],
      'no-restricted-globals': ['error', ...restrictGlobals([...NETWORK_GLOBALS, ...DOM_GLOBALS])],
      'no-restricted-syntax': [
        'error',
        {
          selector: "Property[key.name='shell'][value.value=true]",
          message: 'Never start a process through a shell.',
        },
        {
          selector: "CallExpression[callee.name='eval']",
          message: 'No eval.',
        },
        {
          selector: "NewExpression[callee.name='Function']",
          message: 'No dynamic code.',
        },
      ],
    },
  },
  {
    // The one place that may start a process: argument arrays only, no shell.
    files: ['src/engine/ffmpeg.ts'],
    rules: {
      'no-restricted-imports': ['error', { paths: [...networkPaths, ...unsafeSpawnPaths] }],
    },
  },
  {
    // The audio core runs unchanged in a browser worker and in Node, so it may use neither environment's specifics.
    files: ['src/core/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', { patterns: [{ group: ['node:*'], message: 'The audio core has no Node dependency.' }], paths: networkPaths }],
      'no-restricted-globals': ['error', ...restrictGlobals([...NETWORK_GLOBALS, ...DOM_GLOBALS, ...NODE_ONLY_GLOBALS])],
    },
  },
  {
    files: ['scripts/**/*.{mjs,js}', 'tests/**/*.{ts,mjs}', '*.config.{ts,js}'],
    languageOptions: {
      globals: { process: 'readonly', console: 'readonly', Buffer: 'readonly', URL: 'readonly', setTimeout: 'readonly', clearTimeout: 'readonly', globalThis: 'readonly' },
    },
    rules: { 'no-console': 'off' },
  },
);
