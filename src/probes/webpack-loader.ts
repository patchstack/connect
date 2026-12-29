// The webpack loader the probes plugin installs. Built as CommonJS, which every webpack version loads.
//
// A module's output depends only on its source and the loader options, so webpack may cache it. What the
// probe map needs is left in the module's build info, which webpack caches with the module. Used without
// the plugin, the loader inlines the registry stub and the probe names in each module.
import { join } from 'node:path';
import { carriedProbeMap, ProbeBuildSession, probesDisabled } from './build.js';
import { isInstrumented } from './transform.js';
import { STUB_SOURCE } from '../protect/probes/stub.js';
import { browserOriginal } from './disk.js';
import { writeWhole } from './write-whole.js';
import type { ProbeLoaderOptions } from './webpack.js';

const BUILD_INFO_KEY = 'patchstackProbes';
const ADOPTED_KEY = 'patchstackProbesAdopted';
/** Build info of a module whose registry stub the loader left to the chunk banner. */
const STUB_KEY = 'patchstackProbesStub';

interface LoaderContext {
  resourcePath: string;
  rootContext?: string;
  sourceMap?: boolean;
  _module?: { buildInfo?: Record<string, unknown> };
  getOptions?(): Partial<ProbeLoaderOptions> | undefined;
  /** webpack 4: the options object, where `getOptions` does not exist. */
  query?: unknown;
  callback(error: Error | null, content?: string, map?: unknown): void;
}

const sessions = new Map<string, ProbeBuildSession>();

/**
 * An instrumented file without its copy of the registry stub, where the plugin puts the stub at the top of
 * every chunk (`banner`) and no source map has to follow the text: the module's build info says so, and the
 * plugin then adds the banner even where no module of this build was instrumented by it.
 */
function withoutStub(context: LoaderContext, source: string, map: unknown, banner: boolean): string {
  if (!banner || map != null || !context._module?.buildInfo) return source;
  const out = source.replace(`;${STUB_SOURCE}`, '');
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
  // Without the plugin (no options), and where no plugin adds a banner (Turbopack, webpack 4), each module
  // carries the registry stub and its probe names itself. With `shared` (Turbopack production builds on
  // Node), each module imports one shared stub instead, and its probe names go to a record the build
  // gathers into the probe map.
  const shared = options.shared;
  const standalone = !shared && (options.standalone === true || options.target === undefined);
  const target = options.target ?? 'node';
  const { standalone: _standalone, shared: _shared, ...rest } = options;
  const settings = { ...rest, ...(standalone ? { names: 'inline' as const } : shared ? { names: 'manifest' as const } : {}) };
  const id = JSON.stringify(settings);
  let session = sessions.get(id);
  if (!session) {
    session = new ProbeBuildSession(settings, target);
    sessions.set(id, session);
  }
  const file = session.wants(this.resourcePath);
  if (!file) {
    // Another build's output carries its own probes; its probe map travels with this module. Most files
    // this build leaves alone carry none, and cost one string search.
    if (!isInstrumented(source)) return this.callback(null, source, map);
    const adopted = Object.fromEntries(carriedProbeMap(this.resourcePath, source));
    if (this._module?.buildInfo && Object.keys(adopted).length > 0) this._module.buildInfo[ADOPTED_KEY] = adopted;
    return this.callback(null, withoutStub(this, source, map, !standalone && !shared), map);
  }
  // A map only where webpack asks for one: building it costs more than the transform on long lines.
  const prelude = shared ? 'shared' : standalone ? 'inline' : 'register';
  const out = session.transform(source, file, prelude, this.sourceMap === true && settings.sourceMap !== false, shared?.module);
  if (!out) return this.callback(null, isInstrumented(source) ? withoutStub(this, source, map, !standalone && !shared) : source, map);
  if (out.record && this._module?.buildInfo) this._module.buildInfo[BUILD_INFO_KEY] = out.record;
  if (out.record && shared) writeRecord(shared.records, out.record);
  this.callback(null, out.code, this.sourceMap ? out.map : undefined);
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
