// `patchstack-connect protect --probes`: also add dormant probes to the app's build. Opt-in and experimental.
//
// Each app gets what reaches it without NODE_OPTIONS or a preload, which many hosts do not let an app set:
//   - Vite, SvelteKit, React Router, TanStack Start, Nuxt: the build plugin or module.
//   - Next.js: the config wrapper (its server and edge builds), `probes instrument` with the Next.js
//     profile in the build script (Next.js's own server, which runs from node_modules), and
//     `instrumentation.ts`, which installs the request seam for Next.js's server and creates the guard in
//     the server's process so probe rules apply there.
//   - Servers without a bundler (Express, Fastify, NestJS, Hono, Koa, or any other with a guard):
//     `probes instrument` in the build script, or in `postinstall` where there is no build script.
//
// Only a file whose shape is plain enough to read is edited, by inserting text at positions taken from
// its syntax tree; the rest of the file is kept byte for byte. What is already there is left alone, so
// running it again changes nothing, and `protect --remove-probes` takes out what this added. Anything
// else gets the line to add by hand.
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type tsType from 'typescript';
import { writeProjectFileSync } from '../../safe-file.js';
import { parsedSource, sourceCompiler, type Compiler } from './syntax.js';
import { log, read } from './util.js';

const MODULE = '@patchstack/connect/probes';
const EXTENSIONS = ['ts', 'mts', 'js', 'mjs', 'cjs', 'cts'];

export interface ProbeWiring {
  /** Repo-relative files changed. */
  changed: string[];
  /** What to do by hand, when the config could not be edited, or the stack has no build to add to. */
  hint: string | null;
}

type Kind = 'vite' | 'next' | 'nuxt';

const STACKS: Record<string, Kind> = {
  'tanstack-start': 'vite',
  'tanstack-supabase': 'vite',
  'react-router': 'vite',
  sveltekit: 'vite',
  nextjs: 'next',
  nuxt: 'nuxt',
};

const INSTRUMENT = 'patchstack-connect probes instrument';
const NEXT_INCLUDE = '*,profile:nextjs';
/**
 * Stacks whose server code the Vite plugin does not reach, so the build script also instruments on disk
 * before the build: React Router's runtime stays external to the server build and loads from
 * `node_modules`, and SvelteKit's adapter-node bundles `@sveltejs/kit/node` (which turns each Node request
 * into a `Request`) into `build/handler.js` with its own bundler, after Vite.
 */
const DISK_INCLUDE: Readonly<Record<string, string>> = { 'react-router': '*,profile:react-router', sveltekit: '*,profile:sveltekit' };

const RUNTIME_HINT =
  'dormant probes for a server without a build step: run `npx @patchstack/connect probes instrument` after each install ' +
  '(in the build script or postinstall), or start it with `node --import @patchstack/connect/probes/register`';

const MANUAL: Record<Kind, string> = {
  vite: `add \`patchstackProbes()\` from '${MODULE}' to the Vite config's plugins`,
  next: `wrap the Next.js config: \`export default withPatchstackProbes(config)\`, from '${MODULE}'`,
  nuxt: `add \`patchstackProbesNuxt()\` from '${MODULE}' to the Nuxt config's modules`,
};

/** Stacks whose server runs its dependencies from node_modules, with no bundler to add a plugin to. */
const SERVERS = new Set(['express', 'fastify', 'nestjs', 'generic']);

