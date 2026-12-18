import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * What the SOURCE of this package is able to do, read from its syntax tree (TypeScript compiler API) rather than grepped. ESLint
 * enforces most of this while you type; this file states it as a reviewable table and fails with a precise location when a
 * change widens it. A new capability is allowed, but never silently: it means editing the tables below, in a diff a reviewer sees.
 *
 * The built artifact is checked separately, by running it: tests/e2e/security.e2e.test.ts.
 */

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

interface Source {
  /** Path relative to the project root, with forward slashes. */
  path: string;
  tree: ts.SourceFile;
}

function listTypeScript(dir: string): string[] {
  return readdirSync(dir)
    .sort()
    .flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return listTypeScript(path);
      return path.endsWith('.ts') ? [path] : [];
    });
}

/**
 * The files are read through a TypeScript program built from the project's own tsconfig, not parsed one by one, so that a name can
 * be resolved to its declaration: a parameter called `window` is a parameter; `window` with nothing declaring it is the global.
 */
const rootFiles = listTypeScript(join(ROOT, 'src'));
const configFile = ts.readConfigFile(join(ROOT, 'tsconfig.json'), (file) => ts.sys.readFile(file));
const program = ts.createProgram({ rootNames: rootFiles, options: ts.parseJsonConfigFileContent(configFile.config, ts.sys, ROOT).options });
const checker = program.getTypeChecker();

const sources: Source[] = rootFiles.map((absolute) => ({ path: relative(ROOT, absolute).split(sep).join('/'), tree: program.getSourceFile(absolute)! }));
const ownFiles = new Set(sources.map((source) => source.tree.fileName));

/** The identifier is not declared in this package's source: it is a global (or nothing at all, which is no better). */
function isGlobal(node: ts.Identifier): boolean {
  const symbol = checker.getSymbolAtLocation(node);
  return !symbol?.declarations?.some((declaration) => ownFiles.has(declaration.getSourceFile().fileName));
}

/** Calls `visit` for every node of the file. */
function walk(tree: ts.Node, visit: (node: ts.Node) => void): void {
  const step = (node: ts.Node): void => {
    visit(node);
    ts.forEachChild(node, step);
  };
  step(tree);
}

const where = (source: Source, node: ts.Node): string => `${source.path}:${source.tree.getLineAndCharacterOfPosition(node.getStart(source.tree)).line + 1}`;

/** Every finding of `find`, as "file:line what", so a failure says where to look. */
function findings(find: (source: Source, report: (node: ts.Node, what: string) => void) => void): string[] {
  const found: string[] = [];
  for (const source of sources) find(source, (node, what) => found.push(`${where(source, node)} ${what}`));
  return found;
}

const textOfName = (name: ts.PropertyName | ts.BindingName | undefined): string | null => (name && (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) ? name.text : null);

/* ---------------------------------------------------------------------------------------------- */
/* Imports                                                                                         */
/* ---------------------------------------------------------------------------------------------- */

interface ImportInfo {
  specifier: string;
  node: ts.Node;
  /** Named imports, `*` for a namespace import, `default` for a default import. */
  names: string[];
  dynamic: boolean;
}

function importsOf(source: Source): ImportInfo[] {
  const found: ImportInfo[] = [];
  walk(source.tree, (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const names: string[] = [];
      const clause = node.importClause;
      if (clause?.name) names.push('default');
      if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) names.push('*');
      if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings))
        for (const element of clause.namedBindings.elements) names.push((element.propertyName ?? element.name).text);
      found.push({ specifier: node.moduleSpecifier.text, node, names, dynamic: false });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      found.push({ specifier: node.moduleSpecifier.text, node, names: ['*'], dynamic: false });
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const argument = node.arguments[0];
      found.push({ specifier: argument && ts.isStringLiteralLike(argument) ? argument.text : '<computed>', node, names: ['*'], dynamic: true });
    } else if (ts.isImportEqualsDeclaration(node)) {
      found.push({ specifier: '<import-equals>', node, names: [], dynamic: false });
    }
  });
  return found;
}

const isLocal = (specifier: string): boolean => specifier.startsWith('./') || specifier.startsWith('../') || specifier.startsWith('@/');

