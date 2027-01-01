// The webpack loader the probes plugin installs. Built as CommonJS, which every webpack version loads.
//
// A module's output depends only on its source and the loader options, so webpack may cache it. What the
// probe map needs is left in the module's build info, which webpack caches with the module. Used without
// the plugin, the loader inlines the registry stub and the probe names in each module.
import { join } from 'node:path';
import { advisoryListFor, carriedProbeMap, ProbeBuildSession, probesDisabled } from './build.js';
import { isInstrumented } from './transform.js';
import { startSource, STUB_SOURCE } from '../protect/probes/stub.js';
import { browserOriginal } from './disk.js';
import { advisoryListDigest } from './advisory-list.js';
import { writeWhole } from './write-whole.js';
import type { ProbeLoaderOptions } from './webpack.js';

const BUILD_INFO_KEY = 'patchstackProbes';
const ADOPTED_KEY = 'patchstackProbesAdopted';
/** Build info of a module whose registry stub the loader left to the chunk banner. */
const STUB_KEY = 'patchstackProbesStub';

/** The start snippet of a file `probes instrument` wrote (`startSource`), whatever its path. */
export const ON_DISK_START = new RegExp(startSource(null, '').slice(0, -'}));'.length).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?:return [^;]*?start\\.cjs")?\\}\\)\\);');

interface LoaderContext {
  resourcePath: string;
  rootContext?: string;
  sourceMap?: boolean;
  _module?: { buildInfo?: Record<string, unknown> };
  getOptions?(): Partial<ProbeLoaderOptions> | undefined;
  /** webpack 4: the options object, where `getOptions` does not exist. */
  query?: unknown;
  callback(error: Error | null, content?: string, map?: unknown): void;
  /** webpack, and Turbopack where it offers it: a file whose change rebuilds this module. */
  addDependency?(file: string): void;
  /** Present in every webpack version and in Turbopack: the loader answers later through what it returns. */
  async?(): (error: Error | null, content?: string, map?: unknown) => void;
}

const sessions = new Map<string, ProbeBuildSession>();

/**
 * An instrumented file without its copy of the registry stub, where the plugin puts the stub at the top of
 * every chunk (`banner`) and no source map has to follow the text: the module's build info says so, and the
 * plugin then adds the banner even where no module of this build was instrumented by it.
 */
function withoutStub(context: LoaderContext, source: string, map: unknown, banner: boolean): string {
  if (!banner || map != null || !context._module?.buildInfo) return source;
  // The way to the starter goes too: it was from the file's own folder, and the banner has the chunk's.
  const out = source.replace(`;${STUB_SOURCE}`, '').replace(ON_DISK_START, '');
  if (out !== source) context._module.buildInfo[STUB_KEY] = true;
  return out;
}

export default function patchstackProbesLoader(this: LoaderContext, source: string, map?: unknown): void {
  const options: Partial<ProbeLoaderOptions> =
    this.getOptions?.() ?? (this.query !== null && typeof this.query === 'object' ? (this.query as Partial<ProbeLoaderOptions>) : {});
  // The originals, for a browser build, whether or not probes are on.
  if (options.originals === true) {
    let original: string | null;
    try {
      original = source.includes('__patchstack_probes') ? browserOriginal(this.resourcePath, source) : null;
    } catch (error) {
      // Probes whose original cannot be had (see `browserOriginal`): the module fails, and the build with it.
      return this.callback(error as Error);
    }
    return original === null ? this.callback(null, source, map) : this.callback(null, original);
  }
  if (probesDisabled()) return this.callback(null, source, map);
  // The advisory list, where no plugin hook gave it: looked up once per build before the first module.
  if (options.advisoryRoot !== undefined && options.advisoryList === undefined && typeof this.async === 'function') {
    const done = this.async();
    const root = options.advisoryRoot;
    void advisoryListFor(options, root).then((advisoryList) => instrument(this, done, source, map, { ...options, advisoryList }));
    return;
  }
  instrument(this, this.callback, source, map, options);
}

type Reply = (error: Error | null, content?: string, map?: unknown) => void;

function instrument(context: LoaderContext, reply: Reply, source: string, map: unknown, options: Partial<ProbeLoaderOptions>): void {
  // A throw here, after an asynchronous lookup, would reach no one: it fails the module instead.
  try {
    instrumentModule(context, reply, source, map, options);
  } catch (error) {
    reply(error instanceof Error ? error : new Error(String(error)));
  }
}

function instrumentModule(context: LoaderContext, reply: Reply, source: string, map: unknown, options: Partial<ProbeLoaderOptions>): void {
  // Without the plugin (no options), and where no plugin adds a banner (Turbopack, webpack 4), each module
  // carries the registry stub and its probe names itself. With `shared` (Turbopack production builds on
  // Node), each module imports one shared stub instead, and its probe names go to a record the build
  // gathers into the probe map.
  const shared = options.shared;
  const standalone = !shared && (options.standalone === true || options.target === undefined);
  const target = options.target ?? 'node';
  const { standalone: _standalone, shared: _shared, advisoryRoot: _root, advisoryStamp, ...rest } = options;
  // A changed advisory list rebuilds the module in a bundler's cache.
  if (advisoryStamp !== undefined && typeof context.addDependency === 'function') context.addDependency(advisoryStamp);
  const settings = { ...rest, ...(standalone ? { names: 'inline' as const } : shared ? { names: 'manifest' as const } : {}) };
  const id = sessionKey(settings);
  let session = sessions.get(id);
  if (!session) {
    session = new ProbeBuildSession(settings, target);
    sessions.set(id, session);
  }
  const file = session.wants(context.resourcePath);
  if (!file) {
    // Another build's output carries its own probes; its probe map travels with this module. Most files
    // this build leaves alone carry none, and cost one string search.
    if (!isInstrumented(source)) return reply(null, source, map);
    const adopted = Object.fromEntries(carriedProbeMap(context.resourcePath, source));
    if (context._module?.buildInfo && Object.keys(adopted).length > 0) context._module.buildInfo[ADOPTED_KEY] = adopted;
    return reply(null, withoutStub(context, source, map, !standalone && !shared), map);
  }
  // A map only where webpack asks for one: building it costs more than the transform on long lines.
  const prelude = shared ? 'shared' : standalone ? 'inline' : 'register';
  const out = session.transform(source, file, prelude, context.sourceMap === true && settings.sourceMap !== false, shared?.module);
  if (!out) return reply(null, isInstrumented(source) ? withoutStub(context, source, map, !standalone && !shared) : source, map);
  if (out.record && context._module?.buildInfo) context._module.buildInfo[BUILD_INFO_KEY] = out.record;
  if (out.record && shared) writeRecord(shared.records, out.record);
  reply(null, out.code, context.sourceMap ? out.map : undefined);
}

/**
 * The key of a build's session: its settings, with the advisory list (thousands of names) as its hash,
 * which is worked out once per list rather than per module.
 */
function sessionKey(settings: Partial<ProbeLoaderOptions>): string {
  const { advisoryList, ...small } = settings;
  return `${JSON.stringify(small)}\n${advisoryList ? advisoryListDigest(advisoryList) : ''}`;
}

/**
 * One module's probe map entry, under its key, for the build to gather. Loaders run in several processes
 * at once, so each record is written whole (`writeWhole`). A key names a file's content and the options,
 * so a record already there is the same. A record that cannot be written costs that module its names,
 * which the build reports; it never fails the module.
 */
function writeRecord(dir: string, [key, entry]: [string, unknown]): void {
  try {
    writeWhole(join(dir, `${key}.json`), JSON.stringify(entry));
  } catch {
    // Reported when the build gathers the probe map.
  }
}