/** Add dormant probes to the build of the app at `cwd`, which the adapter `stack` wired. */
export function wireProbes(cwd: string, stack: string): ProbeWiring {
  const kind = STACKS[stack];
  if (kind === undefined) {
    if (!SERVERS.has(stack)) {
      log(RUNTIME_HINT);
      return { changed: [], hint: RUNTIME_HINT };
    }
    return wireInstrumentScript(cwd, null);
  }
  if (kind === 'next') {
    const config = wireConfig(cwd, kind);
    const script = wireInstrumentScript(cwd, NEXT_INCLUDE);
    const hook = wireNextInstrumentation(cwd);
    const hints = [config.hint, script.hint, hook.hint].filter((h): h is string => h !== null);
    return { changed: [...config.changed, ...script.changed, ...hook.changed], hint: hints.length > 0 ? hints.join('\n') : null };
  }
  const config = wireConfig(cwd, kind);
  const disk = DISK_INCLUDE[stack];
  if (disk === undefined) return config;
  const script = wireInstrumentScript(cwd, disk);
  const hints = [config.hint, script.hint].filter((h): h is string => h !== null);
  return { changed: [...config.changed, ...script.changed], hint: hints.length > 0 ? hints.join('\n') : null };
}

function wireConfig(cwd: string, kind: Kind): ProbeWiring {
  const base = kind === 'vite' ? 'vite.config' : kind === 'next' ? 'next.config' : 'nuxt.config';
  const file = EXTENSIONS.map((ext) => `${base}.${ext}`).find((name) => existsSync(join(cwd, name)));
  const ts = sourceCompiler(cwd);
  const manual = (why: string): ProbeWiring => {
    const hint = `dormant probes: ${why}; ${MANUAL[kind]}`;
    log(hint);
    return { changed: [], hint };
  };
  if (!file) return manual(`no ${base} file`);
  if (!ts) return manual('no TypeScript parser to read the config with');
  const source = read(join(cwd, file));
  if (/\b(patchstackProbes|patchstackProbesNuxt|withPatchstackProbes)\b/.test(source)) return { changed: [], hint: null };
  const tree = parsedSource(ts, file, source);
  if (!tree) return manual(`${file} does not parse`);
  const edits = kind === 'next' ? nextEdits(ts, tree, file) : arrayEdits(ts, tree, kind);
  if (!edits) return manual(`${file} is not in a shape this can edit`);
  let out = source;
  for (const edit of edits.sort((a, b) => b.at - a.at)) out = out.slice(0, edit.at) + edit.text + out.slice(edit.at);
  writeProjectFileSync(cwd, file, out);
  log(`added dormant probes to ${file}`);
  return { changed: [file], hint: null };
}

interface Edit {
  at: number;
  text: string;
}

const unwrap = (ts: Compiler, node: tsType.Expression): tsType.Expression => {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression;
  return node;
};

/** The import line, after the last import (ES modules) or as a `require` at the top (CommonJS). */
function importEdit(ts: Compiler, tree: tsType.SourceFile, name: string, commonjs: boolean): Edit {
  if (commonjs) {
    // After the directive prologue ('use strict'), which must stay first to apply.
    const directives = tree.statements.filter((s, i) => tree.statements.slice(0, i + 1).every((d) => ts.isExpressionStatement(d) && ts.isStringLiteral(d.expression)));
    const last = directives[directives.length - 1];
    return last ? { at: last.end, text: `\nconst { ${name} } = require('${MODULE}');` } : { at: firstStatementStart(tree), text: `const { ${name} } = require('${MODULE}');\n` };
  }
  const imports = tree.statements.filter(ts.isImportDeclaration);
  const last = imports[imports.length - 1];
  return last ? { at: last.end, text: `\nimport { ${name} } from '${MODULE}';` } : { at: firstStatementStart(tree), text: `import { ${name} } from '${MODULE}';\n` };
}

function firstStatementStart(tree: tsType.SourceFile): number {
  const first = tree.statements[0];
  return first ? first.getStart(tree) : 0;
}

/** `export default X` or `module.exports = X`: the exported expression, and whether the file is CommonJS. */
function exported(ts: Compiler, tree: tsType.SourceFile): { node: tsType.Expression; commonjs: boolean } | null {
  const defaults = tree.statements.filter((s): s is tsType.ExportAssignment => ts.isExportAssignment(s) && !s.isExportEquals);
  const assigns = tree.statements.filter(
    (s): s is tsType.ExpressionStatement =>
      ts.isExpressionStatement(s) &&
      ts.isBinaryExpression(s.expression) &&
      s.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      s.expression.left.getText(tree) === 'module.exports',
  );
  if (defaults.length + assigns.length !== 1) return null;
  if (defaults[0]) return { node: defaults[0].expression, commonjs: false };
  return { node: (assigns[0]!.expression as tsType.BinaryExpression).right, commonjs: true };
}

