// esbuild plugin: instruments dependency code as esbuild loads it.
//
//   import { patchstackProbesEsbuild } from '@patchstack/connect/probes';
//   await esbuild.build({ bundle: true, platform: 'node', plugins: [patchstackProbesEsbuild()], … });
//
// Put it after any plugin that loads `node_modules` files itself: esbuild asks plugins in order and takes
// the first `onLoad` that answers, so a plugin listed later never sees a file this one instrumented. It
// only answers for files in esbuild's `file` namespace.
//
// The registry stub has to precede every probe. The plugin reserves the first line of each output file
// with a fixed comment through esbuild's `banner`, and when the build ends empties that line and puts the
// stub after the file's hashbang and directive prologue (`"use strict"` must stay first to keep its
// meaning), on the prologue's own line, so no line moves and the source maps stay valid. A Node build
// writes `patchstack-probes.json`, the map from probe globals to probe IDs, next to the output.
//
// Builds for the browser platform get no probes unless `client` is set: probe rules run on the server.
// They take the originals of dependencies `probes instrument` changed on disk.
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { ProbeBuildSession, probesDisabled, prologueEnd, type ProbeBuildOptions, type ProbeTarget } from './build.js';
import { onDiskOriginal } from './disk.js';

const PLACEHOLDER = '/*__patchstack_probes__*/';

/** Structural esbuild types: Connect does not depend on esbuild. */
interface EsbuildBuild {
  initialOptions: {
    /** esbuild: by output type. Bun.build: one string. */
    banner?: Record<string, string> | string;
    /** Bun.build: where the output runs. */
    target?: string;
    /** Bun.build's entry points; present only there. */
    entrypoints?: unknown;
    metafile?: boolean;
    outdir?: string;
    outfile?: string;
    write?: boolean;
    sourcemap?: unknown;
    absWorkingDir?: string;
    platform?: string;
    format?: string;
    conditions?: string[];
  };
  /** Bun.build: the options as it reads them; `initialOptions` there is a copy. */
  config?: { banner?: string };
  onStart(callback: () => void): void;
  onLoad(
    options: { filter: RegExp; namespace?: string },
    callback: (args: { path: string }) => Promise<{ contents: string; loader: EsbuildLoader } | undefined>,
  ): void;
  onEnd(callback: (result: EsbuildResult) => Promise<void> | void): void;
}

type EsbuildLoader = 'js' | 'jsx' | 'ts' | 'tsx';

/** The loader esbuild would pick for a file it reads itself. */
function loaderFor(file: string): EsbuildLoader {
  if (/\.(c|m)?ts$/.test(file)) return 'ts';
  if (file.endsWith('.tsx')) return 'tsx';
  if (file.endsWith('.jsx')) return 'jsx';
  return 'js';
}

interface EsbuildOutputFile {
  path: string;
  contents: Uint8Array;
  text?: string;
}

interface EsbuildResult {
  /** esbuild. Bun.build reports `success` instead. */
  errors?: unknown[];
  success?: boolean;
  /** Bun.build: the files it wrote. */
  outputs?: Array<{ path?: string }>;
  metafile?: { outputs: Record<string, unknown> };
  outputFiles?: EsbuildOutputFile[];
}

export interface EsbuildProbePlugin {
  name: string;
  setup(build: EsbuildBuild): void;
}

export interface EsbuildProbeOptions extends ProbeBuildOptions {
  /** Also instrument browser builds. Off by default. */
  client?: boolean;
  /** Where the output runs. Default: from `platform` and `conditions` (`workerd`, `worker`, `edge-light` mean edge). */
  target?: ProbeTarget;
}

/** Empty the reserved line, and put the stub after the hashbang and directive prologue. */
export function placeBanner(text: string, banner: string): string {
  const at = text.indexOf(PLACEHOLDER);
  if (at === -1) return text;
  const emptied = text.slice(0, at) + text.slice(at + PLACEHOLDER.length);
  if (!banner) return emptied;
  const pos = prologueEnd(emptied);
  return `${emptied.slice(0, pos)};${banner}${emptied.slice(pos)}`;
}

