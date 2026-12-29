// The site's merged hostnames and values (see site.js): the platform's, the local configuration's and the
// bundle's. Loaded only with probe rules, so a guard that runs none carries none of it at startup.
import { hostList, MAX_SITE_HOSTS, siteValues } from './site.js';

const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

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
