// `go-live`: how to deploy, for the host this project uses, and which environment variables to set there:
// the project's API key, and PATCHSTACK_ENVIRONMENT where the host does not say which build is production.
//
// The key is optional everywhere. A published app carries a read-only credential in its guard's rules file,
// which is enough to fetch protection rules. A hosted builder publishes without the key, so its steps never
// mention one: the person there has never been shown a key and has nothing to paste.
//
// The key is never printed. Every command reads it from the git-ignored credential file at the moment it
// runs, and a host that is set up in its dashboard is told where the value is, so the key does not pass
// through the terminal, a log or an assistant's reply.

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { painter, type Paint } from './art.js';
import { detectHostedBuilder, inferEnvironment } from './environment.js';
import { detectHostingPlatform } from './hosting.js';
import type { EnvLike } from './stack.js';

export type Host =
  | 'vercel'
  | 'netlify'
  | 'cloudflare-pages'
  | 'cloudflare-workers'
  | 'render'
  | 'railway'
  | 'fly'
  | 'heroku'
  | 'amplify'
  | 'replit'
  | 'bolt'
  | 'lovable';

export const HOST_NAMES: Record<Host, string> = {
  vercel: 'Vercel',
  netlify: 'Netlify',
  'cloudflare-pages': 'Cloudflare Pages',
  'cloudflare-workers': 'Cloudflare Workers',
  render: 'Render',
  railway: 'Railway',
  fly: 'Fly.io',
  heroku: 'Heroku',
  amplify: 'AWS Amplify',
  replit: 'Replit',
  bolt: 'Bolt',
  lovable: 'Lovable',
};

/** The words `--host` accepts for each host, so a person can type the name they know it by. */
const HOST_ALIASES: Record<string, Host> = {
  vercel: 'vercel',
  netlify: 'netlify',
  cloudflare: 'cloudflare-pages',
  'cloudflare-pages': 'cloudflare-pages',
  'cloudflare pages': 'cloudflare-pages',
  pages: 'cloudflare-pages',
  'cloudflare-workers': 'cloudflare-workers',
  'cloudflare workers': 'cloudflare-workers',
  workers: 'cloudflare-workers',
  render: 'render',
  railway: 'railway',
  fly: 'fly',
  'fly.io': 'fly',
  heroku: 'heroku',
  amplify: 'amplify',
  aws: 'amplify',
  'aws amplify': 'amplify',
  replit: 'replit',
  bolt: 'bolt',
  'bolt.new': 'bolt',
  lovable: 'lovable',
};

export function parseHost(name: string): Host | null {
  return HOST_ALIASES[name.trim().toLowerCase()] ?? null;
}

/** The value a command substitutes for the key: read from the credential file as the command runs. */
const KEY_FROM_FILE = `"$(node -p "require('./.patchstackrc.local.json').apiKey")"`;
const KEY_PIPE = `node -p "require('./.patchstackrc.local.json').apiKey" |`;

/**
 * The host this project deploys to, from the files a host's own tooling writes into a project, then the
 * hosted builder that generated it, then the environment of a build already running on a host. Null when
 * nothing says.
 */
export function detectHost(cwd: string, env: EnvLike = process.env): Host | null {
  const has = (file: string): boolean => existsSync(path.join(cwd, file));

  if (has('vercel.json') || has('.vercel')) return 'vercel';
  if (has('netlify.toml') || has('.netlify')) return 'netlify';
  for (const file of ['wrangler.toml', 'wrangler.json', 'wrangler.jsonc']) {
    if (has(file)) {
      // Pages projects name their build output in the wrangler file; a Worker does not.
      const text = readFileSync(path.join(cwd, file), 'utf8');
      return text.includes('pages_build_output_dir') ? 'cloudflare-pages' : 'cloudflare-workers';
    }
  }
  if (has('fly.toml')) return 'fly';
  if (has('render.yaml')) return 'render';
  if (has('railway.json') || has('railway.toml')) return 'railway';
  if (has('amplify.yml')) return 'amplify';
  if (has('Procfile')) return 'heroku';
  if (has('.replit')) return 'replit';
  if (has('.bolt')) return 'bolt';

  const builder = detectHostedBuilder(cwd);
  if (builder === 'lovable') return 'lovable';
  if (builder === 'replit') return 'replit';

  const running = detectHostingPlatform(env).platform;
  switch (running) {
    case 'vercel':
    case 'netlify':
    case 'render':
    case 'railway':
    case 'fly':
    case 'heroku':
    case 'replit':
      return running;
    case 'cloudflare':
      return 'cloudflare-pages';
    case 'aws':
      return 'amplify';
    default:
      return null;
  }
}

interface HostGuide {
  /** One command that adds the key, or dashboard steps when the host has no command for it. */
  addKey: { command: string } | { steps: string };
  /**
   * How to label the production build, on a host whose build environment names neither a tier nor a branch
   * (see `environment.ts`). Unlabelled, its builds report `local` and the live app never reads as deployed.
   */
  markProduction?: [when: string, setting: string];
  /** The host names the branch it builds and no tier, so an unusual production branch needs the label. */
  labelledByBranch?: true;
  deploy: string;
}

