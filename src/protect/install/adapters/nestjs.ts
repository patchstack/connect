// Adapter: NestJS. Wires the guard in the bootstrap file right after `NestFactory.create(...)`. On the
// default (Express) platform that is `app.use(patchstackMiddleware)`: Nest's INestApplication.use() accepts
// Express-style middleware, so this reuses the framework-agnostic guard rather than a Nest module +
// decorators. On the Fastify platform (`new FastifyAdapter()`) it is the Fastify guard plugin,
// `await app.register(patchstackFastify)`: Express-style middleware there reads the request body stream
// before Fastify parses it, and it hooks Fastify's request and reply as the Fastify adapter does.
import { join } from 'node:path';
import { hasDependency, read } from '../util.js';
import { findAppInstance } from '../find-app.js';
import { wireRegister, verifyRegister, type RegisterSpec } from '../register.js';
import type { Adapter } from '../types.js';

const SPEC: RegisterSpec = {
  appRe: /(?:const|let|var)\s+([A-Za-z_$][\w$]*)(?:\s*:\s*[^=;\n]+?)?\s*=\s*await\s+NestFactory\.create/,
  guardTemplate: 'generic-guard.ts',
  guardTemplateEsm: 'generic-guard.js',
  guardTemplateCjs: 'generic-guard.cjs',
  importName: 'patchstackMiddleware',
  call: (v) => `${v}.use(patchstackMiddleware);`,
  label: 'NestJS app',
  manualHint: 'add `app.use(patchstackMiddleware)` right after your NestFactory.create(...) call',
};

const FASTIFY_SPEC: RegisterSpec = {
  ...SPEC,
  guardTemplate: 'fastify-plugin.ts',
  guardTemplateEsm: 'fastify-plugin.js',
  guardTemplateCjs: 'fastify-plugin.cjs',
  importName: 'patchstackFastify',
  call: (v) => `await ${v}.register(patchstackFastify);`,
  label: 'NestJS app (Fastify)',
  manualHint: 'add `await app.register(patchstackFastify)` right after your NestFactory.create(...) call',
};

/** The Fastify platform's spec where the bootstrap creates the app with a FastifyAdapter, else the Express one. */
function specFor(cwd: string): RegisterSpec {
  const entry = findAppInstance(cwd, SPEC.appRe);
  if (entry === null) return SPEC;
  let source = '';
  try {
    source = read(join(cwd, entry.relPath));
  } catch {
    return SPEC;
  }
  return /@nestjs\/platform-fastify/.test(source) && /\bnew\s+FastifyAdapter\s*\(/.test(source) ? FASTIFY_SPEC : SPEC;
}

export const nestjsAdapter: Adapter = {
  name: 'nestjs',
  label: 'NestJS',
  detect: (cwd) => hasDependency(cwd, '@nestjs/core') && findAppInstance(cwd, SPEC.appRe) !== null,
  wire: (cwd, opts) => wireRegister(cwd, opts, specFor(cwd)),
  verify: (cwd) => verifyRegister(cwd, specFor(cwd)),
};