/** Node built-ins and the two libraries the package may import. Anything else is a new dependency of the shipped code. */
const ALLOWED_MODULES: Record<string, string[]> = {
  // module: the files that may import it
  'node:child_process': ['src/engine/ffmpeg.ts'],
  'node:crypto': ['src/engine/paths.ts', 'src/engine/vad-model.ts'],
  'node:fs': ['src/cli/commands.ts', 'src/cli/run.ts', 'src/engine/ffmpeg.ts', 'src/engine/paths.ts', 'src/engine/vad-model.ts'],
  'node:fs/promises': ['src/engine/audio-file.ts', 'src/engine/ffmpeg.ts', 'src/engine/jobs.ts', 'src/engine/paths.ts', 'src/engine/wav-file.ts', 'src/engine/writer.ts'],
  'node:os': ['src/cli/commands.ts', 'src/engine/ffmpeg.ts', 'src/engine/memory.ts', 'src/engine/paths.ts'],
  'node:path': ['src/engine/audio-file.ts', 'src/engine/ffmpeg.ts', 'src/engine/jobs.ts', 'src/engine/paths.ts', 'src/engine/vad-model.ts', 'src/engine/writer.ts'],
  'node:perf_hooks': ['src/engine/audio-file.ts', 'src/engine/detect.ts', 'src/engine/jobs.ts', 'src/engine/writer.ts'],
  'node:stream': ['src/cli/commands.ts', 'src/mcp/server.ts'],
  'node:url': ['src/engine/vad-model.ts'],
  'node:util': ['src/cli/args.ts'],
  '@modelcontextprotocol/sdk/server/mcp.js': ['src/mcp/server.ts'],
  '@modelcontextprotocol/sdk/server/stdio.js': ['src/mcp/server.ts'],
  '@modelcontextprotocol/sdk/shared/protocol.js': ['src/mcp/server.ts'],
  '@modelcontextprotocol/sdk/types.js': ['src/mcp/results.ts', 'src/mcp/server.ts'],
  zod: ['src/mcp/schemas.ts'],
};

describe('imports', () => {
  it('only the modules in the table are imported, each by the files listed for it', () => {
    const importers = new Map<string, Set<string>>();
    const unknown = findings((source, report) => {
      for (const info of importsOf(source)) {
        if (isLocal(info.specifier)) continue;
        if (!(info.specifier in ALLOWED_MODULES)) report(info.node, `imports "${info.specifier}"`);
        if (!importers.has(info.specifier)) importers.set(info.specifier, new Set());
        importers.get(info.specifier)!.add(source.path);
      }
    });
    expect(unknown).toEqual([]);
    const actual = Object.fromEntries([...importers.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, files]) => [name, [...files].sort()]));
    const expected = Object.fromEntries(Object.entries(ALLOWED_MODULES).sort(([a], [b]) => a.localeCompare(b)));
    expect(actual).toEqual(expected);
  });

  it('there is no network module, no worker, no vm, and no module is loaded by a computed name', () => {
    const forbidden =
      /^(node:)?(http|https|http2|net|tls|dgram|dns|dns\/promises|cluster|worker_threads|vm|inspector|repl|wasi|v8|module|readline|tty|async_hooks|diagnostics_channel|trace_events)$/;
    expect(findings((source, report) => importsOf(source).forEach((info) => forbidden.test(info.specifier) && report(info.node, `imports "${info.specifier}"`)))).toEqual([]);
    expect(findings((source, report) => importsOf(source).forEach((info) => info.specifier === '<computed>' && report(info.node, 'imports a module chosen at run time')))).toEqual(
      [],
    );
    expect(findings((source, report) => importsOf(source).forEach((info) => info.specifier === '<import-equals>' && report(info.node, 'uses import = require')))).toEqual([]);
  });

  it('the only process the package can start is ffmpeg/ffprobe, through execFile alone', () => {
    const imports = sources.flatMap((source) =>
      importsOf(source)
        .filter((info) => info.specifier === 'node:child_process')
        .map((info) => ({ file: source.path, names: info.names })),
    );
    expect(imports).toEqual([{ file: 'src/engine/ffmpeg.ts', names: ['execFile'] }]);
  });

  it('file system modules are imported by name, so every use below can be seen', () => {
    expect(
      findings((source, report) =>
        importsOf(source).forEach(
          (info) =>
            /^node:fs(\/promises)?$/.test(info.specifier) &&
            (info.names.includes('*') || info.names.includes('default')) &&
            report(info.node, 'imports a whole file system module'),
        ),
      ),
    ).toEqual([]);
  });

  it('the MCP SDK and zod are only used by the MCP layer; the only other way in is the lazy import of the server', () => {
    const dynamic = sources.flatMap((source) =>
      importsOf(source)
        .filter((info) => info.dynamic)
        .map((info) => ({ file: source.path, specifier: info.specifier })),
    );
    expect(dynamic).toEqual([{ file: 'src/cli/commands.ts', specifier: '../mcp/server' }]);
    // so `analyze`, `remove`, `batch`, `presets` and the library entry never load a line of third-party code.
    const reaching = sources.filter((source) => !source.path.startsWith('src/mcp/') && importsOf(source).some((info) => /^(@modelcontextprotocol|zod)/.test(info.specifier)));
    expect(reaching.map((source) => source.path)).toEqual([]);
  });
});

