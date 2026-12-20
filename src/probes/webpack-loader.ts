// The webpack loader the probes plugin installs. Built as CommonJS, which every webpack version loads.
//
// A module's output depends only on its source and the loader options, so webpack may cache it. What the
// probe map needs is left in the module's build info, which webpack caches with the module. Used without
// the plugin, the loader inlines the registry stub and the probe names in each module.
import { ProbeBuildSession, probesDisabled } from './build.js';
import { onDiskOriginal } from './disk.js';
import type { ProbeLoaderOptions } from './webpack.js';

const BUILD_INFO_KEY = 'patchstackProbes';
const ADOPTED_KEY = 'patchstackProbesAdopted';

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

export default function patchstackProbesLoader(this: LoaderContext, source: string, map?: unknown): void {
  if (probesDisabled()) return this.callback(null, source, map);
  const options: Partial<ProbeLoaderOptions> =
    this.getOptions?.() ?? (this.query !== null && typeof this.query === 'object' ? (this.query as Partial<ProbeLoaderOptions>) : {});
  if (options.originals === true) {
    const original = source.includes('__patchstack_probes') ? onDiskOriginal(this.resourcePath) : null;
    return original === null ? this.callback(null, source, map) : this.callback(null, original);
  }
  // Without the plugin (no options), and where no plugin adds a banner (Turbopack, webpack 4), each module
  // carries the registry stub and its probe names itself.
  const standalone = options.standalone === true || options.target === undefined;
  const target = options.target ?? 'node';
  const { standalone: _standalone, ...rest } = options;
  const settings = { ...rest, ...(standalone ? { names: 'inline' as const } : {}) };
  const id = JSON.stringify(settings);
  let session = sessions.get(id);
  if (!session) {
    session = new ProbeBuildSession(settings, target);
    sessions.set(id, session);
  }
  const file = session.wants(this.resourcePath);
  if (!file) {
    // Another build's output carries its own probes; its probe map travels with this module.
    const carried = new ProbeBuildSession(settings, target);
    carried.adopt(this.resourcePath, source);
    const adopted = carried.manifest().modules;
    if (this._module?.buildInfo && Object.keys(adopted).length > 0) this._module.buildInfo[ADOPTED_KEY] = adopted;
    return this.callback(null, source, map);
  }
  // A map only where webpack asks for one: building it costs more than the transform on long lines.
  const out = session.transform(source, file, standalone ? 'inline' : 'register', this.sourceMap === true && settings.sourceMap !== false);
  if (!out) return this.callback(null, source, map);
  if (this._module?.buildInfo) this._module.buildInfo[BUILD_INFO_KEY] = out.record;
  this.callback(null, out.code, this.sourceMap ? out.map : undefined);
}