/**
 * Next.js: wrap the exported config, when it is an object literal or a name. Anything else (a call to
 * another wrapper, a re-export) is left for the hand, with the line to add.
 */
function nextEdits(ts: Compiler, tree: tsType.SourceFile, file: string): Edit[] | null {
  const found = exported(ts, tree);
  if (!found) return null;
  const commonjs = found.commonjs || file.endsWith('.cjs');
  const node = found.node;
  const inner = unwrap(ts, node);
  if (!ts.isObjectLiteralExpression(inner) && !ts.isIdentifier(inner)) return null;
  return [
    importEdit(ts, tree, 'withPatchstackProbes', commonjs),
    { at: node.getStart(tree), text: 'withPatchstackProbes(' },
    { at: node.end, text: ')' },
  ];
}

/** Vite and Nuxt: append to the `plugins` or `modules` array of the object the config exports. */
function arrayEdits(ts: Compiler, tree: tsType.SourceFile, kind: 'vite' | 'nuxt'): Edit[] | null {
  const found = exported(ts, tree);
  if (!found) return null;
  let node = unwrap(ts, found.node);
  // defineConfig({...}) / defineNuxtConfig({...}), or the object itself.
  if (ts.isCallExpression(node) && node.arguments.length === 1) node = unwrap(ts, node.arguments[0]!);
  if (!ts.isObjectLiteralExpression(node)) return null;
  const key = kind === 'vite' ? 'plugins' : 'modules';
  const call = kind === 'vite' ? 'patchstackProbes()' : 'patchstackProbesNuxt()';
  const name = kind === 'vite' ? 'patchstackProbes' : 'patchstackProbesNuxt';
  const props = node.properties.filter(
    (p) => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === key,
  );
  if (node.properties.some((p) => ts.isSpreadAssignment(p))) return null;
  const imp = importEdit(ts, tree, name, found.commonjs);
  if (props.length === 0) {
    const open = node.getStart(tree) + 1;
    return [imp, { at: open, text: ` ${key}: [${call}],` }];
  }
  const prop = props[0]!;
  if (props.length > 1 || !ts.isPropertyAssignment(prop)) return null;
  const array = unwrap(ts, prop.initializer);
  if (!ts.isArrayLiteralExpression(array)) return null;
  const elements = array.elements;
  if (elements.length === 0) return [imp, { at: array.getStart(tree) + 1, text: call }];
  const last = elements[elements.length - 1]!;
  return [imp, { at: last.end, text: `, ${call}` }];
}


// --- `probes instrument` in the app's scripts ------------------------------------------------------------

const instrumentCommand = (include: string | null) => (include ? `${INSTRUMENT} --include "${include}"` : INSTRUMENT);
const NAMES_INSTRUMENT = /\bpatchstack-connect probes instrument\b|@patchstack\/connect probes instrument\b/;

interface PackageJson {
  text: string;
  data: { scripts?: Record<string, unknown>; [key: string]: unknown };
  indent: string;
}

function readPackageJson(cwd: string): PackageJson | null {
  const file = join(cwd, 'package.json');
  if (!existsSync(file)) return null;
  const text = read(file);
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    if (data.scripts !== undefined && (typeof data.scripts !== 'object' || data.scripts === null || Array.isArray(data.scripts))) return null;
    const indent = /^([ \t]+)"/m.exec(text)?.[1] ?? '  ';
    return { text, data, indent };
  } catch {
    return null;
  }
}

function writePackageJson(cwd: string, pkg: PackageJson): void {
  let out = JSON.stringify(pkg.data, null, pkg.indent) + (pkg.text.endsWith('\n') ? '\n' : '');
  // Line endings as the file had them, so a Windows checkout sees only the changed line.
  if (pkg.text.includes('\r\n')) out = out.replace(/\n/g, '\r\n');
  writeProjectFileSync(cwd, 'package.json', out);
}