/* ---------------------------------------------------------------------------------------------- */
/* Files                                                                                           */
/* ---------------------------------------------------------------------------------------------- */

/** fs functions that can create, change or remove something. `open` is judged by its flags below. */
const WRITE_CAPABLE = new Set([
  'appendFile',
  'appendFileSync',
  'chmod',
  'chown',
  'copyFile',
  'copyFileSync',
  'cp',
  'createWriteStream',
  'link',
  'linkSync',
  'lutimes',
  'mkdir',
  'mkdirSync',
  'mkdtemp',
  'mkdtempSync',
  'rename',
  'renameSync',
  'rm',
  'rmSync',
  'rmdir',
  'rmdirSync',
  'symlink',
  'symlinkSync',
  'truncate',
  'truncateSync',
  'unlink',
  'unlinkSync',
  'utimes',
  'writeFile',
  'writeFileSync',
  'writeSync',
]);

/** The only files that can write, and with what. Everything else in the package can read. */
const WRITERS: Record<string, string[]> = {
  // temporary files, moving a finished file into place without overwriting, cleaning up our own temporary folder
  'src/engine/paths.ts': ['copyFile', 'link', 'mkdir', 'mkdtemp', 'rename', 'rm', 'rmSync', 'unlink'],
  // the output file and the cut list, always created exclusively (`wx`)
  'src/engine/writer.ts': ['open', 'writeFile'],
};

function callsOf(source: Source, name: string): ts.CallExpression[] {
  const calls: ts.CallExpression[] = [];
  walk(source.tree, (node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name) calls.push(node);
  });
  return calls;
}

describe('file system', () => {
  it('only paths.ts and writer.ts can write, and only with the functions listed', () => {
    const actual: Record<string, string[]> = {};
    for (const source of sources) {
      const names = new Set<string>();
      for (const info of importsOf(source)) {
        if (!/^node:fs(\/promises)?$/.test(info.specifier)) continue;
        for (const name of info.names) if (WRITE_CAPABLE.has(name)) names.add(name);
      }
      const readOnly = (call: ts.CallExpression): boolean => {
        const flag = call.arguments[1];
        return flag !== undefined && ts.isStringLiteralLike(flag) && flag.text === 'r';
      };
      if (callsOf(source, 'open').some((call) => !readOnly(call))) names.add('open');
      if (names.size > 0) actual[source.path] = [...names].sort();
    }
    expect(actual).toEqual(WRITERS);
  });

  it('files are opened for reading or created exclusively; nothing is ever truncated, appended to or opened for update', () => {
    const flags = findings((source, report) => {
      for (const call of callsOf(source, 'open')) {
        const flag = call.arguments[1];
        if (!flag || !ts.isStringLiteralLike(flag) || !['r', 'wx'].includes(flag.text)) report(call, `open() with flags ${flag ? flag.getText(source.tree) : '(default)'}`);
      }
      for (const call of callsOf(source, 'writeFile')) {
        const options = call.arguments[2];
        const flag =
          options && ts.isObjectLiteralExpression(options)
            ? options.properties.find((property) => ts.isPropertyAssignment(property) && textOfName(property.name) === 'flag')
            : undefined;
        if (!flag || !ts.isPropertyAssignment(flag) || !ts.isStringLiteralLike(flag.initializer) || flag.initializer.text !== 'wx')
          report(call, 'writeFile() without { flag: "wx" }');
      }
    });
    expect(flags).toEqual([]);
  });

  it('the output is never replaced in place: rename() exists in one file and only that file', () => {
    expect(sources.filter((source) => callsOf(source, 'rename').length > 0).map((source) => source.path)).toEqual(['src/engine/paths.ts']);
    expect(sources.filter((source) => callsOf(source, 'rm').length + callsOf(source, 'rmSync').length > 0).map((source) => source.path)).toEqual(['src/engine/paths.ts']);
  });
});

