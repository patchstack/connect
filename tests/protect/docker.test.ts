import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DOCKER_MARK, dockerInstrumentLine, finalStage } from '../../src/protect/install/docker.js';
import { probeChecks, unwireProbes, wireProbes } from '../../src/protect/install/probes.js';

// A Docker final stage installs (or copies) the node_modules the app runs with, where no package.json step
// runs on them. `protect` adds a RUN line after it that instruments them, `protect --check` names a final
// stage without one, and removal takes the line out again.

const root = resolve(__dirname, '../..');
const cli = join(root, 'dist', 'cli.js');
const INCLUDE = '*,profile:advisories,profile:express';
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function app(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'ps-docker-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', scripts: { start: 'node server.js' }, dependencies: { express: '5' } }, null, 2));
  writeFileSync(join(dir, 'server.js'), "const express = require('express');\nconst app = express();\napp.use(express.json());\napp.listen(3000);\n");
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

const MULTI_STAGE = `FROM node:22 AS build
WORKDIR /app
COPY . .
RUN npm ci
RUN npm run build

FROM node:22-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev \\
  && npm cache clean --force
COPY --from=build /app/dist ./dist
CMD ["node", "dist/server.js"]
`;

// The same with an install that runs no lifecycle scripts, so the app's postinstall never runs there.
const IGNORING = MULTI_STAGE.replace('npm ci --omit=dev', 'npm ci --omit=dev --ignore-scripts');

const lineAfter = (text: string, before: string) => {
  const lines = text.split('\n');
  return lines.slice(lines.indexOf(before) + 1, lines.indexOf(before) + 3);
};