/**
 * `probes instrument` before the build (so a bundler that bundles dependencies without the plugin bundles
 * them with probes), or after install where there is no build script. Either way it runs where the
 * deployment's node_modules is made, and nothing needs to be set when the app starts.
 */
export function wireInstrumentScript(cwd: string, include: string | null): ProbeWiring {
  const command = instrumentCommand(include);
  const manual = (why: string): ProbeWiring => {
    const hint = `dormant probes: ${why}; run \`${command}\` after each install, before the app starts`;
    log(hint);
    return { changed: [], hint };
  };
  const pkg = readPackageJson(cwd);
  if (!pkg) return manual('no package.json this can read');
  const scripts = (pkg.data.scripts ?? {}) as Record<string, unknown>;
  if (Object.values(scripts).some((v) => typeof v === 'string' && NAMES_INSTRUMENT.test(v))) return { changed: [], hint: null };
  const build = scripts.build;
  const postinstall = scripts.postinstall;
  if (typeof build === 'string' && build.trim() !== '') {
    scripts.build = `${command} && ${build}`;
  } else if (build === undefined) {
    if (postinstall !== undefined && (typeof postinstall !== 'string' || postinstall.trim() === '')) return manual('the postinstall script is not a command this can extend');
    scripts.postinstall = typeof postinstall === 'string' ? `${postinstall} && ${command}` : command;
  } else {
    return manual('the build script is not a command this can extend');
  }
  pkg.data.scripts = scripts;
  writePackageJson(cwd, pkg);
  log(`added \`${command}\` to package.json ${typeof build === 'string' ? 'build' : 'postinstall'} script`);
  return { changed: ['package.json'], hint: null };
}

function unwireInstrumentScript(cwd: string): string[] {
  const pkg = readPackageJson(cwd);
  const scripts = pkg?.data.scripts as Record<string, unknown> | undefined;
  if (!pkg || !scripts) return [];
  let changed = false;
  for (const name of ['build', 'postinstall']) {
    const value = scripts[name];
    if (typeof value !== 'string') continue;
    for (const include of [NEXT_INCLUDE, ...Object.values(DISK_INCLUDE), null]) {
      const command = instrumentCommand(include);
      let next: string | null = null;
      if (value === command) next = '';
      else if (value.startsWith(`${command} && `)) next = value.slice(command.length + 4);
      else if (value.endsWith(` && ${command}`)) next = value.slice(0, -(command.length + 4));
      if (next === null) continue;
      if (next === '') delete scripts[name];
      else scripts[name] = next;
      changed = true;
      break;
    }
  }
  if (!changed) return [];
  writePackageJson(cwd, pkg);
  return ['package.json'];
}

// --- Next.js `instrumentation.ts` ------------------------------------------------------------------------

const HOOK_START = '  // Patchstack dormant probes (added by patchstack-connect protect --probes).';
const HOOK_END = '  // End of Patchstack dormant probes.';

/**
 * The block `register()` runs: in Next.js's Node server (not the edge runtime, and not while building),
 * install the request seam, so probe blocks inside Next.js are answered 403, and create the guard in this
 * process, where Next.js's own instrumented files run, so probe rules apply to them. The guard is not
 * awaited: the server does not wait for its first rule fetch.
 */
function hookBlock(guard: string): string {
  return [
    HOOK_START,
    '  if (process.env.NEXT_RUNTIME === "nodejs" && process.env.NEXT_PHASE !== "phase-production-build") {',
    '    (await import("@patchstack/connect/probes/next-server")).installNodeServerSeam();',
    `    void (await import("${guard}")).getPatchstackProtection();`,
    '  }',
    HOOK_END,
    '',
  ].join('\n');
}