/* ---------------------------------------------------------------------------------------------- */
/* Processes, code, globals                                                                        */
/* ---------------------------------------------------------------------------------------------- */

describe('processes', () => {
  const ffmpeg = sources.find((source) => source.path === 'src/engine/ffmpeg.ts')!;

  it('execFile is called in one place, with an argument array and a fixed set of options, and is never passed around', () => {
    const calls = callsOf(ffmpeg, 'execFile');
    expect(calls).toHaveLength(1);
    const [file, args, options, callback] = calls[0]!.arguments;
    expect(file).toBeDefined();
    expect(args && ts.isArrayLiteralExpression(args), 'the arguments are an array literal').toBe(true);
    expect(callback && ts.isArrowFunction(callback), 'the result is handled by a callback').toBe(true);
    expect(options && ts.isObjectLiteralExpression(options)).toBe(true);
    const keys = (options as ts.ObjectLiteralExpression).properties.map((property) => textOfName((property as ts.PropertyAssignment).name)).sort();
    // A timeout and an output cap on every call, no console window on Windows, a controlled environment, an abort signal. No shell.
    expect(keys).toEqual(['encoding', 'env', 'maxBuffer', 'signal', 'timeout', 'windowsHide']);

    const references: string[] = [];
    walk(ffmpeg.tree, (node) => {
      if (!ts.isIdentifier(node) || node.text !== 'execFile') return;
      const parent = node.parent;
      if (ts.isImportSpecifier(parent)) return;
      if (ts.isCallExpression(parent) && parent.expression === node) return;
      references.push(where(ffmpeg, node));
    });
    expect(references).toEqual([]);
  });

  it('no object anywhere in the source has a "shell" property', () => {
    expect(
      findings((source, report) =>
        walk(source.tree, (node) => {
          if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && textOfName(node.name) === 'shell') report(node, 'sets a "shell" option');
        }),
      ),
    ).toEqual([]);
  });

  it('the child environment is the host environment minus FFREPORT, plus colors off', () => {
    const text = ffmpeg.tree.getFullText();
    expect(text).toContain("{ ...process.env, AV_LOG_FORCE_NOCOLOR: '1' }");
    expect(text).toContain('delete env.FFREPORT;');
  });
});

/** Identifiers that may not be used as values anywhere in the shipped source. */
const FORBIDDEN_GLOBALS = new Set([
  'eval',
  'Function',
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'EventSource',
  'WebAssembly',
  'require',
  'importScripts',
  'Worker',
  'SharedWorker',
  'BroadcastChannel',
  'navigator',
  'window',
  'document',
  'localStorage',
  'sessionStorage',
  'indexedDB',
]);

