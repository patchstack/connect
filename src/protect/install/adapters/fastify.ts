// Adapter: Fastify (Node). Scaffolds the Fastify guard plugin and registers it on the app —
// `app.register(patchstackFastify)` right after the `fastify()` instance is created. An app that the
// fastify-cli starts (`fastify start app.js`, the `create-fastify` layout) creates no instance: its entry
// exports a plugin, `async function (fastify, opts) {…}`, and the guard is registered first inside it.
import { join } from 'node:path';
import { hasDependency, read } from '../util.js';
import { findAppInstance, type AppInstance } from '../find-app.js';
import { wireRegister, verifyRegister, type RegisterSpec } from '../register.js';
import { scriptChain, scriptCommand } from '../../../architecture.js';
import type { Adapter } from '../types.js';

const SPEC: RegisterSpec = {
  // `fastify(…)`, or `require('fastify')(…)` (with the string's contents blanked where the source is read masked).
  appRe: /(?:const|let|var)\s+([A-Za-z_$][\w$]*)(?:\s*:\s*[^=;\n]+?)?\s*=\s*(?:fastify|Fastify|require\(\s*(['"])(?:fastify|\u0001{7})\2\s*\))\s*\(/,
  guardTemplate: 'fastify-plugin.ts',
  guardTemplateEsm: 'fastify-plugin.js',
  guardTemplateCjs: 'fastify-plugin.cjs',
  importName: 'patchstackFastify',
  call: (v) => `${v}.register(patchstackFastify);`,
  label: 'Fastify app',
  manualHint: 'add `app.register(patchstackFastify)` right after you create your fastify() app',
};

/** `module.exports = async function (fastify, opts) {` or `export default async function (fastify, opts) {`. */
const PLUGIN_EXPORT = /^\s*(?:module\.exports\s*=|export\s+default)\s*(?:async\s+)?function\b\s*[\w$]*\s*\(\s*([A-Za-z_$][\w$]*)[^)]*\)\s*\{\s*$/m;

/** The plugin file a package script starts with `fastify start`, where it exports the plugin as above. */
function cliEntry(cwd: string): AppInstance | null {
  let scripts: Record<string, unknown> = {};
  try {
    scripts = ((JSON.parse(read(join(cwd, 'package.json'))) as { scripts?: Record<string, unknown> }).scripts) ?? {};
  } catch {
    return null;
  }
  for (const name of ['start', ...Object.keys(scripts).filter((key) => key !== 'start')]) {
    const script = scripts[name];
    if (typeof script !== 'string') continue;
    for (const step of scriptChain(script).steps) {
      if (step.dir !== '.') continue;
      const command = scriptCommand(step.text);
      if (command?.tool !== 'fastify' || command.args[0] !== 'start') continue;
      const file = command.args.slice(1).reverse().find((arg) => /^[^-].*\.(?:c|m)?(?:j|t)s$/.test(arg))?.replace(/^\.\//, '');
      if (file === undefined || file.startsWith('../')) continue;
      let source: string;
      try {
        source = read(join(cwd, file));
      } catch {
        continue;
      }
      const found = PLUGIN_EXPORT.exec(source);
      if (found) return { relPath: file, appVar: found[1]!, others: [] };
    }
  }
  return null;
}

const PLUGIN_SPEC: RegisterSpec = {
  ...SPEC,
  appRe: PLUGIN_EXPORT,
  find: cliEntry,
  callInside: true,
  label: 'Fastify plugin entry',
  manualHint: 'add `fastify.register(patchstackFastify)` as the first line of the plugin your `fastify start` script loads',
};

/** The spec for this app: its `fastify()` instance, or else the plugin entry `fastify start` loads. */
const specFor = (cwd: string): RegisterSpec => (findAppInstance(cwd, SPEC.appRe) === null && cliEntry(cwd) !== null ? PLUGIN_SPEC : SPEC);

export const fastifyAdapter: Adapter = {
  name: 'fastify',
  label: 'Fastify (Node)',
  detect: (cwd) => hasDependency(cwd, 'fastify') && (findAppInstance(cwd, SPEC.appRe) !== null || cliEntry(cwd) !== null),
  wire: (cwd, opts) => wireRegister(cwd, opts, specFor(cwd)),
  verify: (cwd) => verifyRegister(cwd, specFor(cwd)),
};
