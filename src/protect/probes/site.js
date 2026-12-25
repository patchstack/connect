// The site's own hostnames and values, for probe rules that compare with them (`$site.hosts`,
// `$site.<name>`).
//
// The site's own host never comes from the request being checked: in a host-header advisory that header is
// the very input under check. It comes from a merged set, each source reported by name:
//   - `bundle`: hostnames delivered with the rules for this site (`site.hosts`);
//   - the platform's environment, read when the guard starts: Vercel, Netlify, Render, Railway, Fly,
//     Cloudflare Pages, and the Next.js Server Action allowed origins the build wrapper records;
//   - `local`: `PATCHSTACK_SITE_HOSTS`, `site.hosts` in `.patchstackrc.json`, or the guard's `siteHosts`.
// An empty set is unresolved (a sandbox, a preview, a test run): a check that needs it is inconclusive, so it
// reports and never blocks or changes a call.

/** Most hostnames (or `*.` patterns) one set holds. */
export const MAX_SITE_HOSTS = 64;
/** Most named values a site carries, and the longest list one may be. */
export const MAX_SITE_VALUES = 32;
const MAX_LIST = 64;
const MAX_TEXT = 1024;

const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
const NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/**
 * A hostname, or a `*.` pattern, from a host (`example.com:3000`), an origin or a URL; lowercased, without
 * port or trailing dot. Null when it is not one.
 */