/** Whether this identifier refers to a variable (and so, if it is a global, to the global), as opposed to naming a property or a type. */
function refersToVariable(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if (ts.isQualifiedName(parent)) return false;
  if (
    (ts.isPropertyAssignment(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isMethodSignature(parent) ||
      ts.isEnumMember(parent)) &&
    parent.name === node
  )
    return false;
  if (ts.isTypeReferenceNode(parent) || ts.isTypeQueryNode(parent) || ts.isExpressionWithTypeArguments(parent)) return false;
  if (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) return false;
  if (ts.isBindingElement(parent) && parent.propertyName === node) return false;
  return true;
}

describe('code and globals', () => {
  it('no eval, Function, fetch, WebSocket, WebAssembly, require, window... is referenced', () => {
    expect(
      findings((source, report) =>
        walk(source.tree, (node) => {
          if (ts.isIdentifier(node) && FORBIDDEN_GLOBALS.has(node.text) && refersToVariable(node) && isGlobal(node)) report(node, `uses ${node.text}`);
          if (
            ts.isPropertyAccessExpression(node) &&
            ts.isIdentifier(node.expression) &&
            ['globalThis', 'global', 'self'].includes(node.expression.text) &&
            FORBIDDEN_GLOBALS.has(node.name.text)
          ) {
            report(node, `uses ${node.expression.text}.${node.name.text}`);
          }
        }),
      ),
    ).toEqual([]);
  });

  it('console is only ever console.error (stderr): stdout belongs to the protocol and to the command line output', () => {
    const users = new Set<string>();
    const loose = findings((source, report) =>
      walk(source.tree, (node) => {
        if (!ts.isIdentifier(node) || node.text !== 'console' || !refersToVariable(node) || !isGlobal(node)) return;
        const parent = node.parent;
        if (ts.isPropertyAccessExpression(parent) && parent.expression === node && parent.name.text === 'error') users.add(source.path);
        else report(node, 'uses console other than console.error');
      }),
    );
    expect(loose).toEqual([]);
    // The fatal-error handler of the executable, and the default place the MCP layer reports an unexpected error to.
    expect([...users].sort()).toEqual(['src/cli.ts', 'src/mcp/results.ts', 'src/mcp/server.ts']);
  });

  it('process is used for exactly what the table says, and only the two entry points touch stdin and stdout (protocol integrity)', () => {
    const used = new Map<string, Set<string>>();
    const loose = findings((source, report) =>
      walk(source.tree, (node) => {
        if (!ts.isIdentifier(node) || node.text !== 'process' || !refersToVariable(node) || !isGlobal(node)) return;
        const parent = node.parent;
        if (!(ts.isPropertyAccessExpression(parent) && parent.expression === node)) {
          report(node, 'uses `process` as a value');
          return;
        }
        if (!used.has(parent.name.text)) used.set(parent.name.text, new Set());
        used.get(parent.name.text)!.add(source.path);
      }),
    );
    expect(loose).toEqual([]);
    const actual = Object.fromEntries([...used.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([member, files]) => [member, [...files].sort()]));
    expect(actual).toEqual({
      argv: ['src/cli.ts'],
      env: ['src/cli.ts', 'src/engine/context.ts', 'src/engine/ffmpeg.ts', 'src/engine/memory.ts'],
      exit: ['src/cli.ts'],
      exitCode: ['src/cli.ts'],
      on: ['src/cli.ts'],
      once: ['src/engine/paths.ts'],
      platform: ['src/engine/ffmpeg.ts'],
      stderr: ['src/cli.ts'],
      stdin: ['src/cli.ts', 'src/mcp/server.ts'],
      stdout: ['src/cli.ts', 'src/mcp/server.ts'],
      version: ['src/cli/commands.ts'],
      versions: ['src/cli/commands.ts'],
    });
  });

  it('environment variables: only the ones listed are read by name', () => {
    // Constants such as `const FFMPEG_ENV = 'MEDIAWISP_FFMPEG'`, resolved across files.
    const constants = new Map<string, string>();
    for (const source of sources) {
      walk(source.tree, (node) => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isStringLiteralLike(node.initializer))
          constants.set(node.name.text, node.initializer.text);
      });
    }
    const names = new Set<string>();
    const unresolved = findings((source, report) =>
      walk(source.tree, (node) => {
        const holder = ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) ? node.expression.getText(source.tree) : '';
        if (!/(^|\.)env$/.test(holder)) return;
        if (ts.isPropertyAccessExpression(node)) names.add(node.name.text);
        else if (ts.isElementAccessExpression(node)) {
          const key = node.argumentExpression;
          if (ts.isStringLiteralLike(key)) names.add(key.text);
          else if (ts.isIdentifier(key) && constants.has(key.text)) names.add(constants.get(key.text)!);
          else report(node, `reads an environment variable by a computed name (${key.getText(source.tree)})`);
        }
      }),
    );
    expect(unresolved).toEqual([]);
    expect([...names].sort()).toEqual([
      'FFREPORT',
      'LOCALAPPDATA',
      'MEDIAWISP_DEBUG',
      'MEDIAWISP_FFMPEG',
      'MEDIAWISP_FFPROBE',
      'MEDIAWISP_MAX_MEMORY_MB',
      'PATH',
      'Path',
      'ProgramFiles',
    ]);
  });

  it('web addresses in the source are only the project and its home page', () => {
    const hosts = new Set<string>();
    for (const source of sources) {
      walk(source.tree, (node) => {
        const text = ts.isStringLiteralLike(node) ? node.text : ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node) ? node.text : null;
        if (text === null) return;
        for (const match of text.matchAll(/\b[a-z][a-z0-9+.-]*:\/\/([^\s/'"`<>)]+)/gi)) hosts.add(match[1]!.toLowerCase());
      });
    }
    expect([...hosts].sort()).toEqual(['github.com', 'mediawisp.com']);
  });
});

/* ---------------------------------------------------------------------------------------------- */
/* Packaging                                                                                       */
/* ---------------------------------------------------------------------------------------------- */

const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as Record<string, unknown> & {
  scripts: Record<string, string>;
  files: string[];
  bin: Record<string, string>;
  devDependencies: Record<string, string>;
};

describe('package.json', () => {
  it('has no runtime dependencies of any kind: the MCP SDK and zod are bundled at build time', () => {
    for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies', 'bundleDependencies', 'bundledDependencies']) expect(manifest[field], field).toBeUndefined();
    // Bundled libraries are pinned exactly so that what ships is what was reviewed.
    expect(manifest.devDependencies['@modelcontextprotocol/sdk']).toMatch(/^\d+\.\d+\.\d+$/);
    expect(manifest.devDependencies.zod).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('runs nothing when it is installed', () => {
    const lifecycle = ['preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare', 'dependencies'];
    expect(Object.keys(manifest.scripts).filter((name) => lifecycle.includes(name))).toEqual([]);
    expect(manifest.scripts).not.toHaveProperty('postinstall');
    expect(manifest).not.toHaveProperty('gypfile');
  });

  it('publishes an allow-list of files, and the two commands point at the same built file', () => {
    expect(manifest.files).toEqual(['dist', '!dist/metafile-*.json', 'assets', 'skills', 'CHANGELOG.md', 'THIRD-PARTY-NOTICES.md']);
    expect(manifest.bin).toEqual({ 'silence-remover-mcp': 'dist/cli.js', 'mediawisp-silence': 'dist/cli.js' });
    expect(manifest.license).toBe('MIT');
    expect(manifest.type).toBe('module');
    expect(manifest.private).not.toBe(true);
  });
});

interface LockEntry {
  version?: string;
  resolved?: string;
  integrity?: string;
  dev?: boolean;
  optional?: boolean;
  hasInstallScript?: boolean;
  link?: boolean;
}

describe('package-lock.json (the build toolchain)', () => {
  const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8')) as { lockfileVersion: number; packages: Record<string, LockEntry> };
  const entries = Object.entries(lock.packages).filter(([path]) => path !== '');

  it('has no production packages at all: everything in it is a development tool', () => {
    expect(entries.filter(([, entry]) => !entry.dev).map(([path]) => path)).toEqual([]);
    expect(lock.lockfileVersion).toBeGreaterThanOrEqual(3);
  });

  it('takes every package from the public npm registry, with an integrity hash', () => {
    const offenders = entries.filter(([, entry]) => !(entry.resolved?.startsWith('https://registry.npmjs.org/') && entry.integrity?.startsWith('sha512-'))).map(([path]) => path);
    expect(offenders).toEqual([]);
  });

  it('install scripts exist only in two development tools (esbuild, and fsevents, which is optional and macOS only)', () => {
    expect(entries.filter(([, entry]) => entry.hasInstallScript).map(([path]) => path)).toEqual(['node_modules/esbuild', 'node_modules/fsevents']);
  });
});