const BRANCH_NOTE =
  'Is your live branch called something other than main, master, production, prod, release or live? Set PATCHSTACK_ENVIRONMENT=production for its builds too.';

const DASHBOARD_VALUE = 'Use the apiKey value from .patchstackrc.local.json.';

/**
 * Hosted builders, which publish the app themselves and without the project's key. Each has the one
 * button its owner presses.
 */
const BUILDER_PUBLISH: Record<'lovable' | 'replit' | 'bolt', string> = {
  lovable: 'Click Publish in Lovable',
  replit: 'Click Deploy (or Redeploy) in Replit',
  bolt: 'Click Publish in Bolt',
};

/**
 * Whether this host's steps read the key from the credential file. Only then does the file have to exist:
 * a builder's workspace may not keep it, and its steps never use it.
 */
export function stepsReadKeyFile(host: Host | null): boolean {
  return host !== null && !(host in BUILDER_PUBLISH);
}

/**
 * Whether this copy of the project is inside a hosted builder: its workspace, or its publish.
 *
 * There the person has never been shown the project's key, so no message may send them to a secrets form for
 * it. A deploy platform that names itself is outside the builder, even for a project the builder made.
 * Replit's own variables and the browser runtime Bolt uses also count as a platform naming itself, and
 * those two are the builder.
 */
export function inHostedBuilder(
  cwd: string,
  env: EnvLike = process.env,
  versions: Readonly<Record<string, string | undefined>> = process.versions,
): boolean {
  if ((env.REPL_ID ?? '') !== '' || (env.REPLIT_DEPLOYMENT ?? '') !== '') return true;
  const inBrowser = (versions.webcontainer ?? '') !== '';
  if (!inBrowser && inferEnvironment(env, null, versions).source === 'platform') return false;
  if (detectHostedBuilder(cwd) !== null) return true;
  const host = detectHost(cwd, env);
  return host !== null && host in BUILDER_PUBLISH;
}

const GUIDES: Record<Exclude<Host, keyof typeof BUILDER_PUBLISH>, HostGuide> = {
  vercel: {
    addKey: { command: `${KEY_PIPE} npx vercel env add PATCHSTACK_API_KEY --environment production --sensitive` },
    deploy: 'Push to your production branch, or run: npx vercel --prod',
  },
  netlify: {
    addKey: { command: `npx netlify env:set PATCHSTACK_API_KEY ${KEY_FROM_FILE} --context production --secret` },
    deploy: 'Push to your production branch, or run: npx netlify deploy --prod',
  },
  'cloudflare-pages': {
    addKey: { command: `${KEY_PIPE} npx wrangler pages secret put PATCHSTACK_API_KEY` },
    labelledByBranch: true,
    deploy: 'Push to your production branch',
  },
  'cloudflare-workers': {
    addKey: { command: `${KEY_PIPE} npx wrangler secret put PATCHSTACK_API_KEY` },
    markProduction: [
      'Needed when you build on this computer. Put it in front of your build command, for example:',
      'PATCHSTACK_ENVIRONMENT=production npm run build',
    ],
    labelledByBranch: true,
    deploy: 'Run: npx wrangler deploy',
  },
  render: {
    addKey: { steps: 'In the Render dashboard, open your service → Environment, and add PATCHSTACK_API_KEY.' },
    deploy: 'Push to your production branch',
  },
  railway: {
    addKey: { steps: 'In Railway, open your service → Variables, and add PATCHSTACK_API_KEY.' },
    deploy: 'Push to your production branch',
  },
  fly: {
    addKey: { command: `fly secrets set PATCHSTACK_API_KEY=${KEY_FROM_FILE}` },
    markProduction: [
      'Fly.io does not say which build is production. In your Dockerfile, add this line before the build step:',
      'ARG PATCHSTACK_ENVIRONMENT',
    ],
    deploy: 'Run: fly deploy --build-arg PATCHSTACK_ENVIRONMENT=production',
  },
  heroku: {
    addKey: { command: `heroku config:set PATCHSTACK_API_KEY=${KEY_FROM_FILE}` },
    markProduction: [
      'Heroku does not say which build is production. An app on Cloud Native Buildpacks also needs the Build Time Config Vars feature turned on. Run:',
      'heroku config:set PATCHSTACK_ENVIRONMENT=production',
    ],
    deploy: 'Push to your Heroku remote: git push heroku main',
  },
  amplify: {
    addKey: { steps: 'In the Amplify console, open your app → Environment variables, and add PATCHSTACK_API_KEY.' },
    labelledByBranch: true,
    deploy: 'Push to your production branch',
  },
};

export interface GoLiveOptions {
  useColor: boolean;
  /**
   * What `go-live` found after making `.vercelignore` cover the credential file. Absent when the caller
   * did not write it (`next` only reads), and then the Vercel steps ask the person to add the line.
   */
  vercelIgnore?: { ignored: boolean; reason?: string };
  /**
   * Set when the project has the widget. The live build hides the widget's panel from visitors, so the
   * steps end with how the owner opens it. `url` is the live address when it is known.
   */
  widget?: { url: string | null };
  /** The app has no server, so no step may mention protection rules. */
  noServer?: boolean;
}

