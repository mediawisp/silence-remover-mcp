/** Injected from package.json by tsup / vitest (`define`). The fallback only shows up when the sources run unbundled. */
declare const __PKG_VERSION__: string | undefined;

export const VERSION: string = typeof __PKG_VERSION__ === 'string' ? __PKG_VERSION__ : '0.0.0-dev';
export const PACKAGE_NAME = '@mediawisp/silence-remover-mcp';
export const WEBSITE = 'https://mediawisp.com/';