export function patchstackProbesEsbuild(options: EsbuildProbeOptions = {}): EsbuildProbePlugin {
  return {
    name: 'patchstack:probes',
    setup(build) {
      if (probesDisabled()) return;
      const initial = build.initialOptions;
      // Bun.build takes esbuild plugins, with its own options: `target` instead of `platform`, and one
      // string for `banner`.
      const bun = initial.entrypoints !== undefined;
      const conditions = initial.conditions ?? [];
      const target: ProbeTarget = options.target
        ?? (bun
          ? initial.target === 'browser' ? 'browser' : 'node'
          : conditions.some((c) => ['workerd', 'worker', 'edge-light'].includes(c)) || initial.platform === 'neutral'
            ? 'edge'
            : initial.platform === 'node'
              ? 'node'
              : 'browser');
      if (target === 'browser' && options.client !== true) {
        // A dependency `probes instrument` changed on disk goes into a browser bundle as it was.
        build.onLoad({ filter: /[\\/]node_modules[\\/].*\.(?:c|m)?js$/, namespace: 'file' }, async (args) => {
          const source = await readFile(args.path);
          if (!source.includes('__patchstack_probes')) return undefined;
          const original = onDiskOriginal(args.path);
          return original === null ? undefined : { contents: original, loader: 'js' };
        });
        return;
      }
      const format = initial.format === 'esm' || (bun && initial.format === undefined)
        ? 'esm'
        : initial.format === 'cjs' || (initial.format === undefined && initial.platform === 'node') ? 'cjs' : null;
      const sessionOptions = options;
      let session = new ProbeBuildSession(sessionOptions, target);
      if (bun) {
        const options = build.config ?? (initial as { banner?: string });
        const existing = typeof options.banner === 'string' ? options.banner : '';
        options.banner = existing ? `${PLACEHOLDER}\n${existing}` : PLACEHOLDER;
      } else {
        const banners = typeof initial.banner === 'object' && initial.banner !== null ? initial.banner : {};
        const existing = banners.js;
        initial.banner = { ...banners, js: existing ? `${PLACEHOLDER}\n${existing}` : PLACEHOLDER };
        initial.metafile = true;
      }

      build.onStart(() => {
        session = new ProbeBuildSession(sessionOptions, target);
      });
      build.onLoad({ filter: /[\\/](?:node_modules|npm)[\\/].*\.(?:(?:c|m)?js|jsx|tsx|(?:c|m)?ts)$/, namespace: 'file' }, async (args) => {
        const file = session.wants(args.path);
        if (!file) {
          // Another build's output carries its own probes; its probe map is carried into this one.
          if (/[\\/]node_modules[\\/]\./.test(args.path)) session.adopt(args.path, await readFile(args.path, 'utf8'));
          return undefined;
        }
        const source = await readFile(file, 'utf8');
        const out = session.transform(source, file);
        if (!out) return undefined;
        const map = out.map ? `\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(out.map)).toString('base64')}` : '';
        return { contents: out.code + map, loader: loaderFor(file) };
      });
      build.onEnd(async (result) => {
        if ((result.errors?.length ?? 0) > 0 || result.success === false) return;
        const banner = session.banner(format);
        if (bun) {
          for (const output of result.outputs ?? []) {
            const path = output?.path;
            if (typeof path !== 'string' || !/\.(c|m)?js$/.test(path) || !isAbsolute(path)) continue;
            let text: string;
            try {
              text = await readFile(path, 'utf8');
            } catch {
              continue; // an in-memory build: nothing written to place the stub in
            }
            if (text.includes(PLACEHOLDER)) await writeFile(path, placeBanner(text, banner));
          }
        } else if (result.outputFiles) {
          for (const output of result.outputFiles) {
            if (!/\.(c|m)?js$/.test(output.path)) continue;
            const text = new TextDecoder().decode(output.contents);
            if (!text.includes(PLACEHOLDER)) continue;
            const contents = new TextEncoder().encode(placeBanner(text, banner));
            Object.defineProperty(output, 'contents', { value: contents, configurable: true });
            Object.defineProperty(output, 'text', { value: new TextDecoder().decode(contents), configurable: true });
          }
        } else {
          for (const output of Object.keys(result.metafile?.outputs ?? {})) {
            if (!/\.(c|m)?js$/.test(output)) continue;
            const path = isAbsolute(output) ? output : join(initial.absWorkingDir ?? process.cwd(), output);
            const text = await readFile(path, 'utf8');
            if (text.includes(PLACEHOLDER)) await writeFile(path, placeBanner(text, banner));
          }
        }
        const manifest = session.manifestName();
        if (manifest && initial.write !== false && !(bun && !initial.outdir)) {
          const dir = initial.outdir ?? (initial.outfile ? dirname(initial.outfile) : '.');
          await writeFile(join(isAbsolute(dir) ? dir : join(initial.absWorkingDir ?? process.cwd(), dir), manifest), JSON.stringify(session.manifest()));
        }
      });
    },
  };
}