/** How the owner opens the widget on the live build, which hides it from visitors. */
export function liveWidgetLines(url: string | null): string[] {
  const address = url !== null ? `${url.replace(/\/+$/, '')}/#patchstack` : "your live site's address followed by #patchstack";
  return [`On your live site, open ${address} to see the Patchstack panel.`, "Visitors don't see it."];
}

const VERCEL_IGNORE_ENTRY = '.patchstackrc.local.json';

/** One `--host` command per host, padded to line up. Cloudflare Workers is reached as `--host workers`. */
function hostMenu(): Array<{ command: string; name: string }> {
  const entries = (Object.keys(HOST_NAMES) as Host[])
    .filter((host) => host !== 'cloudflare-workers')
    .map((host) => ({ flag: host === 'cloudflare-pages' ? 'cloudflare' : host, name: HOST_NAMES[host] }));
  const width = Math.max(...entries.map(({ flag }) => flag.length));
  return entries.map(({ flag, name }) => ({ command: `npx @patchstack/connect go-live --host ${flag.padEnd(width)}`, name }));
}

/** The steps for one host, or the list of hosts to choose from when none was found. */
export function renderGoLive(host: Host | null, options: GoLiveOptions): string[] {
  const paint = painter(options.useColor);

  if (host === null) {
    return [
      paint('bold', 'Where is your app hosted?'),
      '',
      ...hostMenu().map(({ command, name }) => `  ${paint('cyan', command)}  ${paint('dim', name)}`),
      '',
      paint('dim', 'Somewhere else? Deploy as you normally do. No key is needed.'),
      paint('dim', 'On a server you manage yourself, set PATCHSTACK_ENVIRONMENT=production where the live build runs, so Patchstack knows it is the live one.'),
      paint('dim', 'Adding PATCHSTACK_API_KEY there too is optional.'),
    ];
  }

  const name = HOST_NAMES[host];
  const lines: string[] = [paint('bold', `Go live on ${name}`), ''];

  if (host in BUILDER_PUBLISH) {
    lines.push(
      ` ${paint('cyan', '1.')} ${paint('bold', BUILDER_PUBLISH[host as keyof typeof BUILDER_PUBLISH])}`,
      `    ${paint('dim', `There is no key to add. ${name} publishes without one${options.noServer === true ? '.' : ', and your app already carries what it needs to get protection rules.'}`)}`,
      `    ${paint('dim', `Changed your packages since? Run npx @patchstack/connect scan in ${name} first.`)}`,
    );
    pushWidgetNote(lines, options, paint);
    return lines;
  }

  const guide = GUIDES[host as keyof typeof GUIDES];
  lines.push(` ${paint('cyan', '1.')} ${paint('bold', `Add your Patchstack key to ${name}`)}`);
  const why = options.noServer === true
    ? 'Optional. With the key, what your app reports is verified.'
    : 'Optional. Your live app gets protection rules without it; with the key, what it reports is verified.';
  lines.push(`    ${paint('dim', why)}`);
  if ('command' in guide.addKey) {
    lines.push(`    ${paint('cyan', guide.addKey.command)}`);
  } else {
    lines.push(`    ${guide.addKey.steps}`, `    ${paint('dim', DASHBOARD_VALUE)}`);
  }
  let step = 1;
  const pushStep = (title: string, ...body: string[]): void => {
    step += 1;
    lines.push('', ` ${paint('cyan', `${step}.`)} ${paint('bold', title)}`, ...body.map((line) => `    ${line}`));
  };
  if (guide.markProduction !== undefined) {
    const [when, setting] = guide.markProduction;
    pushStep('Mark the live build as production', paint('dim', when), paint('cyan', setting));
  }
  pushStep('Commit your changes', paint('dim', 'Never commit .patchstackrc.local.json. It holds the key.'));
  pushStep('Deploy', guide.deploy);
  if (guide.labelledByBranch === true) lines.push(`    ${paint('dim', BRANCH_NOTE)}`);
  if (host === 'vercel') lines.push(`    ${vercelIgnoreLine(options, paint)}`);
  pushWidgetNote(lines, options, paint);
  return lines;
}

function pushWidgetNote(lines: string[], options: GoLiveOptions, paint: Paint): void {
  if (options.widget === undefined) return;
  lines.push('', ...liveWidgetLines(options.widget.url).map((line) => paint('dim', line)));
}

/** The Vercel CLI uploads the project folder, so the credential file has to be in `.vercelignore`. */
function vercelIgnoreLine(options: GoLiveOptions, paint: Paint): string {
  const result = options.vercelIgnore;
  if (result?.ignored === true) {
    return paint('dim', `.vercelignore lists ${VERCEL_IGNORE_ENTRY}, so npx vercel does not upload your key.`);
  }
  const why = result?.reason !== undefined ? ` (${result.reason})` : '';
  return paint('yellow', `Before running npx vercel, add ${VERCEL_IGNORE_ENTRY} to .vercelignore${why}. The Vercel CLI does not read .gitignore.`);
}