export function normalizeHost(text) {
  if (typeof text !== 'string') return null;
  let host = text.trim().toLowerCase();
  if (host === '' || host.length > 2048) return null;
  if (host.includes('://')) {
    // A URL or an origin: its host as URL parsing reads it, so `\`, userinfo and the like mean what they
    // mean to the code that uses the URL.
    try {
      host = new URL(host).host;
    } catch {
      return null;
    }
  } else if (/[/\\?#@\s]/.test(host)) {
    // A Host value has none of these.
    return null;
  }
  if (host.startsWith('[')) {
    const m = /^(\[[0-9a-f:.]+\])(?::\d*)?$/.exec(host);
    return m ? m[1] : null;
  }
  host = host.replace(/:\d*$/, '').replace(/\.$/, '');
  if (host.length === 0 || host.length > 253) return null;
  const wildcard = host.startsWith('*.');
  const labels = (wildcard ? host.slice(2) : host).split('.');
  if (!labels.every((label) => LABEL.test(label))) return null;
  // A pattern names at least a registrable-looking domain: `*.com` would match every site.
  if (wildcard && labels.length < 2) return null;
  return host;
}

/** Hostnames from a list or a comma-separated string, normalised, bounded, without repeats. */
export function hostList(value) {
  // Configuration only (options, environment, the rules bundle): never a value from application code.
  const items = typeof value === 'string' ? value.split(',', MAX_SITE_HOSTS * 4) : Array.isArray(value) ? value : [];
  const out = [];
  for (let i = 0; i < items.length && i < MAX_SITE_HOSTS * 4 && out.length < MAX_SITE_HOSTS; i++) {
    const host = normalizeHost(items[i]);
    if (host !== null && !out.includes(host)) out.push(host);
  }
  return out;
}

/** A site's named values (`$site.<name>`): scalars or short lists of scalars; anything else is left out. */
export function siteValues(value) {
  const out = Object.create(null);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  let count = 0;
  for (const name of Object.keys(value)) {
    if (count >= MAX_SITE_VALUES) break;
    if (!NAME.test(name) || name === 'hosts') continue;
    const v = value[name];
    const scalar = (x) => (typeof x === 'string' ? x.length <= MAX_TEXT : typeof x === 'number' ? Number.isFinite(x) : typeof x === 'boolean');
    if (scalar(v) || (Array.isArray(v) && v.length <= MAX_LIST && v.every(scalar))) {
      out[name] = Array.isArray(v) ? Object.freeze([...v]) : v;
      count++;
    }
  }
  return out;
}

/** Why a bundle's site field cannot be used, or null. */
export function siteFieldProblem(site) {
  if (!site || typeof site !== 'object' || Array.isArray(site)) return 'the site field must be an object';
  for (const key of Object.keys(site)) if (key !== 'hosts' && key !== 'values') return `unknown site field "${key.slice(0, 32)}"`;
  if (site.hosts !== undefined) {
    if (!Array.isArray(site.hosts) || site.hosts.length > MAX_SITE_HOSTS) return `site hosts must be a list of at most ${MAX_SITE_HOSTS}`;
    for (const host of site.hosts) if (normalizeHost(host) === null) return `site host "${String(host).slice(0, 64)}" is not a hostname`;
  }
  if (site.values !== undefined && (!site.values || typeof site.values !== 'object' || Array.isArray(site.values))) return 'site values must be an object';
  return null;
}

// Platform variables that hold this deployment's own hostname, by the source they are reported as.
const PLATFORM = [
  ['vercel', ['VERCEL_URL', 'VERCEL_BRANCH_URL', 'VERCEL_PROJECT_PRODUCTION_URL']],
  // `URL` means Netlify's site address only on Netlify.
  ['netlify', ['URL', 'DEPLOY_PRIME_URL', 'DEPLOY_URL'], (env) => env.NETLIFY === 'true'],
  ['render', ['RENDER_EXTERNAL_HOSTNAME', 'RENDER_EXTERNAL_URL']],
  ['railway', ['RAILWAY_PUBLIC_DOMAIN']],
  ['cloudflare', ['CF_PAGES_URL']],
  ['nextjs', ['PATCHSTACK_NEXT_ALLOWED_ORIGINS']],
];

/** The hostnames the platform's environment gives, by source: `[[source, hosts]]`, sources that gave none left out. */
export function platformHosts(env) {
  const entries = [];
  if (!env || typeof env !== 'object') return entries;
  const read = (name) => {
    try {
      const v = env[name];
      return typeof v === 'string' ? v : undefined;
    } catch {
      return undefined;
    }
  };
  const add = (source, list) => {
    if (list.length === 0) return;
    const known = entries.find(([name]) => name === source);
    if (known) known[1].push(...list.filter((host) => !known[1].includes(host)));
    else entries.push([source, [...list]]);
  };
  for (const [source, names, when] of PLATFORM) {
    if (when && !when({ NETLIFY: read('NETLIFY') })) continue;
    for (const name of names) {
      const value = read(name);
      if (value !== undefined) add(source, hostList(value));
    }
  }
  const fly = read('FLY_APP_NAME');
  if (fly !== undefined && LABEL.test(fly.toLowerCase())) add('fly', [`${fly.toLowerCase()}.fly.dev`]);
  return entries;
}

/**
 * The merged site: `{ hosts, values, sources }`, from what the rules bundle sent (`{ hosts, values }`), the
 * platform (`platformHosts`) and the local configuration (`{ hosts, values }`). `sources` names each one that gave a hostname, or a value for
 * `values` (`values:bundle`, `values:local`).
 */
export function mergeSite({ bundle = null, platform = [], local = null } = {}) {
  const hosts = [];
  const sources = [];
  const values = Object.create(null);
  const addHosts = (list, source) => {
    let added = false;
    for (const host of hostList(list)) {
      if (hosts.length >= MAX_SITE_HOSTS) break;
      if (hosts.includes(host)) continue;
      hosts.push(host);
      added = true;
    }
    if (added && !sources.includes(source)) sources.push(source);
  };
  if (bundle) addHosts(bundle.hosts, 'bundle');
  for (const [source, list] of platform ?? []) addHosts(list, source);
  if (local) addHosts(local.hosts, 'local');
  // Local values win over the bundle's: the operator's own configuration is the more specific.
  for (const [source, from] of [['bundle', bundle], ['local', local]]) {
    const v = siteValues(from?.values);
    if (Object.keys(v).length > 0) sources.push(`values:${source}`);
    Object.assign(values, v);
  }
  return { hosts: Object.freeze(hosts), values: Object.freeze(values), sources: Object.freeze(sources) };
}

/**
 * The site's hostnames and values from the guard's own configuration: its `siteHosts` and `siteValues`
 * options, `PATCHSTACK_SITE_HOSTS` in `env`, and `site` from `.patchstackrc.json` (`file`, see
 * `siteConfigIn`), as `{ hosts, values }` for `mergeSite`'s `local`.
 */
export function localSite(options, file, env) {
  const hosts = [
    ...hostList(options.siteHosts),
    ...hostList(typeof env?.PATCHSTACK_SITE_HOSTS === 'string' ? env.PATCHSTACK_SITE_HOSTS : undefined),
    ...hostList(file?.hosts),
  ];
  const values = { ...(file?.values && typeof file.values === 'object' ? file.values : {}), ...(options.siteValues && typeof options.siteValues === 'object' ? options.siteValues : {}) };
  return { hosts, values };
}

/** The `site` object of `.patchstackrc.json` in `cwd`, read with the given `fs` and `path`; undefined where there is none. */
export function siteConfigIn(fs, path, cwd) {
  if (!cwd || !fs || !path) return undefined;
  try {
    const site = JSON.parse(fs.readFileSync(path.join(cwd, '.patchstackrc.json'), 'utf8'))?.site;
    return site && typeof site === 'object' && !Array.isArray(site) ? site : undefined;
  } catch {
    return undefined;
  }
}