describe('a Docker final stage', () => {
  it('gets the instrument line after its own install, once, and nothing in the build stage', () => {
    const dir = app({ Dockerfile: IGNORING });
    expect(wireProbes(dir, 'express').changed).toEqual(expect.arrayContaining(['package.json', 'Dockerfile']));
    const wired = readFileSync(join(dir, 'Dockerfile'), 'utf8');
    expect(lineAfter(wired, '  && npm cache clean --force')).toEqual([DOCKER_MARK, dockerInstrumentLine(INCLUDE)]);
    expect(wired.split(DOCKER_MARK).length).toBe(2);
    expect(wired.indexOf(DOCKER_MARK)).toBeGreaterThan(wired.indexOf('FROM node:22-slim'));
    expect(finalStage(wired)).toMatchObject({ instrumented: true });

    // A second run changes nothing.
    expect(wireProbes(dir, 'express').changed).not.toContain('Dockerfile');
    expect(readFileSync(join(dir, 'Dockerfile'), 'utf8')).toBe(wired);

    // Removal leaves the Dockerfile as it was.
    expect(unwireProbes(dir).changed).toContain('Dockerfile');
    expect(readFileSync(join(dir, 'Dockerfile'), 'utf8')).toBe(IGNORING);
  });

  it('gets no line where the final stage\'s install runs the postinstall that instruments', () => {
    const dir = app({ Dockerfile: MULTI_STAGE });
    expect(wireProbes(dir, 'express').changed).not.toContain('Dockerfile');
    expect(readFileSync(join(dir, 'Dockerfile'), 'utf8')).toBe(MULTI_STAGE);
    expect(probeChecks(dir, false)).toContainEqual(expect.objectContaining({ label: 'the final stage of Dockerfile instruments the dependencies it installs', ok: true }));
  });

  it.each([
    ['distroless', 'FROM node:22 AS build\nWORKDIR /app\nCOPY . .\nRUN npm ci --ignore-scripts\n\nFROM gcr.io/distroless/nodejs22-debian12\nWORKDIR /app\nCOPY --from=build /app/node_modules ./node_modules\nCOPY --from=build /app/server.js ./\nCMD ["server.js"]\n'],
    ['Bun', 'FROM oven/bun:1\nWORKDIR /app\nCOPY package.json bun.lock ./\nRUN bun install --production\nCOPY . .\nCMD ["bun", "server.js"]\n'],
  ])('gets no line in a %s final stage, which has no npx to run it: a hint, and a deploy gap under --check', (_name, text) => {
    const dir = app({ Dockerfile: text });
    const wired = wireProbes(dir, 'express');
    expect(wired.changed).not.toContain('Dockerfile');
    expect(readFileSync(join(dir, 'Dockerfile'), 'utf8')).toBe(text);
    expect(wired.hint).toContain('Dockerfile: the final stage has no shell or npx');
    const check = probeChecks(dir, false).find((c) => c.label === 'the final stage of Dockerfile instruments the dependencies it installs');
    // No guard that installs the load-time hooks here, so nothing else adds the probes.
    expect(check).toMatchObject({ ok: false, deploy: true, hint: expect.stringContaining('in the build stage before node_modules is copied') });
    expect(check?.optional).toBeUndefined();
  });

  it('leaves alone the Dockerfile of another app below the one it wires', () => {
    const dir = app({ 'apps/web/package.json': '{"name":"web"}', 'apps/web/Dockerfile': IGNORING });
    expect(wireProbes(dir, 'express').changed).not.toContain('apps/web/Dockerfile');
    expect(readFileSync(join(dir, 'apps/web/Dockerfile'), 'utf8')).toBe(IGNORING);
  });

  it('gets the line after a COPY of node_modules from an earlier stage, in a folder below the app too', () => {
    const copy = 'FROM node:22 AS deps\nWORKDIR /app\nCOPY package*.json ./\nRUN npm ci --ignore-scripts\n\nFROM node:22-slim\nWORKDIR /app\nCOPY --from=deps /app/node_modules ./node_modules\nCOPY . .\nCMD ["node", "server.js"]\n';
    const dir = app({ 'deploy/Dockerfile': copy, 'Dockerfile.web': 'FROM node:22 AS build\nRUN npm ci && npm run build\nFROM nginx:alpine\nCOPY --from=build /app/dist /usr/share/nginx/html\n' });
    const changed = wireProbes(dir, 'express').changed;
    expect(changed).toContain('deploy/Dockerfile');
    // A final stage that serves static files has no node_modules to instrument.
    expect(changed).not.toContain('Dockerfile.web');
    // After the `COPY . .` that brings package.json, which comes after node_modules here.
    expect(lineAfter(readFileSync(join(dir, 'deploy/Dockerfile'), 'utf8'), 'COPY . .')).toEqual([DOCKER_MARK, dockerInstrumentLine(INCLUDE)]);
  });

  it('gets the line after the COPY that brings package.json, where node_modules comes in before it', () => {
    const text = 'FROM node:22 AS deps\nWORKDIR /app\nCOPY package*.json ./\nRUN npm ci --ignore-scripts\n\nFROM node:22-slim\nWORKDIR /app\nCOPY --from=deps /app/node_modules ./node_modules\nCOPY . .\nCMD ["node", "server.js"]\n';
    const dir = app({ Dockerfile: text });
    wireProbes(dir, 'express');
    expect(lineAfter(readFileSync(join(dir, 'Dockerfile'), 'utf8'), 'COPY . .')).toEqual([DOCKER_MARK, dockerInstrumentLine(INCLUDE)]);
    // Where package.json is in the stage before node_modules, the line stays after node_modules.
    const first = 'FROM node:22-slim\nWORKDIR /app\nCOPY package.json ./\nCOPY --from=deps /app/node_modules ./node_modules\nCOPY src ./src\nCMD ["node", "src/server.js"]\n';
    const other = app({ Dockerfile: first });
    wireProbes(other, 'express');
    expect(lineAfter(readFileSync(join(other, 'Dockerfile'), 'utf8'), 'COPY --from=deps /app/node_modules ./node_modules')).toEqual([DOCKER_MARK, dockerInstrumentLine(INCLUDE)]);
  });

  it('finds package.json copied from another stage, and does not take package-lock.json for it', () => {
    const fromBuild = 'FROM node:22 AS build\nWORKDIR /app\nCOPY . .\nRUN npm ci --ignore-scripts && npm run build\n\nFROM node:22-slim\nWORKDIR /app\nCOPY --from=build /app/node_modules ./node_modules\nCOPY --from=build /app/package.json ./\nCOPY --from=build /app/dist ./dist\nCMD ["node", "dist/server.js"]\n';
    const dir = app({ Dockerfile: fromBuild });
    wireProbes(dir, 'express');
    expect(lineAfter(readFileSync(join(dir, 'Dockerfile'), 'utf8'), 'COPY --from=build /app/package.json ./')).toEqual([DOCKER_MARK, dockerInstrumentLine(INCLUDE)]);
    const lockOnly = 'FROM node:22-slim\nWORKDIR /app\nCOPY --from=deps /app/node_modules ./node_modules\nCOPY package-lock.json ./\nCOPY src ./src\nCMD ["node", "src/server.js"]\n';
    const other = app({ Dockerfile: lockOnly });
    wireProbes(other, 'express');
    expect(lineAfter(readFileSync(join(other, 'Dockerfile'), 'utf8'), 'COPY --from=deps /app/node_modules ./node_modules')).toEqual([DOCKER_MARK, dockerInstrumentLine(INCLUDE)]);
  });

  it('puts the line after the final stage\'s WORKDIR, as in the React Router template\'s Dockerfile, and moves one placed before it', () => {
    // The Dockerfile React Router's create-react-router template ships.
    const template = [
      'FROM node:24-alpine AS development-dependencies-env', 'COPY . /app', 'WORKDIR /app', 'RUN npm ci', '',
      'FROM node:24-alpine AS production-dependencies-env', 'COPY ./package.json package-lock.json /app/', 'WORKDIR /app', 'RUN npm ci --omit=dev', '',
      'FROM node:24-alpine AS build-env', 'COPY . /app/', 'COPY --from=development-dependencies-env /app/node_modules /app/node_modules', 'WORKDIR /app', 'RUN npm run build', '',
      'FROM node:24-alpine', 'COPY ./package.json package-lock.json /app/', 'COPY --from=production-dependencies-env /app/node_modules /app/node_modules',
      'COPY --from=build-env /app/build /app/build', 'WORKDIR /app', 'CMD ["npm", "run", "start"]', '',
    ].join('\n');
    // The step in the build script, as for a React Router app: the production install runs no step.
    const dir = app({ Dockerfile: template });
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...pkg, scripts: { ...pkg.scripts, build: 'react-router build' } }, null, 2));
    wireProbes(dir, 'express');
    const wired = readFileSync(join(dir, 'Dockerfile'), 'utf8');
    const lines = wired.split('\n');
    expect(lines.slice(lines.lastIndexOf('WORKDIR /app') + 1, lines.lastIndexOf('WORKDIR /app') + 4)).toEqual([DOCKER_MARK, dockerInstrumentLine(INCLUDE), 'CMD ["npm", "run", "start"]']);
    expect(probeChecks(dir, false)).toContainEqual(expect.objectContaining({ label: 'the final stage of Dockerfile instruments the dependencies it installs', ok: true }));

    // A line before the WORKDIR runs in `/`, with no app there: a ✗ under --check, and the next protect moves it.
    const before = template.replace('COPY --from=build-env /app/build /app/build\n', `COPY --from=build-env /app/build /app/build\n${DOCKER_MARK}\n${dockerInstrumentLine(INCLUDE)}\n`);
    writeFileSync(join(dir, 'Dockerfile'), before);
    expect(probeChecks(dir, false).find((c) => c.label === 'the final stage of Dockerfile instruments the dependencies it installs')).toMatchObject({ ok: false });
    expect(wireProbes(dir, 'express').changed).toContain('Dockerfile');
    expect(readFileSync(join(dir, 'Dockerfile'), 'utf8')).toBe(wired);
    expect(unwireProbes(dir).changed).toContain('Dockerfile');
    expect(readFileSync(join(dir, 'Dockerfile'), 'utf8')).toBe(template);
  });

  it('without the line is a ✗ that names the file and the fix, marked as a deploy gap', () => {
    const dir = app({ Dockerfile: IGNORING });
    wireProbes(dir, 'express');
    expect(probeChecks(dir, false)).toContainEqual(expect.objectContaining({ label: 'the final stage of Dockerfile instruments the dependencies it installs', ok: true }));
    writeFileSync(join(dir, 'Dockerfile'), IGNORING);
    const failing = probeChecks(dir, false).find((c) => c.label === 'the final stage of Dockerfile instruments the dependencies it installs');
    expect(failing).toMatchObject({ ok: false, deploy: true });
    expect(failing?.optional).toBeUndefined();
    expect(failing?.hint).toContain(`add \`${dockerInstrumentLine(INCLUDE)}\` after line 11 (\`npm ci --omit=dev --ignore-scripts && npm cache clean --force\`)`);
    // A later install undoes the line before it.
    writeFileSync(join(dir, 'Dockerfile'), `${IGNORING.replace('COPY --from', `${DOCKER_MARK}\n${dockerInstrumentLine(INCLUDE)}\nRUN npm install --ignore-scripts sharp\nCOPY --from`)}`);
    expect(probeChecks(dir, false).find((c) => c.label.startsWith('the final stage of Dockerfile'))).toMatchObject({ ok: false });
  });

  // The Express guard protect writes installs the load-time hooks, which add the probes without the
  // line: a final stage without it is a note (`!`), and --strict passes. Without a guard (above) it fails.
  it.skipIf(!existsSync(cli))('is a note under protect --check where the guard\'s load-time hooks add the probes', () => {
    const dir = app({ Dockerfile: IGNORING });
    const run = (...args: string[]) => spawnSync(process.execPath, [cli, 'protect', ...args], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, HOME: dir, PATCHSTACK_ENDPOINT: 'http://127.0.0.1:1/monitor/pulse/manifest', PATCHSTACK_TELEMETRY: 'off' },
    });
    expect(run().status).toBe(0);
    expect(run('--check', '--strict').status).toBe(0);
    writeFileSync(join(dir, 'Dockerfile'), IGNORING);
    const plain = run('--check');
    expect(plain.status, plain.stdout).toBe(0);
    expect(plain.stdout).toMatch(/! the final stage of Dockerfile instruments the dependencies it installs — .*; the load-time hooks the guard installs still add the probes/);
    expect(run('--check', '--strict').status).toBe(0);
  }, 60_000);

  it.skipIf(!existsSync(cli))('ends up instrumented when the line runs after an install that ran no scripts', () => {
    // The final stage as the image runs it: node_modules from `npm ci --omit=dev --ignore-scripts` (no
    // postinstall), Connect among them, then the RUN line through a shell.
    const dir = app({});
    const modules = join(dir, 'node_modules');
    mkdirSync(join(modules, 'lib-a'), { recursive: true });
    writeFileSync(join(modules, 'lib-a', 'package.json'), JSON.stringify({ name: 'lib-a', version: '1.0.0', main: 'index.js' }));
    writeFileSync(join(modules, 'lib-a', 'index.js'), 'exports.parse = function parse(input) { return String(input).split("&"); };\n');
    mkdirSync(join(modules, '@patchstack'), { recursive: true });
    symlinkSync(root, join(modules, '@patchstack', 'connect'), 'dir');
    mkdirSync(join(modules, '.bin'));
    symlinkSync(cli, join(modules, '.bin', 'patchstack-connect'));
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...pkg, dependencies: { 'lib-a': '1.0.0', '@patchstack/connect': '*' } }, null, 2));
    const result = spawnSync('sh', ['-c', dockerInstrumentLine(INCLUDE).replace(/^RUN /, '')], {
      cwd: dir,
      encoding: 'utf8',
      env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: dir, npm_config_cache: join(dir, '.npm'), PATCHSTACK_ENDPOINT: 'http://127.0.0.1:1/monitor/pulse/manifest', PATCHSTACK_TELEMETRY: 'off' },
    });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    expect(readFileSync(join(modules, 'lib-a', 'index.js'), 'utf8')).toContain('__patchstack_probes');
  }, 60_000);
});