const GUARDS = ['patchstack.next.ts', 'patchstack.next.js', 'src/patchstack.next.ts', 'src/patchstack.next.js'];
const HOOKS = ['ts', 'js', 'mjs'].flatMap((ext) => [`instrumentation.${ext}`, `src/instrumentation.${ext}`]);

export function wireNextInstrumentation(cwd: string): ProbeWiring {
  const manual = (why: string): ProbeWiring => {
    const hint = `dormant probes: ${why}; in instrumentation.ts, call \`installNodeServerSeam()\` from '@patchstack/connect/probes/next-server' in \`register()\` when \`process.env.NEXT_RUNTIME === "nodejs"\``;
    log(hint);
    return { changed: [], hint };
  };
  const guard = GUARDS.find((name) => existsSync(join(cwd, name)));
  if (!guard) return manual('no Patchstack guard for Next.js (patchstack.next.ts) found');
  const dir = guard.startsWith('src/') ? 'src/' : '';
  const existing = HOOKS.filter((name) => existsSync(join(cwd, name)));
  if (existing.length > 1) return manual(`more than one instrumentation file (${existing.join(', ')})`);
  const file = existing[0] ?? `${dir}instrumentation.${guard.endsWith('.js') ? 'js' : 'ts'}`;
  if (existing[0] && (existing[0].startsWith('src/') ? 'src/' : '') !== dir) return manual(`${existing[0]} is not beside ${guard}`);
  const block = hookBlock('./patchstack.next');
  if (!existsSync(join(cwd, file))) {
    writeProjectFileSync(cwd, file, `// Next.js instrumentation.\nexport async function register() {\n${block}}\n`);
    log(`added ${file}`);
    return { changed: [file], hint: instrumentationHookHint(cwd) };
  }
  const source = read(join(cwd, file));
  if (source.includes(HOOK_START) || /\binstall(?:Next|Node)ServerSeam\b/.test(source)) return { changed: [], hint: null };
  const ts = sourceCompiler(cwd);
  if (!ts) return manual('no TypeScript parser to read instrumentation with');
  const tree = parsedSource(ts, file, source);
  if (!tree) return manual(`${file} does not parse`);
  const exportsRegister = (node: tsType.Node) =>
    (ts.isFunctionDeclaration(node) && node.name?.text === 'register') ||
    (ts.isVariableStatement(node) && node.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === 'register')) ||
    (ts.isExportDeclaration(node) && /\bregister\b/.test(node.getText(tree)));
  const found = tree.statements.filter(exportsRegister);
  let out: string;
  if (found.length === 0) {
    if (/\bmodule\.exports\b|\bexports\.[A-Za-z_$]/.test(source)) return manual(`${file} is CommonJS`);
    out = `${source}${source.endsWith('\n') ? '' : '\n'}\nexport async function register() {\n${block}}\n`;
  } else {
    const fn = found[0]!;
    const exported = ts.isFunctionDeclaration(fn) && fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (found.length > 1 || !ts.isFunctionDeclaration(fn) || !exported || !fn.body || fn.asteriskToken) return manual(`${file} declares register() in a shape this cannot extend`);
    const isAsync = fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) === true;
    const open = fn.body.getStart(tree) + 1;
    out = `${source.slice(0, open)}\n${block}${source.slice(open).replace(/^\n/, '')}`;
    if (!isAsync) {
      const at = fn.getStart(tree) + source.slice(fn.getStart(tree)).indexOf('function');
      out = `${out.slice(0, at)}async ${out.slice(at)}`;
    }
  }
  writeProjectFileSync(cwd, file, out);
  log(`added the Next.js server seam to ${file}`);
  return { changed: [file], hint: instrumentationHookHint(cwd) };
}

