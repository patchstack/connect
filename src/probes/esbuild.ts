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
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { EDGE_RUNTIME_CONDITIONS, ProbeBuildSession, advisoryListFor, edgeAllDependencies, probesDisabled, prologueEnd, type ProbeBuildOptions, type ProbeTarget } from './build.js';
import { browserOriginal } from './disk.js';
import { STARTER_FILE } from '../protect/probes/stub.js';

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
    define?: Record<string, string>;
  conditions?: string[];
  };
  /** Bun.build: the options as it reads them; `initialOptions` there is a copy. */
  config?: { banner?: string; sourcemap?: unknown; outdir?: string };
  onStart(callback: () => void | Promise<void>): void;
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
  /** Bun.build: the files it wrote, or, without `outdir`, holds in memory (each a Blob). */
  outputs?: Array<{ path?: string; text?: () => Promise<string>; type?: string }>;
  metafile?: { outputs: Record<string, unknown> };
  outputFiles?: EsbuildOutputFile[];
}

export interface EsbuildProbePlugin {
  name: string;
  /** esbuild's build, or Bun's: not typed here, so it fits either's own types. */
  setup(build: unknown): void;
}

export interface EsbuildProbeOptions extends ProbeBuildOptions {
  /** Also instrument browser builds. Off by default. */
  client?: boolean;
  /**
   * Where the output runs. Default: from `platform` and `conditions` (`workerd`, `worker`, `edge-light` or
   * the `neutral` platform mean edge). `neutral` and a bare `worker` are also how isomorphic and browser
   * worker builds are made, so unless this is `'edge'` or the build resolves `workerd` or `edge-light`,
   * `edgeAllDependencies` defaults to false.
   */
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
    setup(given) {
      const build = given as EsbuildBuild;
      const initial = build.initialOptions;
      // Bun.build takes esbuild plugins, with its own options: `target` instead of `platform`, and one
      // string for `banner`. Its `target` defaults to `browser`, as esbuild's `platform` does.
      const bun = initial.entrypoints !== undefined;
      const conditions = initial.conditions ?? [];
      const target: ProbeTarget = options.target
        ?? (bun
          ? initial.target === 'node' || initial.target === 'bun' ? 'node' : 'browser'
          : conditions.some((c) => ['workerd', 'worker', 'edge-light'].includes(c)) || initial.platform === 'neutral'
            ? 'edge'
            : initial.platform === 'node'
              ? 'node'
              : 'browser');
      // With probes off a browser build still takes the originals: files an earlier `probes instrument`
      // changed stay on disk until it runs again.
      const off = probesDisabled();
      if (off && target !== 'browser') return;
      if (target === 'browser' && (options.client !== true || off)) {
        // A dependency `probes instrument` changed on disk goes into a browser bundle as it was.
        build.onLoad({ filter: /[\\/]node_modules[\\/].*\.(?:c|m)?js$/, namespace: 'file' }, async (args) => {
          const source = await readFile(args.path, 'utf8');
          if (!source.includes('__patchstack_probes')) return undefined;
          const original = browserOriginal(args.path, source);
          return original === null ? undefined : { contents: original, loader: 'js' };
        });
        return;
      }
      const format = initial.format === 'esm' || (bun && initial.format === undefined)
        ? 'esm'
        : initial.format === 'cjs' || (initial.format === undefined && initial.platform === 'node') ? 'cjs' : null;
      const clearEdge = options.target === 'edge' || (!bun && conditions.some((c) => EDGE_RUNTIME_CONDITIONS.includes(c)));
      const edgeOptions: ProbeBuildOptions = target === 'edge' && !clearEdge ? { ...options, edgeAllDependencies: edgeAllDependencies(options, false) } : options;
      // A build that keeps its output in memory (esbuild `write: false`, Bun.build without `outdir`) leaves
      // no folder to put the probe map in, and whoever writes the output may not carry one along: the
      // names go into the bundle unless the options say otherwise.
      const inMemory = bun ? !(build.config?.outdir ?? initial.outdir) : initial.write === false;
      const sessionOptions: ProbeBuildOptions = inMemory && options.names === undefined ? { ...edgeOptions, names: 'inline' } : edgeOptions;
      let session = new ProbeBuildSession(sessionOptions, target);
      // A map only where the build writes source maps: esbuild reads an input map only then, and making
      // one costs more than the transform.
      const buildMaps = (bun ? build.config?.sourcemap ?? initial.sourcemap : initial.sourcemap) ?? false;
      const sourceMaps = options.sourceMap ?? (buildMaps !== false && buildMaps !== 'none');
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

      // The advisory list is looked up once per process, before any file loads. A host that does not wait
      // for `onStart` (or never calls it) still gets one session per build: each load waits for the
      // lookup, and without one the bundled list stands.
      let starting: Promise<void> | null = null;
      build.onStart(() => {
        starting = advisoryListFor(sessionOptions, initial.absWorkingDir ?? process.cwd()).then((advisoryList) => {
          session = new ProbeBuildSession({ ...sessionOptions, advisoryList }, target);
        });
        return starting;
      });
      build.onLoad({ filter: /[\\/](?:node_modules|npm)[\\/].*\.(?:(?:c|m)?js|jsx|tsx|(?:c|m)?ts)$/, namespace: 'file' }, async (args) => {
        if (starting !== null) await starting;
        const file = session.wants(args.path);
        if (!file) {
          // Another build's output carries its own probes; its probe map is carried into this one.
          if (/[\\/]node_modules[\\/]\./.test(args.path)) session.adopt(args.path, await readFile(args.path, 'utf8'));
          return undefined;
        }
        const source = await readFile(file, 'utf8');
        const out = session.transform(source, file, 'register', sourceMaps);
        if (!out) return undefined;
        const map = out.map ? `\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(out.map)).toString('base64')}` : '';
        return { contents: out.code + map, loader: loaderFor(file) };
      });
      build.onEnd(async (result) => {
        if (starting !== null) await starting;
        if ((result.errors?.length ?? 0) > 0 || result.success === false) return;
        const root = initial.absWorkingDir ?? process.cwd();
        const outdir = (bun ? build.config?.outdir ?? initial.outdir : initial.outdir) ?? (initial.outfile ? dirname(initial.outfile) : '.');
        const out = isAbsolute(outdir) ? outdir : join(root, outdir);
        // Only where Node runs the output: the starter goes beside the probe map.
        const starts = !bun || initial.target === 'node';
        const bannerFor = (path: string) => session.banner(format, starts && path !== '<stdout>' ? path : undefined, out);
        if (bun && inMemory) {
          // Each output is a Blob the caller reads: put a new one in its place, with the same fields.
          const outputs = result.outputs ?? [];
          for (let i = 0; i < outputs.length; i++) {
            const output = outputs[i]!;
            if (typeof output.path !== 'string' || !/\.(c|m)?js$/.test(output.path) || typeof output.text !== 'function') continue;
            const text = await output.text();
            if (!text.includes(PLACEHOLDER)) continue;
            const fields = Object.fromEntries(['path', 'kind', 'hash', 'loader', 'sourcemap'].map((key) => [key, (output as Record<string, unknown>)[key]]));
            outputs[i] = Object.assign(new Blob([placeBanner(text, bannerFor(output.path))], { type: output.type }), fields);
          }
        } else if (bun) {
          for (const output of result.outputs ?? []) {
            const path = output?.path;
            if (typeof path !== 'string' || !/\.(c|m)?js$/.test(path) || !isAbsolute(path)) continue;
            let text: string;
            try {
              text = await readFile(path, 'utf8');
            } catch {
              continue;
            }
            if (text.includes(PLACEHOLDER)) await writeFile(path, placeBanner(text, bannerFor(path)));
          }
        } else if (result.outputFiles) {
          for (const output of result.outputFiles) {
            // `<stdout>`: one entry point with neither `outfile` nor `outdir`.
            if (!/\.(c|m)?js$/.test(output.path) && output.path !== '<stdout>') continue;
            const text = new TextDecoder().decode(output.contents);
            if (!text.includes(PLACEHOLDER)) continue;
            const contents = new TextEncoder().encode(placeBanner(text, bannerFor(output.path)));
            Object.defineProperty(output, 'contents', { value: contents, configurable: true });
            Object.defineProperty(output, 'text', { value: new TextDecoder().decode(contents), configurable: true });
          }
        } else {
          for (const output of Object.keys(result.metafile?.outputs ?? {})) {
            if (!/\.(c|m)?js$/.test(output)) continue;
            const path = isAbsolute(output) ? output : join(initial.absWorkingDir ?? process.cwd(), output);
            const text = await readFile(path, 'utf8');
            if (text.includes(PLACEHOLDER)) await writeFile(path, placeBanner(text, bannerFor(path)));
          }
        }
        // tsup takes its output in memory and writes it to the output folder itself.
        if (inMemory && !bun && initial.define?.TSUP_FORMAT !== undefined && initial.platform === 'node' && session.banner(format) !== '') {
          const starter = session.starter(root, out);
          if (starter !== null) {
            await mkdir(out, { recursive: true });
            await writeFile(join(out, STARTER_FILE), starter);
          }
        }
        const starterName = starts && !inMemory ? session.starterName() : null;
        const starter = starterName === null ? null : session.starter(root, out);
        if (starterName !== null && starter !== null) await writeFile(join(out, starterName), starter);
        const manifest = session.manifestName();
        if (!manifest || (bun && inMemory)) return;
        const path = join(out, manifest);
        if (!inMemory) {
          await writeFile(path, JSON.stringify(session.manifest()));
        } else if (result.outputFiles && (initial.outdir || initial.outfile)) {
          // Names asked for in the probe map of an in-memory build: it goes with the other output files.
          const text = JSON.stringify(session.manifest());
          result.outputFiles.push({ path, contents: new TextEncoder().encode(text), text });
        }
      });
    },
  };
}