describe('a Docker final stage protect does not fully read', () => {
  const LABEL = 'the final stage of Dockerfile instruments the dependencies it installs';
  const check = (dir: string) => probeChecks(dir, false).find((c) => c.label === LABEL);

  it.each([
    // Bun's documented layout: the release stage builds on `base`, which is oven/bun, with no npx.
    ['Bun\'s multi-stage layout', [
      'FROM oven/bun:1 AS base', 'WORKDIR /usr/src/app', '',
      'FROM base AS install', 'RUN mkdir -p /temp/prod', 'COPY package.json bun.lock /temp/prod/', 'RUN cd /temp/prod && bun install --frozen-lockfile --production', '',
      'FROM base AS prerelease', 'COPY . .', 'RUN bun run build', '',
      'FROM base AS release', 'COPY --from=install /temp/prod/node_modules node_modules', 'COPY --from=prerelease /usr/src/app/index.ts .',
      'COPY --from=prerelease /usr/src/app/package.json .', 'USER bun', 'ENTRYPOINT [ "bun", "run", "index.ts" ]', '',
    ].join('\n'), 'manual'],
    // A static site served by a global install: no app dependencies in the stage.
    ['a static stage with a global serve', 'FROM node:22-alpine AS build\nWORKDIR /app\nCOPY . .\nRUN npm ci && npm run build\n\nFROM node:22-alpine\nRUN npm install -g serve\nCOPY --from=build /app/dist ./dist\nCMD ["serve", "-s", "dist"]\n', null],
    // Next.js standalone: the `.prisma` copy is not the app's node_modules.
    ['Next.js standalone with a .prisma copy', 'FROM node:22-alpine AS builder\nWORKDIR /app\nCOPY . .\nRUN npm ci && npm run build\n\nFROM node:22-alpine AS runner\nWORKDIR /app\nCOPY --from=builder /app/.next/standalone ./\nCOPY --from=builder /app/.next/static ./.next/static\nCOPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma\nCMD ["node", "server.js"]\n', null],
  ])('%s is left unedited', (_name, text, hinted) => {
    const dir = app({ Dockerfile: text });
    const wired = wireProbes(dir, 'express');
    expect(readFileSync(join(dir, 'Dockerfile'), 'utf8')).toBe(text);
    expect(wired.changed).not.toContain('Dockerfile');
    if (hinted) expect(wired.hint).toContain('Dockerfile: the final stage has no shell or npx');
    else expect(check(dir)).toBeUndefined();
  });

  it('puts the line after a later build in the stage, so a browser build reads the original files, and moves one placed before it', () => {
    const text = 'FROM node:22\nWORKDIR /app\nCOPY package*.json ./\nRUN npm ci --ignore-scripts\nCOPY . .\nRUN npx esbuild client/main.js --bundle --outdir=public\nCMD ["node", "server.js"]\n';
    const dir = app({ Dockerfile: text });
    wireProbes(dir, 'express');
    const wired = readFileSync(join(dir, 'Dockerfile'), 'utf8');
    expect(lineAfter(wired, 'RUN npx esbuild client/main.js --bundle --outdir=public')).toEqual([DOCKER_MARK, dockerInstrumentLine(INCLUDE)]);
    expect(check(dir)).toMatchObject({ ok: true });
    // Before the build, it is a ✗, and the next protect moves it.
    const early = text.replace('COPY . .\n', `COPY . .\n${DOCKER_MARK}\n${dockerInstrumentLine(INCLUDE)}\n`);
    writeFileSync(join(dir, 'Dockerfile'), early);
    expect(check(dir)).toMatchObject({ ok: false, deploy: true });
    wireProbes(dir, 'express');
    expect(readFileSync(join(dir, 'Dockerfile'), 'utf8')).toBe(wired);
  });

  it.each([
    ['a whole-app copy from a stage', 'FROM node:22 AS deps\nWORKDIR /app\nCOPY . .\nRUN npm ci --omit=dev --ignore-scripts\n\nFROM node:22-slim\nCOPY --from=deps /app /srv\nWORKDIR /srv\nCMD ["node", "server.js"]\n', 'WORKDIR /srv'],
    ['a heredoc install', 'FROM node:22-slim\nWORKDIR /app\nCOPY . .\nRUN <<EOF\nnpm ci --omit=dev --ignore-scripts\nnpm cache clean --force\nEOF\nCMD ["node", "server.js"]\n', 'EOF'],
  ])('%s is a gap under --check, and gets the line', (_name, text, after) => {
    const dir = app({ Dockerfile: text, 'package.json': JSON.stringify({ name: 'app', scripts: { build: 'tsc', start: 'node server.js' }, dependencies: { express: '5' } }) });
    wireProbes(dir, 'express');
    expect(lineAfter(readFileSync(join(dir, 'Dockerfile'), 'utf8'), after)).toEqual([DOCKER_MARK, dockerInstrumentLine(INCLUDE)]);
    writeFileSync(join(dir, 'Dockerfile'), text);
    expect(check(dir)).toMatchObject({ ok: false, deploy: true });
  });

  it('follows a node_modules copy to the stage it comes from: a postinstall that instruments there passes', () => {
    const text = 'FROM node:22 AS deps\nWORKDIR /app\nCOPY package*.json ./\nRUN npm ci --omit=dev\n\nFROM gcr.io/distroless/nodejs22-debian12\nWORKDIR /app\nCOPY --from=deps /app/node_modules ./node_modules\nCOPY . .\nCMD ["server.js"]\n';
    const dir = app({ Dockerfile: text });
    wireProbes(dir, 'express');
    expect(readFileSync(join(dir, 'Dockerfile'), 'utf8')).toBe(text);
    expect(check(dir)).toMatchObject({ ok: true });
  });

  it('cannot tell where a stage with no shell copies node_modules from an image built elsewhere: a ? that --strict exits 2 on', () => {
    const text = 'FROM gcr.io/distroless/nodejs22-debian12\nWORKDIR /app\nCOPY --from=registry.example.com/app-deps:1 /app/node_modules ./node_modules\nCOPY . .\nCMD ["server.js"]\n';
    const dir = app({ Dockerfile: text, 'package.json': JSON.stringify({ name: 'app', type: 'module', scripts: { build: 'tsc', start: 'node server.js' }, dependencies: { express: '5' } }),
      'server.js': "import express from 'express';\nconst app = express();\napp.use(express.json());\napp.listen(3000);\n" });
    const wired = wireProbes(dir, 'express');
    expect(readFileSync(join(dir, 'Dockerfile'), 'utf8')).toBe(text);
    expect(wired.hint).toContain('registry.example.com/app-deps:1');
    expect(check(dir)).toMatchObject({ ok: false, deploy: true, unverifiable: true });
    if (!existsSync(cli)) return;
    const run = (...args: string[]) => spawnSync(process.execPath, [cli, 'protect', ...args], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, HOME: dir, PATCHSTACK_ENDPOINT: 'http://127.0.0.1:1/monitor/pulse/manifest', PATCHSTACK_TELEMETRY: 'off' },
    });
    expect(run().status).toBe(0);
    const strict = run('--check', '--strict');
    expect(strict.stdout).toMatch(/\? the final stage of Dockerfile instruments the dependencies it installs/);
    expect(strict.status, strict.stdout).toBe(2);
    expect(run('--check').status).toBe(0);
  }, 60_000);

  it('passes a single stage whose build script runs the step', () => {
    const text = 'FROM node:22\nWORKDIR /app\nCOPY package*.json ./\nRUN npm ci --ignore-scripts\nCOPY . .\nRUN npm run build\nCMD ["node", "server.js"]\n';
    const dir = app({ Dockerfile: text, 'package.json': JSON.stringify({ name: 'app', scripts: { build: 'tsc', start: 'node server.js' }, dependencies: { express: '5' } }) });
    wireProbes(dir, 'express');
    expect(readFileSync(join(dir, 'Dockerfile'), 'utf8')).toBe(text);
    expect(check(dir)).toMatchObject({ ok: true });
  });
});