/** Next.js before 15 runs instrumentation.ts only with `experimental.instrumentationHook`. */
function instrumentationHookHint(cwd: string): string | null {
  let version: string | undefined;
  try {
    version = JSON.parse(read(join(cwd, 'node_modules', 'next', 'package.json'))).version;
  } catch {
    try {
      const pkg = JSON.parse(read(join(cwd, 'package.json')));
      version = pkg.dependencies?.next ?? pkg.devDependencies?.next;
    } catch {
      version = undefined;
    }
  }
  const major = typeof version === 'string' ? Number(/(\d+)\./.exec(version)?.[1]) : NaN;
  if (!(major < 15)) return null;
  const hint = 'dormant probes: Next.js before 15 runs instrumentation.ts only with `experimental: { instrumentationHook: true }` in next.config; add it there';
  log(hint);
  return hint;
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function unwireNextInstrumentation(cwd: string): string[] {
  const changed: string[] = [];
  for (const file of HOOKS) {
    if (!existsSync(join(cwd, file))) continue;
    const source = read(join(cwd, file));
    // The marker lines, however a formatter indented them: from the start of the first to the end of the last.
    const startLine = new RegExp(`^[ \\t]*${escape(HOOK_START.trim())}[ \\t]*\\r?$`, 'm').exec(source);
    if (!startLine) continue;
    const endLine = new RegExp(`^[ \\t]*${escape(HOOK_END.trim())}[ \\t]*\\r?\\n?`, 'm').exec(source.slice(startLine.index));
    if (!endLine) continue;
    const rest = source.slice(0, startLine.index) + source.slice(startLine.index + endLine.index + endLine[0].length);
    const created = `// Next.js instrumentation.\nexport async function register() {\n}\n`;
    if (rest === created) {
      rmSync(join(cwd, file));
    } else {
      writeProjectFileSync(cwd, file, rest);
    }
    changed.push(file);
  }
  return changed;
}

/** Take out what `protect --probes` added: the instrument script, the Next.js hook, and the Next.js wrapper. */
export function unwireProbes(cwd: string): ProbeWiring {
  const changed = [...unwireInstrumentScript(cwd), ...unwireNextInstrumentation(cwd), ...unwrapNextConfig(cwd)];
  // Whatever is still there after that is in a shape this did not write: say where, never "nothing found".
  const configs = ['vite.config', 'nuxt.config', 'next.config'].flatMap((base) => EXTENSIONS.map((ext) => `${base}.${ext}`));
  const remaining = [...configs, ...HOOKS, 'package.json'].filter((name) => {
    if (!existsSync(join(cwd, name))) return false;
    return /\b(patchstackProbes|patchstackProbesNuxt|withPatchstackProbes|installNextServerSeam|installNodeServerSeam)\b|probes instrument/.test(read(join(cwd, name)));
  });
  const hint = remaining.length > 0 ? `dormant probes: remove what remains in ${remaining.join(', ')} by hand` : null;
  if (hint) log(hint);
  for (const file of changed) log(`removed dormant probes from ${file}`);
  return { changed, hint };
}

function unwrapNextConfig(cwd: string): string[] {
  const file = EXTENSIONS.map((ext) => `next.config.${ext}`).find((name) => existsSync(join(cwd, name)));
  const ts = sourceCompiler(cwd);
  if (!file || !ts) return [];
  const source = read(join(cwd, file));
  if (!source.includes('withPatchstackProbes')) return [];
  const tree = parsedSource(ts, file, source);
  const found = tree && exported(ts, tree);
  if (!tree || !found) return [];
  const call = found.node;
  if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression) || call.expression.text !== 'withPatchstackProbes' || call.arguments.length !== 1) return [];
  let out = source.slice(0, call.getStart(tree)) + call.arguments[0]!.getText(tree) + source.slice(call.end);
  for (const line of [
    "\nimport { withPatchstackProbes } from '@patchstack/connect/probes';",
    "\nconst { withPatchstackProbes } = require('@patchstack/connect/probes');",
    "import { withPatchstackProbes } from '@patchstack/connect/probes';\n",
    "const { withPatchstackProbes } = require('@patchstack/connect/probes');\n",
  ]) {
    if (out.includes(line)) {
      out = out.replace(line, '');
      break;
    }
  }
  if (out.includes('withPatchstackProbes')) return [];
  writeProjectFileSync(cwd, file, out);
  return [file];
}
