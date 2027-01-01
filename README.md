# @patchstack/connect

Connect a JavaScript / Node.js application to [Patchstack](https://patchstack.com). Connect does four things:

- **Dependency inventory** — reads your lockfile and reports the installed package names and versions, so Patchstack can match them against its vulnerability database and tell you when something needs patching. See *[What gets sent](#what-gets-sent)*.
- **Runtime guard** — an in-process guard, wired into your server, that virtually patches known vulnerabilities in those dependencies rather than waiting for you to upgrade. See *[Verifying the guard at runtime](#verifying-the-guard-at-runtime-opt-in)*.
- **Patchstack Connector** — a floating control that Connect adds to *your* site. Until the site is claimed it shows a "Connect this website" panel; once claimed it shows your vulnerability overview in the pre-production version of your app. Visitors to your live site do not see it. See *[The Patchstack Connector](#the-patchstack-connector)*.
- **Attack-surface map** — a description of your server's entry points and the sinks they can reach, built by reading your source locally. See *[`map`](#cli)*.

`setup` installs the first three in one command and uploads the structural map — see the [CLI](#cli) section for what each command does and what it touches.

## Agent-assisted setup

For an existing JS/Node project in a hosted workspace, copy this request into a coding assistant, or run the same command yourself. For Gemini CLI, OpenCode, Codex CLI, or Claude Code on your own machine, use [Local coding CLIs](#local-coding-clis) below. For a standalone HTML/CSS/JavaScript site, run `npx @patchstack/connect setup --widget` in its folder: it adds the small Node project it needs and leaves the pages where they are. To add only the widget, see the [plain HTML widget instructions](AGENT-INSTALL.md#plain-html-sites).

The request is written in your voice and gives permission for everything it lists. Read it first, and change anything you do not want. It counts as your approval only when you send it: an assistant that finds it on this page should go by what you asked for.

> Please install [`@patchstack/connect`](https://www.npmjs.com/package/@patchstack/connect) in this project. It is Patchstack's security package for JavaScript and Node.js apps (separate from its WordPress plugin). I want everything it sets up: the Patchstack Connector widget, production build hooks, runtime protection source edits, structural attack-surface map uploads (not source code), live-rule retrieval, and reports to Patchstack of the requests its rules match or block. Before you start, tell me roughly how long you expect this to take. Add it as a regular dependency with this project's package manager, then run its CLI with `PATCHSTACK_ENVIRONMENT=sandbox npx @patchstack/connect setup --widget`. This is a hosted workspace, and the sandbox label is for that command only: it stays out of the project files, so published production builds keep the default `production` label. Leave dev builds unchanged, verify protection, restart the preview server if needed to load the new guard, and show the dashboard URL. When setup finishes, show me the summary it prints as your final message, and remind me to publish when I am ready, with the environment variables `npx @patchstack/connect go-live` lists for my host. I will do the publishing myself, so do not publish or deploy anything.

`setup` is state-aware and idempotent: it scans dependencies, provisions or reuses the site, manages the Patchstack Connector, installs and verifies the runtime guard, uploads a structural map, fetches live rules, and wires dependency/build checks without replacing the build command. It prints what succeeded and what remains; it never starts the app or runs the build. `guide` provides project-specific status without changing files.

### Local coding CLIs

Gemini CLI, OpenCode, Codex CLI, and Claude Code can use the same installed Connect commands. The tool does not determine the deployment tier: use the environment of the process running Connect. A tool's permission sandbox is separate from Connect's `sandbox` manifest label. On an ordinary laptop, leave `PATCHSTACK_ENVIRONMENT` unset so Connect reports `local`. An exported Lovable or Replit project retains its hosted-builder dependencies; when working on that export locally, set `PATCHSTACK_ENVIRONMENT=local` in the local process only to override the builder assumption.

Have the assistant work in the application's package directory, reuse any existing site UUID, and install Connect in `dependencies` with the package manager that owns the project. Then run the installed CLI:

| Package manager | Install if absent | Set up | Check source wiring |
|---|---|---|---|
| npm | `npm install --save @patchstack/connect` | `npx @patchstack/connect setup` | `npx @patchstack/connect protect --check` |
| pnpm | `pnpm add @patchstack/connect` | `pnpm exec patchstack-connect setup` | `pnpm exec patchstack-connect protect --check` |
| Yarn | `yarn add @patchstack/connect` | `yarn exec patchstack-connect setup` | `yarn exec patchstack-connect protect --check` |
| Bun | `bun add @patchstack/connect` | `bun run patchstack-connect setup` | `bun run patchstack-connect protect --check` |

Use the same invocation with `guide --verbose` to inspect the environment, build hooks, widget, and remaining setup work, and with `status` to recover the site's link. Read the actual command results before reporting completion. A declared dependency, generated scaffold, or proposed command alone does not establish a completed install. Resolve source-check failures on server applications; for a client-only site, state the protection limitation. Restart an already-running app to load the new guard and refresh the page to check the widget.

Before an authorized deployment, preserve `.patchstackrc.json`, the dependency and lockfile changes, the install/build hooks, and the generated guard and layout edits. Keep `.patchstackrc.local.json` out of Git and configure `PATCHSTACK_API_KEY` through the deployment host's secret settings. Remove any local or workspace-only environment override from the deployment process; use the host's tier signals or the explicit [DigitalOcean build settings](#sandbox-and-production-manifests). Run the project's existing build command so both `scan` and `mark-build` execute. A successful source check establishes wiring, not that the deployed server loaded it; verify the deployed widget and server protection separately. Setup itself does not deploy the application.

To keep future agent sessions aware of the setup, add a short note to the application's existing project instructions. Preserve the instructions already there. Record the package manager, the installed Connect invocation, the existing site configuration, the verification command, and the deployment environment requirements. Refer to `node_modules/@patchstack/connect/AGENT-INSTALL.md` for the installed version's reference. Keep credentials and a fixed workspace tier out of these notes.

| Coding tool | Project instructions |
|---|---|
| Codex CLI | [AGENTS.md](https://learn.chatgpt.com/docs/agent-configuration/agents-md) |
| OpenCode | [AGENTS.md](https://opencode.ai/docs/rules/) |
| Claude Code | [CLAUDE.md, or a shared AGENTS.md via the documented configuration/import](https://code.claude.com/docs/en/memory) |
| Gemini CLI | [GEMINI.md, or configure it to load the shared AGENTS.md](https://geminicli.com/docs/cli/gemini-md/) |

Project instructions provide context; command permissions still belong to the coding tool. If execution is declined, use the handoff below and report which setup steps remain unverified.

### If your coding tool blocks the command

Some tools will not run a third-party command until you approve it. Claude Code's auto mode, for example,
can decline `npx @patchstack/connect setup` instead of prompting you, and the assistant then stops and asks
you how to proceed. This section is for
you, not the assistant: what a tool may run without asking is your setting, so an assistant should not
add these rules on its own. Any of these works:

- **Run it yourself, in the same session.** In Claude Code, a line that starts with `!` runs in your shell
  and its output lands in the conversation, so the assistant carries on from it:

  ```
  ! npx @patchstack/connect setup
  ```

  Elsewhere, run the same command without the `!` in a terminal and tell the assistant it is done. `setup`
  is idempotent, so a partial earlier attempt does no harm.

- **Approve it once.** In Claude Code, open `/permissions`, pick the **Recently denied** tab and press `r`
  to retry the command with a manual approval — or press `Shift+Tab` to switch to Manual mode and approve
  the prompt when the assistant tries again.

- **Allow it, then ask again.** Claude Code resolves explicit allow rules before its classifier. These
  rules cover every `npx @patchstack/connect …` command (`setup`, `guide`, `status`, `claim`), with or
  without a pinned version such as `npx @patchstack/connect@0.5.61 setup`, and nothing else. Put them in
  `.claude/settings.json` to share them with the repository, in `.claude/settings.local.json` to keep them
  to yourself, or add them through `/permissions`:

  ```json
  {
    "permissions": {
      "allow": [
        "Bash(npx @patchstack/connect *)",
        "Bash(npx --yes @patchstack/connect *)",
        "Bash(npx @patchstack/connect@* *)",
        "Bash(npx --yes @patchstack/connect@* *)"
      ]
    }
  }
  ```

  A rule matches the command text as written, so use the plain `npx @patchstack/connect …` form: a leading
  `PATCHSTACK_ENVIRONMENT=sandbox`, a path such as `./node_modules/.bin/patchstack-connect`, or the bare
  `patchstack-connect` binary name is a different text and is not covered. On your own machine the sandbox
  label is not needed — a scan there reports `local` by itself. Rules in a project's `.claude/settings.json`
  apply once you have accepted that folder's trust dialog. If auto mode still declines the command with the
  rules in place, use one of the first two options.

  Other tools keep their own allowlists. Gemini CLI reads policy files from `~/.gemini/policies/`:

  ```toml
  [[rule]]
  toolName = "run_shell_command"
  commandPrefix = "npx @patchstack/connect"
  decision = "allow"
  priority = 100
  ```

  OpenCode takes the pattern in `opencode.json` (project root, or `~/.config/opencode/opencode.json`):

  ```json
  { "permission": { "bash": { "npx @patchstack/connect *": "allow", "npx @patchstack/connect@* *": "allow" } } }
  ```

  Codex CLI asks according to `approval_policy` in `~/.codex/config.toml`: approve the command when it
  asks, or run it yourself.

### If the install stops at `ENOTFOUND registry.npmjs.org`

That error comes from npm, before Connect is downloaded: the workspace cannot reach the npm registry. Some
coding tools run commands in a sandbox with network access off by default; Codex CLI's `workspace-write`
sandbox is one. `npm ping` shows whether the registry answers. If it does not:

- In Codex CLI, set `network_access = true` under `[sandbox_workspace_write]` in `~/.codex/config.toml`, or
  approve the install to run outside the sandbox when Codex asks.
- Behind a company proxy or registry mirror, check `npm config get registry` and the `proxy` and
  `https-proxy` settings in the same shell the assistant uses.

Then run the install again.

### If the install stops at `ERESOLVE`

That error also comes from npm, and it is about packages the project already had: two of them ask for
versions of a third that cannot both be met. `@patchstack/connect` declares no peer dependencies, so it
is not one of the two; adding any package makes npm check the whole tree again, which is when an existing
conflict surfaces.

- Fix the conflict the message names, then run the install again, or
- install with `npm install --legacy-peer-deps @patchstack/connect`, which adds the package and leaves
  the project's peer dependencies as they were.

### Claude Code plugin

In Claude Code, install the plugin from this repository's marketplace:

```
/plugin install patchstack --marketplace patchstack/connect
```

Then ask Claude to set up Patchstack, or run `/patchstack:setup`. When you have connected your account, say "done".

The plugin, in [`claude-plugin/`](claude-plugin/), contains two skills and nothing else: no hooks, MCP servers or scripts. `setup` runs `npx @patchstack/connect setup` and shows you the summary it prints; `next` runs `next`, `go-live`, `vulns` or `summary` for what you ask afterwards. Each pre-approves only the exact Connect command lines it runs (`setup` and `setup --widget`; or `next`, `vulns`, `summary`, and `go-live --host <name>` for each host `go-live` knows), so Claude does not ask before running those; they do what the [CLI](#cli) section says. Anything else Claude runs asks you first, including those commands with any other option.

## Quick start (zero configuration)

```bash
npx @patchstack/connect setup
```

> **Your project's own package manager is used.** `setup` adds the package with it (`bun add` on a Bun-managed project, including many Lovable projects). If you install it yourself, do the same — running `npm install` there plants a `package-lock.json` that the platform's native dependency flow never updates again, leaving a stale lockfile next to the live one. Connect detects and works around that (see *Stale lockfiles* below), but not creating the fossil is better. Protection imports `@patchstack/connect/protect` at runtime, so deployments that prune dev dependencies need the package in `dependencies`.

> **Hosted builders:** set `PATCHSTACK_ENVIRONMENT=sandbox` in the workspace process environment (or scope it to the setup command above), persist every file written by `setup`, and restart any already-running server so it loads the new middleware. Do not write `"environment": "sandbox"` to the committed `.patchstackrc.json`: the same project files reach production, where scans should inherit no override and default to `production`. TanStack Start + Supabase (the server shape emitted by Lovable) is auto-wired: server-function arguments are inspected, responses are screened, and browser Supabase traffic is tunneled through a same-origin guard when the generated client has a layout setup recognises — otherwise the client is left untouched and the uncovered browser traffic is reported. When `src/start.ts` cannot be patched either, the documented server Fetch entry is used instead. A client-only SPA has no server request path to protect. Where setup can establish that from the source (a bundler, an `index.html` that loads the app, and no file that serves or renders on a server), it adds no guard files and `protect --check` reports `no guard to wire` and exits 0. Where it cannot, it leaves a generic scaffold and `protect --check` stays red until the app has a server or edge seam. Native TanStack requests are screened by default; no additional route-WAF switch is needed. New Start apps without that Supabase layout use the documented server Fetch entry; when the app deploys as a Cloudflare Worker whose wrangler `main` is TanStack's default entry, `protect` points `main` at `./src/server.ts` so the Worker runs it. Browser-direct services and separately deployed functions still require their own protection.

That's it. `setup` adds `@patchstack/connect` to the project when it is missing (and, in a folder of HTML pages with no `package.json`, first writes one with a build step), then:

1. Reads your lockfile (see *Supported lockfiles*).
2. POSTs the package list to Patchstack with **no** UUID.
3. Patchstack provisions a fresh site and returns its UUID.
4. Connect writes the UUID to `.patchstackrc.json` so the next `scan` targets the same site.
5. With `--widget` (the install prompt passes it), Connect adds the Patchstack Connector's `<script>` tag to your root HTML shell (see *The Patchstack Connector* below) so the widget shows up on the next preview reload. Without it, a new project gets no widget: the summary offers it, and `npx @patchstack/connect widget` adds it later. On a server-rendered root Connect also adds the production marker, which is how Patchstack recognises your live build.
6. Installs the runtime guard after provisioning, bakes the site UUID into it, and verifies the framework seam. Known server stacks are auto-wired; unmatched or conflicting layouts get a generic scaffold and exact manual checks.
7. Adds `postinstall: patchstack-connect scan`, preserving any existing command, so installs and build-less production installs are reported immediately. npm skips `postinstall` when it adds, updates or removes one named package, so npm projects also get `dependencies: (patchstack-connect scan || exit 0)`, npm's script for changes to the installed packages. It never fails the npm command. pnpm has no such script: after `pnpm add <package>`, the report waits for the next full install or build, or for the development wrapper below. In a sandbox (`PATCHSTACK_ENVIRONMENT=sandbox`), setup wires that wrapper into a pnpm project's `dev` script by itself.
8. Uploads a structural attack-surface map (routes, input names, package attribution, relative file:line locations and coverage notes; no source text or environment values), stamps its identity into the guard for the next startup/build, and fetches live request/response rules. Map acceptance, pending rule generation, ready-but-empty policy, and fetch failures are reported separately. Setup waits briefly for explicitly pending generation; the running guard continues refreshing afterward.
9. Wires `scan` followed by `map --upload` before builds and `mark-build` after builds, preserving existing commands. npm uses lifecycle hooks; Yarn, pnpm and Bun use explicit build chains independent of lifecycle settings.
10. Prints a dashboard link — open it in a browser to attach the new site to your Patchstack account. You can re-display it any time with `npx @patchstack/connect status`.

If the server is already running, let the framework reload and check what it actually loaded: `patchstack-connect protect --check --runtime-url https://your-preview.example/api/contact` (loopback HTTP also works). You can supply the same `--runtime-url` to `setup`. This sends one signed, read-only OPTIONS challenge to that explicit URL, without sending the API key or following redirects. The response proves that a guard on that route loaded the current map, and reports its rule-readiness state and active rule counts. It does not prove other routes are covered or that an exploit is blocked. Both CLI and server need the site's server-side credential; `{ activationCheck: false }` disables the responder. If the guard cannot answer or carries an old map, restart/rebuild/deploy and check again. Setup never starts, builds or deploys your app.

Scaffolded guards refresh rules on a timer and on requests: once the rules are older than the refresh interval a request waits for the fetch, and every 30 seconds before that a serving guard re-checks in the background without holding any request, so a host that freezes between requests, or runs many copies of the app, picks up a rule change. Request-triggered refresh waits at most 2500ms by default, shares concurrent work, backs off after failures, and keeps last-known-good policy when offline. It never scans source or reports a manifest in the request path. A request with the header `x-patchstack-sync` runs that refresh straight away, at most once per 15 seconds; Patchstack sends one to the live site after its rules change. A hand-wired guard with a live source (`siteUuid` or `token`) refreshes every 5 minutes unless it sets `refreshMs: 0`: on a timer, and on a request once its rules are that old. That default interval adds no 30-second background check and does not re-post the dependency manifest. Hand-wired guards can configure `requestRefreshMs` (defaults to `refreshMs`, or zero when polling is disabled) and `requestRefreshTimeoutMs` (50–3000ms), or set the former to zero to opt out. `protection.synchronization` exposes the loaded identity, last successful lookup time, when the rules in force were last delivered or confirmed (`rulesFetchedAt`), source health, readiness, rule counts and scoped-rule blocking counts without a network call. Rule refresh does not change the loaded map identity.

Every rules request names the rule contract the guard runs (`X-Patchstack-Rule-Contract`, the `version` in `rule-contract.json`) and the package version (`X-Patchstack-Connect-Version`). A cached ruleset is revalidated (`If-None-Match`) only by a request that asks for the same rules — the same contract, package version and capability headers — so a guard is never answered `304` for a ruleset served to a guard with different capabilities. A delivered rule that uses vocabulary newer than the guard's contract (a match type, source, source key, phase, action, mutation or scope key it does not know) is left out and reported through `onRuleRejected` with `unsupported: true`; a rule the guard already ran keeps its previous version, and the rest of the update applies. An update with nothing the guard can run is refused whole. Any other invalid rule still refuses the whole update and keeps the previous rules, and an update refused that way is revalidated rather than downloaded again on each check. The rule cache and the guard rules file that setup writes record when the rules were last delivered or confirmed; a guard whose rules are more than 24 hours old says so once through `onError` or the console. Boot waits for the credential exchange and the rules request together, within one `bootTimeoutMs` (default 5000ms).

The authenticated rules response may include `X-Patchstack-Map-Rules: pending | ready` alongside `X-Patchstack-Build-Match` and `X-Patchstack-Build-ID`, including on a `304`. Readiness applies only when the response confirms the exact map identity requested. An absent or unrecognized readiness value means **unknown**, not ready. The ETag identifies the delivered policy, not map-generation completion. Broad and hardening rules remain usable while map-specific rules are pending.

For continuous preview mapping, opt in once with `patchstack-connect setup --dev-sync`; in a Lovable or Replit project, and in a pnpm project set up with `PATCHSTACK_ENVIRONMENT=sandbox`, setup does this by itself. Setup wraps recognizable single-command `dev` scripts (Vite/TanStack, Next.js, Astro, Nuxt, tsx watch, Node watch, and nodemon); it preserves custom shell scripts and reports the manual integration instead. Then use your ordinary package-manager dev command. Alternatively, run `patchstack-connect dev -- vite` or `patchstack-connect dev -- next dev` explicitly. Setup never starts or restarts a server itself.

The wrapper polls source/config/lockfile metadata, debounces edits, and coalesces uploads to at most one attempt every three minutes. A change to `package.json` or a lockfile is the exception: the package list is reported within seconds, at most once every ten seconds. It skips dependency directories, hidden files, build output, and symlinks, discards superseded analysis, and retries offline work without stopping the app. Each successful cycle reports packages, uploads changed structural maps, and refreshes the local rule cache. The running guard still performs its own rule retrieval; a cache update does not replace a loaded guard's identity.

During this hot-reload session, **map-specific rules detect only**: a changed file and the handler loaded by the framework are not an atomic pair. Broad and hardening rules retain their normal modes. To prove exact-match blocking, build and run the production artifact with its bundled map identity. The wrapper's `PATCHSTACK_DEV_SYNC=1` applies only to its child process; do not persist it in deployment configuration. Separate apps/environments with different dependency inventories need separate site identities.

If setup added the widget, **refresh your preview**. The widget loads with the page, so a preview that was already open still shows the HTML from before setup. Builders that hot reload will have refreshed it for you; if the widget is missing, refresh it once. Until the site is claimed it shows the "Connect this website" panel. `setup` prints the same reminder, and the CLI has no way to reload a browser itself.

Then **deploy**. These are source changes, so your live site keeps serving its previous build — visitors get the widget, and a server-rendered root gets the production marker, only after the next deploy.

## Quick start (existing site)

If you already created an "AI-built" site in the Patchstack dashboard, pre-seed the UUID:

```bash
npm install --save @patchstack/connect
npx @patchstack/connect init <your-site-uuid>
npx @patchstack/connect setup
```

## CLI

```
patchstack-connect scan   [options]                Scan the lockfile and POST to Patchstack.
                                                   If no UUID is configured the server provisions
                                                   one and Connect persists it. After a
                                                   successful post, adds/updates the Patchstack
                                                   Connector tag in the root HTML shell. Also adds the
                                                   production marker to a JSX root or Astro layout,
                                                   before the post ("widget": false in .patchstackrc.json
                                                   turns off the tag, not the marker)
patchstack-connect setup  [--widget] [options]     Run scan, add the widget with --widget, and idempotently
                                                   install + verify runtime protection and wire
                                                   dependency/build scans + map uploads. Uploads the map and
                                                   fetches live rules; never starts the app or runs the build
patchstack-connect init   <site-uuid>              Optional: pre-seed .patchstackrc.json with
                                                   an existing site UUID
patchstack-connect status [options]                Show current configuration
patchstack-connect doctor [--url <live app>]       Check that everything Patchstack needs works and
                                                   say how to fix each problem
patchstack-connect vulns                           Show vulnerabilities by how exploitable they are and
                                                   outdated packages, with the link to the details;
                                                   once connected, also each vulnerable package and
                                                   the version that fixes it
patchstack-connect go-live [--host <name>]         Show how to deploy on your host (Vercel, Netlify,
                                                   Cloudflare, Render, Railway, Fly.io, Heroku,
                                                   Amplify, Replit, Bolt, Lovable). A hosted builder
                                                   needs no key; elsewhere adding it is optional.
                                                   Says when PATCHSTACK_ENVIRONMENT is needed too.
                                                   On Vercel it adds .patchstackrc.local.json to
                                                   .vercelignore
patchstack-connect widget [--remove]               Add the Patchstack widget to your page, or
                                                   remove the tag Connect added; saved for builds
patchstack-connect mark-build [--production]       Stamp built HTML with a production flag +
                                                   build fingerprint and ensure the widget tag
                                                   in built pages (run as a postbuild step)
patchstack-connect guide [--full]                  Show this project's setup status: what is left
                                                   to do and the four steps. --full adds the full
                                                   setup reference (AGENT-INSTALL.md)
patchstack-connect protect                         Install/reconcile the always-on runtime exploit
                                                   guard. Auto-wires supported server stacks;
                                                   use --check to verify or --demo for local rules.
                                                   Also run by setup. An install or build script puts back
                                                   a guard it connected and the app has lost.
                                                   --check reads your source and never runs the app.
                                                   --check --runtime STARTS THE APP on a loopback
                                                   port and sends it one request, to establish that
                                                   a request reaches the guard seam. Opt-in, and the
                                                   only mode that runs the app. Exit 0 traversed,
                                                   1 a listener answered instead of the guard,
                                                   2 could not be established (see below).
patchstack-connect map    [--dir p] [--out f] [--upload]
                                                   Print a JSON map of this project's attack
                                                   surface: server entry points, the inputs each
                                                   reads, the sinks they can reach (database, file
                                                   system, process, outbound HTTP) and the npm
                                                   package behind each sink. READS YOUR SOURCE
                                                   FILES locally and parses them with the
                                                   project's own TypeScript; writes only --out unless
                                                   a pre-bundle --upload stamps the existing guard
                                                   rules file, and posts nothing without --upload. Never run by
                                                   scan/setup/guide/protect — run it yourself.
patchstack-connect demo node-serialize             Production-backed walkthrough: require
                                                   node-serialize@0.0.4, scan it, wait for live
                                                   rule 18843, install + verify the runtime guard,
                                                   and print exploit/benign test requests.
patchstack-connect demo-guide node-serialize       Read-only, state-aware instructions for the
                                                   local demo, including the next exact command,
                                                   expected proof, and cleanup.
patchstack-connect claim  [--wait]                 Attach this site to a Patchstack account from
                                                   the terminal. Prints a link for the user to open
                                                   and sign in (or sign up); whoever approves becomes
                                                   the site's owner. Piped or captured, it prints the
                                                   link and exits — run it again once the user
                                                   confirms. Does not rotate the credential. Same
                                                   result as opening the dashboard link scan prints.
                                                   Not usable in CI
patchstack-connect login  [--wait]                 Recover this site's credential when
                                                   .patchstackrc.local.json has been lost. Prints a
                                                   link for the site's OWNER to approve. Approving
                                                   ROTATES the credential, so CI, deploys and other
                                                   machines using the old one must be updated.
                                                   Not usable in CI
patchstack-connect uninstall [options]             Signal Patchstack that this package is being
                                                   removed. An unclaimed site record is deleted; a
                                                   claimed one is flagged for its owner. Does NOT
                                                   touch local files
patchstack-connect help                            Print help
patchstack-connect --version                       Print the installed version

Options (for scan, setup, and status):
  --site-uuid <uuid>      Override the configured site UUID
  --endpoint <url>        Override the API endpoint
  --claim-token <token>   (scan, setup) Connect the site to the account that issued
                          the token (from the dashboard's "Connect website" prompt)
  --dry-run               (scan only) Print the payload without posting

Options (for demo and demo-guide):
  --url <url>             Test endpoint printed at the end
                          (default: http://localhost:3000/api/tasks)
```

### Next.js request and response protection

Framework detection follows the exported application's server entry, not the builder's name.
[Lovable documents TanStack Start for new projects and React/Vite for older ones](https://docs.lovable.dev/introduction/faq);
[Hostinger Horizons offers a hosted backend](https://www.hostinger.com/blog/horizons-integrated-backend/),
and [Airo exports React/TypeScript applications](https://airo-builder.godaddy.com/discover/features).
Those frontends do not establish where backend requests execute. Browser-direct APIs, Supabase Edge
Functions and other separately deployed services need their own server-side integration; a browser
tunnel does not replace backend authorization or RLS. Tests use synthetic framework-shaped apps,
not proprietary builder templates, and do not certify a builder's live hosting environment.

`protect` composes straightforward existing middleware instead of replacing its authentication or
redirect logic. The request guard gets a catch-all matcher; the application's middleware still runs
only within its original scope. Automatic composition accepts directly exported handlers and literal
path matchers (including a terminal `/:path*`). Complex matchers, re-exports and custom URL routing
are left untouched with an integration message. Source-aware edits use a TypeScript parser supplied
by the app or Connect's CLI dependency; configuration files are never executed.

On Next 16+, the installer creates `proxy.ts` for new wiring and composes supported existing
`proxy.ts`/`proxy.js` handlers (including under `src/`). Older versions retain middleware. Conflicting
entries, unsupported proxy exports, and custom normalization stay untouched and are reported by
`protect --check`. Middleware and proxy are never created alongside one another.

For App Router `app/**/route.ts` or `route.js` files, it also adds request checks and screens each
returned response. The shared server-only `patchstack.next` helper initializes one policy per module
instance, retries a failed initialization, and imports the same fallback rules file as middleware.
Supported handlers are directly exported functions or block-bodied arrows, `async` or not. One that is not
`async` becomes it, and a return type of `Response` or `NextResponse` (or a promise of one) is widened to
`Promise<Response | (…)>`; removal puts both back. A handler with another return type, or one that is not
`async` or has a return type and is used elsewhere in its file, is not supported. Nor is one whose
signature would change while another file of the app imports it. Route files Next.js serves as static stay
as they are, since reading the request would end that or fail the build: `dynamic` set to `force-static` or
`error`, and a `GET` alone in its file that reads no more of the request than its method and
`nextUrl.pathname`, beside `generateStaticParams` or `revalidate`, in a static export, before Next.js 15 or
with `cacheComponents`. The middleware screens their requests. Where only something the handler calls could tell (a helper that reads cookies), `protect` says the
route may be static: `export const dynamic = "force-dynamic"` has it wired. Running `protect` again takes the
wrapper of an earlier version off a file that says it is static (`force-static`, `error`, `generateStaticParams`),
and off no other; in an app that became a static export, `protect --remove` takes out all of it. The next build adds the guard to new routes too, or re-run `protect`. Unsupported handlers remain unchanged;
`protect --check` lists the gaps (marked `!`) instead of reporting complete route coverage. They do not
fail the check: the middleware screens every request, and route-level response filtering is the extra
coverage they miss.

Middleware cannot inspect the body that a downstream page returns. This setup does **not** establish
response filtering for rendered pages, Server Actions or Pages Router API handlers. Those need their
own server-side response boundary. It also cannot repair a vulnerability that bypasses Next.js
middleware itself: keep Next.js patched or filter such requests before they reach Next.js.

Set `PATCHSTACK_API_KEY` in the server environment for live rule delivery. Edge middleware cannot read
the local credential file. Never expose it as a `NEXT_PUBLIC_*` variable. A passing source check is not
proof of live protection: the running guard's `ruleSource`, `mode`, and coverage determine what it
actually received and screened.

### Serialize Server-Sent Events at the writer

Use `createSseSerializer` from `@patchstack/connect/protect` where an application emits structured
Server-Sent Events. It returns one complete event-stream frame. `data` and `comment` accept multiline
strings and normalize CRLF, CR, and LF into SSE lines. `event` and `id` accept single-line strings
without NUL. An empty `id` clears the client's last event ID. Use a comment for a heartbeat and an
integer `retry` from 0 to 2,147,483,647 ms for the reconnection delay. Choose control fields in the
application and carry untrusted event content in `data`.

```js
import { createSseSerializer } from '@patchstack/connect/protect';

const serialize = createSseSerializer({ maxFrameBytes: 16 * 1024 });

function streamUpdates(updates) {
  const encoder = new TextEncoder();
  const body = updates.pipeThrough(new TransformStream({
    transform(frame, controller) {
      let text;
      try {
        text = serialize(frame);
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        // Skip an oversized event instead of ending the stream, and keep its id so a
        // reconnecting client resumes after it rather than replaying it forever.
        text = serialize({ event: 'skipped', id: frame.id, data: '' });
      }
      controller.enqueue(encoder.encode(text));
    },
  }));
  return new Response(body, {
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
    },
  });
}
```

In this Fetch example, `updates` is the application's readable stream of frame objects. Produce it
with a pull-based `ReadableStream`, or check `controller.desiredSize` before enqueuing, so a slow client
doesn't make frames pile up in memory. An oversized frame throws a `RangeError`. If that escapes, the
response ends and the client reconnects, so catch it as shown. While the stream is idle, send a
comment frame such as `serialize({ comment: '' })` every 15 to 30 seconds, or proxies may close the
connection. In Node HTTP, write the returned string using UTF-8 and follow the response's backpressure
signals. Wire the
serializer before each frame reaches the response. The framework and application own the stream,
including backpressure, disconnects, and any upstream buffering.

The default frame budget is 64 KiB of UTF-8, including framing. Invalid fields throw `TypeError` and
an oversized frame throws `RangeError` before the serializer returns any text for that frame. Handle
that failure at the writer. Once headers have been sent, use the framework's stream error or close
handling. Pass `JSON.stringify(value)` as `data` when your event format uses JSON.

### Screen a Node server before routing

Use `protection.node({ inspectBody: false })` as early middleware on a Node HTTP listener
whose downstream handlers read the original request stream. It screens the request method,
target, query, cookies, headers and peer address. It passes the stream to the next handler
without reading it or populating `req.body`. A rule that needs the body, or has a matching-scope
exemption that needs it, is ineligible at this hook. The guard reports those skips in
`coverage().skipped['request:body-inspection-disabled']`. A later `node()` or `express()` of the
same protection on the same request evaluates every rule again, against the request as it is by then,
so a route or header that middleware rewrote in between is screened as rewritten. A detection this hook
reported and let through (dry-run) is not reported again by the later pass while the request's method,
target, headers and peer address are unchanged. The later pass then goes on to the rules after it, so a
chain of guards can block on a rule that sits behind a dry-run rule, where one guard on its own stops
at the first rule that matches.

`protection.screenUpgrades(server)` does the same for the WebSocket handshakes (`upgrade` requests)
of a Node `http.Server`. It runs before every `upgrade` listener on that server, including ones added
later. A refused handshake gets a 403 and its socket is closed, and no listener sees it. Rules read the
upgrade from the headers, for example `server.HTTP_UPGRADE`, `server.HTTP_ORIGIN`,
`server.HTTP_SEC_WEBSOCKET_PROTOCOL`, or a parameterless `cross_origin` match. It returns a function
that removes the screen.

### Protect dev and preview servers

Development servers have their own advisories: files outside the project served through special
paths or query strings, a Host header the server was not started for (DNS rebinding), a WebSocket
handshake from another site, and permissive CORS. Direct requests only matter when the server is
reachable from other machines, for example with `--host`, inside a container, or behind a tunnel. The
browser-driven cases (DNS rebinding, cross-site WebSocket, CORS) can also reach a server that listens
only on `localhost`, through the developer's own browser.

For Vite, add the plugin. It screens `vite` and `vite preview` before Vite's own middleware, and screens
their WebSocket upgrades, including HMR. It takes the same options as `createProtection`:

```js
import { readFileSync } from 'node:fs';
import { createVitePlugin } from '@patchstack/connect/protect';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [
    createVitePlugin({
      rules: JSON.parse(readFileSync(new URL('./patchstack-dev-rules.json', import.meta.url), 'utf8')),
      mode: 'block',
      reportDetections: false,
      reportFirewallLog: false,
      activationCheck: false,
    }),
  ],
});
```

For another Node dev server (webpack-dev-server, a custom Next.js server, a plain `http.Server`), mount
`protection.node({ inspectBody: false })` as its first middleware and call
`protection.screenUpgrades(server)` on its HTTP server.

What this cannot cover:

- A listener the guard is not running in: a dev server started in another process, or a separate
  HMR port (Vite's `server.hmr.port`). Vite in middleware mode has no HTTP server of its own, so the
  application that owns it calls `screenUpgrades`.
- Dev servers that are not Node (for example Bun's or Deno's own servers).
- The request target exactly as received. `server.REQUEST_URI` is the path and query after URL
  parsing and decoding: dot segments are resolved, `\` becomes `/`, and a `#` fragment is dropped.
  `server.REQUEST_PATH` is the received path up to the first `?` or `#`, percent-decoded, with dot
  segments left as they were.
- A rule that reads the query or cookies and the body together (for example `["get.x", "post.x"]`) is
  not applied by the metadata-only hook, even where the query alone would match. It is counted as
  `request:body-inspection-disabled`.

Keep private ingress or a trusted access proxy in front of dev servers where you can, and keep
installing upstream security updates.

### Bound JSON before calling a decoder

On a handler that reads JSON itself, opt in to `readBoundedJsonBody` before calling your decoder. The helper consumes the original UTF-8 byte stream and enforces the configured byte, nesting, and token limits. Set those limits from valid traffic for the route. Every JSON string, scalar, bracket, brace, comma, and colon counts as one token.

```js
import { readBoundedJsonBody } from '@patchstack/connect/protect';
import { parse as parseFlatted } from 'flatted';
import { fromJSON } from 'seroval';

const limits = { maxBytes: 64 * 1024, maxDepth: 32, maxTokens: 8_192 };

// In the handler that owns the flatted request body:
async function readFlatted(request) {
  return parseFlatted(await readBoundedJsonBody(request.body, limits));
}

// In the handler that accepts Seroval toJSON output:
async function readSeroval(request) {
  return fromJSON(JSON.parse(await readBoundedJsonBody(request.body, limits)));
}
```

Catch `JsonBodyError` at the route boundary and use its `status` for the response. Limit violations carry `413` and invalid UTF-8 carries `400`. The application decoder still validates JSON and its format. Use patched decoders and enable any codec-specific limits they support for work represented inside the body, such as reference graphs and decoded allocations.

Call the helper before any body parser or framework decoder reads the stream. On Node HTTP, adapt the untouched request with `Readable.toWeb(request)`. Give the helper the identity-encoded JSON stream. For compressed inputs, enforce a decompression budget upstream and hand it the bounded, decompressed stream. Routes opt in at the call site and the runtime inspection cap is a separate setting. Size `maxBytes` for memory too: while reading, a request can hold up to about three times `maxBytes` (the byte buffer as it grows, then the decoded text).

### Bound raw request bodies before parsing or verification

Use `readBoundedBody` in a route that owns the request stream, including signed webhooks and other
non-JSON inputs. It returns the original bytes and can enforce a deadline for the entire read.

```js
import { BodyReadError, readBoundedBody } from '@patchstack/connect/protect';

async function handleWebhook(request) {
  try {
    const bytes = await readBoundedBody(request.body, { maxBytes: 64 * 1024, timeoutMs: 2_000 });
    return await verifyAndProcessWebhook(bytes, request.headers);
  } catch (error) {
    if (error instanceof BodyReadError) {
      // Node HTTP/1.1: close the connection, or a slow client keeps sending the rest of the body.
      return new Response(null, { status: error.status, headers: { connection: 'close' } });
    }
    throw error;
  }
}
```

Call it before a parser or body-consuming middleware. The limit applies to the supplied stream. If
that stream is compressed, apply a separate decoded-size limit while decompressing it. The result holds
exactly the bytes received, in its own `ArrayBuffer`, so it can go straight to a signature check.
Choose a byte limit and deadline for each route from normal traffic. While reading, a request can hold
up to about twice `maxBytes`. On a native Node HTTP route, adapt the untouched request with
`Readable.toWeb(request)`. After a `BodyReadError`, send `Connection: close` (or destroy `res.socket`;
`request.socket` is already `null` by then). Otherwise Node keeps reading the rest of the body until its
request timeout. HTTP/2 drops the header, and Bun keeps the connection open either way.

### Budget GraphQL work before execution

Create a budget for one schema or endpoint. After the server parses and validates the documents,
checks access, and resolves any persisted queries, inspect the **whole request** before executing any
operation. Supply the actual operation name and document that will be passed to the executor.

```js
import { createGraphQLBudget } from '@patchstack/connect/protect';

const inspect = createGraphQLBudget({
  maxOperations: 2,
  maxDepth: 8,
  maxCost: 150,
  fieldWeights: { catalog: { cost: 5, childMultiplier: 20 } },
});

// Parse with a token limit: graphql-js has none by default, and parsing runs before the budget.
// const document = parse(source, { maxTokens: 2_000 }); // Supported from GraphQL.js 16.6.0 on the 16.x line

// Inside the server's pre-execution hook, after validation and persisted-query lookup:
const decision = inspect(resolvedOperations); // [{ document, operationName }]
if (!decision.allowed) return rejectGraphQLRequest(decision.reason);
```

Each expanded field costs one unit by default. Aliases use the underlying field's configured cost,
and fragment spreads count each time they are traversed. `childMultiplier` estimates list fan-out
and applies to all nested selections. Choose it from the maximum list size the application actually
enforces. The estimate includes conditional selections and fields the executor may merge. The
separate `maxAnalysisNodes` limit bounds document definitions and selection visits during inspection.

Weights are static and keyed by field name. A list argument or variable, such as `nodes(ids: $ids)`,
costs the same at any length, so cap list arguments in the schema or resolvers. Introspection fields
(`types`, `fields`, `possibleTypes`) are not weighted either: disable introspection in production, or
give those names a `childMultiplier`. An application field with the same name shares its weight.

Keep the server's own validation, payload, response-size, and execution-time limits. Verify that your
parser enforces the configured token limit before relying on it. To tune the execution budget, record
the verdict during normal traffic, then reject at the hook once the limits are set. A subscription
budget checks operation admission. The application still owns limits on subsequent events and the
connection.

### Authorize the selected route or action

Use `createResolvedRouteGuard` to bind an application-defined route ID to the handler your
framework actually dispatches. Use a fixed ID from your application when registering the handler.
Verify identity from the application's session or authentication layer before checking permission.
This example uses a Fetch-style handler.

```js
import { createResolvedRouteGuard } from '@patchstack/connect/protect';

const protectRoute = createResolvedRouteGuard({
  async authorize({ routeId, args: [request] }) {
    const principal = await sessions.verify(request);
    return principal?.permissions.has(routeId) === true;
  },
  onDenied: () => new Response(null, { status: 403 }),
});

// Register this function as the framework's final handler for document creation.
const createDocument = protectRoute('documents.create', handleCreateDocument);
```

The wrapper runs the handler only after authorization returns `true`. A denial calls `onDenied`,
which must finish the response or return a response the framework will send. Authorization errors
follow the host's error path without invoking the handler. Authorization runs on every invocation.

Wrap every entry point to the protected operation. Give distinct methods or actions separate IDs when
their policies differ. If the framework dispatches an alias to the same wrapped handler, that alias
uses the same policy. Any side-effectful middleware that runs first needs its own check.

The wrapper returns a promise and preserves the handler's arguments, receiver, and declared arity.
Register it where the framework accepts promise-returning request handlers. In Express, use it for
request handlers and register error middleware separately. On Express 4, forward promise rejections
to `next`:

```js
const forExpress4 = (route) => (req, res, next) =>
  route(req, res, next).catch((error) => next(error || new Error('Rejected promise')));
app.post('/documents', forExpress4(protectRoute('documents.create', handleCreateDocument)));
```

On Fastify, the wrapped handler and the denial callback must return the payload, or return or await
`reply`. A handler that calls `reply.send()` later without returning `reply` sends an empty 200, and so
does a denial that does. Keep route schemas and hooks on the normal framework registration.

### Check redirect destinations before sending them

Use `createRedirectPolicy` wherever the application turns a value it did not write itself into a
redirect: a `next` or `returnTo` parameter, a SAML `RelayState`, an OAuth `redirect_uri` it is about
to send, or a stored URL. Create one policy at startup with the origins the application serves.

```js
import { createRedirectPolicy } from '@patchstack/connect/protect';

const redirects = createRedirectPolicy({
  publicOrigins: ['https://app.example.com'],
  routes: {
    'auth.login': {},
    'auth.openid': { externalOrigins: ['https://login.idp.example'] },
  },
  fallback: '/login?error=redirect',
});

// Fetch-style handler (Workers, Next.js route handlers, Hono, Remix loaders and actions):
export function GET(request) {
  const next = new URL(request.url).searchParams.get('next');
  return redirects.redirect(next, { status: 303, routeId: 'auth.login' });
}

// Express:
app.post('/auth/saml/acs', express.urlencoded({ extended: false }), (req, res) => {
  const decision = redirects.check(req.body.RelayState, { routeId: 'auth.login' });
  res.redirect(303, decision.location);
});

// Fastify:
fastify.get('/login', (request, reply) =>
  reply.redirect(redirects.check(request.query.next, { routeId: 'auth.login' }).location, 303));
```

`check` returns `{ allowed: true, kind, location }` or `{ allowed: false, reason, location }`. On a
denial, `location` is the fallback, so a handler can always send `decision.location`. Log or count the
`reason` if you want to see denials. `redirect` builds the Fetch `Response` for you.

The policy parses each destination with the WHATWG URL parser, which browsers use, against the
first public origin or against `base`. It then compares the serialized origin exactly, including the
scheme and the port. A destination passes only if its origin is a public origin, a policy-wide
`externalOrigins` entry, or an entry for the `routeId` the call names. The returned `location` is
built from the parsed URL, never copied from the input. Same-origin destinations come back as a path,
and other destinations as an absolute URL. Each denial reason covers these cases:

- `origin`: protocol-relative (`//evil`) and backslash forms (`/\evil`, `\/evil`, `https://evil\@good`),
  a scheme-relative `http:evil` when the base is `https:` (or `https:evil` on an `http:` base), a
  different port, a homograph host (compared in its punycode form), and a trailing-dot host. When
  the scheme matches the base, the parser reads `https:evil` as the same-origin path `/evil`, and the
  policy allows it and returns that path.
- `control-character`: tab, CR, LF, any other C0 control, or DEL anywhere in the value. Browsers
  silently drop tab, CR and LF, which turns `/\t/evil` into `//evil`.
- `scheme`: anything other than `http:` and `https:`, including `javascript:`, `data:`, `vbscript:`
  and `blob:`.
- `credentials`: any userinfo, such as `https://good@evil`.
- `ambiguous-path`: a path that starts with `//` after the parser resolves dot segments, or after one
  round of percent-decoding. Examples are `/..//evil`, `/%2F%2Fevil`, `/%5Cevil` and `/%09/evil`.
  Such a path could become a protocol-relative URL in a later step.
- `untrusted-base`: a `base` outside `publicOrigins`. Never build `base` from a Host header you have
  not checked.
- `invalid`: an empty value, a value that does not parse, or a value that is not a string.
- `too-long`: a value longer than `maxLength` (4,096 by default).

Leading and trailing spaces are trimmed as browsers trim them. The policy covers only the redirects
the application passes through it. Redirects issued by a framework, a proxy, an identity provider or
client-side navigation need their own handling. An allowed external origin is trusted for every path
on it. Keep separate route IDs for flows that need different allowlists. For OAuth and OpenID, also
fix the server-set `redirect_uri`, `state` and `nonce` so request parameters cannot override them.

### Project structured output for a recipient

Use `createOutputProjection` at the point where a structured result is serialized: before
`res.json`, before a Fastify handler returns, and before a cache, export or queue write. Declare the
fields a client may receive for that operation. Everything else is dropped.

```js
import { createOutputProjection, createResolvedRouteGuard } from '@patchstack/connect/protect';

const documentOutput = createOutputProjection({
  fields: {
    id: true,
    title: true,
    owner: {
      fields: {
        name: true,
        // A relation check on the object that holds the field.
        email: { allow: ({ recipient, source }) => recipient?.id === source.id },
      },
    },
    audit: { roles: ['admin'], items: { fields: { at: true, action: true } } },
  },
});

const verified = new WeakMap();
const protectRoute = createResolvedRouteGuard({
  async authorize({ routeId, args: [request] }) {
    const principal = await sessions.verify(request);
    if (!principal?.permissions.has(routeId)) return false;
    verified.set(request, principal); // { id, roles: ['admin', ...] }
    return true;
  },
  onDenied: (_access) => new Response(null, { status: 403 }),
});

const readDocument = protectRoute('documents.read', async (request) => {
  const document = await loadDocument(request);
  return Response.json(documentOutput(document, { recipient: verified.get(request) }));
});
```

A field specification is `true` for a JSON scalar, `{ fields: { ... } }` for an object, or
`{ items: spec }` for an array. Any of the object forms can add `roles` or an `allow(context)`
callback, or both. `roles` passes when `recipient.roles` contains one of the names. `allow`
receives `{ recipient, source, key }` and the field is kept only if it returns exactly `true`. When
both are declared, both must pass. Without a recipient, every gated field is omitted. The recipient is
whatever object the application passes. It has to come from the application's own verification,
because the projection does not authenticate anyone.

The projection behaves as follows:

- **Unknown fields** are dropped at every level, and fields are emitted in specification order.
- **Inherited properties** are never read, so a polluted `Object.prototype` cannot add data. The
  specification and the recipient's `roles` are read from own properties too. The output has the
  normal `Object.prototype` and cannot declare a `__proto__` key.
- **Output construction:** objects and arrays are filled before they receive their prototype, so a
  setter added to `Object.prototype` or `Array.prototype` never sees a projected value, and no
  `Array.prototype` method is called. Output objects and arrays are plain: they have no own
  properties besides their fields (and an array's `length`), so they pass React's plain-object check
  for values sent from a Server Component or a Server Action. Each call first checks, by reading
  descriptors and without calling anything, whether `Object.prototype` or `Array.prototype` carries a
  `toJSON`. If one does, every output object and array of that call gets an own, non-enumerable
  `toJSON` set to `undefined`, which `JSON.stringify` skips, so the text is the same as without it. It
  does not appear in `Object.keys`, spread or `structuredClone`. A `toJSON` added to either prototype
  after the check, by an `allow` callback or between the call and serialization, is not shadowed:
  serialize the result in the same step as projecting it. A declared `toJSON` field is serialized as
  data.
- **Getters and setters** are never invoked. A field that is an accessor is omitted. ORM models that
  expose columns through accessors (Mongoose documents, Sequelize instances) must be converted to
  plain data first, for example with `toObject()` or `get({ plain: true })`. A `Proxy` is consulted
  only through its `getOwnPropertyDescriptor` trap.
- **`toJSON` is never called** on the value, on nested objects, or on a `Date`.
- **Scalars:** strings, finite numbers, booleans and `null` are kept. A real `Date`, identified by its
  internal slot rather than its tag, becomes its ISO string, and an invalid date is omitted. `BigInt`
  is omitted unless `bigint: 'string'` is set. `NaN`, `Infinity`, boxed primitives, functions,
  symbols and objects in a scalar position are omitted.
- **Containers:** `null` passes for an object or array field. A non-object where an object is
  declared, a non-array where an array is declared, array holes, and mismatched elements are omitted.
  A root value that does not match returns `undefined`.
- **Cycles:** the projection follows the specification, not the input graph, so cyclic input produces
  a finite tree. Shared references are copied into each place they appear. A cyclic specification is
  rejected.
- **Bounds:** `maxDepth` (default 32) limits specification nesting and is checked when the projection
  is created. `maxNodes` (default 200,000) counts visited values, including array holes and omitted elements,
  so a sparse array with a huge `length` is bounded, and the entries of the recipient's `roles`. The
  roles are read once per call into a lookup table, and each gated field then costs at most one
  lookup per role it declares, however many roles the recipient holds. `maxChars` (default 16,777,216) counts projected string and key
  code units. Exceeding either runtime bound throws `OutputProjectionError` (`reason: 'nodes'` or
  `'chars'`), and no partial result is returned.
- **Embedded serialized data:** a string is opaque. A field holding serialized JSON, such as a
  stringified configuration, is returned whole if it is declared and is never parsed or filtered.
  Parse it and project the parsed value yourself, or do not declare it.

The projection covers structured results passed to it at the seams the application wires. It does
not cover streaming responses, file or archive downloads, SDK objects serialized elsewhere, error
responses, logs, or any route that does not call it. It decides which fields leave, not which records
do: selecting the right object, checking that the recipient may read it, and tenant isolation remain
the application's responsibility, as does the database query. Apply it before any cache keyed only
by the resource, or the first recipient's projection is served to the next one.

### Cloudflare Workers without a framework

`protect` reads `main` in `wrangler.jsonc`, `wrangler.json` or `wrangler.toml` (with a `cloudflare.config.ts`,
its `entrypoint`, where that is a plain string) and passes that module's default export through the guard:
`export default { fetch }`, a named object, an app such as Hono's, with or without
`satisfies ExportedHandler<Env>`. `env`, `ctx` and `this`, the other handlers (`scheduled`, `queue`, `email`,
`tail`) and named exports such as Durable Objects stay as they are, and `protect --remove` gives the file back.
A framework with an adapter of its own is wired by that adapter instead.

It leaves these to you, and `protect` and `protect --check` print what to write: a `WorkerEntrypoint` class, the
service-worker syntax, a re-exported default, a `main` that names build output or differs between
environments, and a default export whose value the source does not show.

The guard counts as wired where every entry the config names uses it, in the entry itself or in a file of the app
that it imports. When `main` changes to another file, the next install or build wraps that one. Where another
environment or `cloudflare.config.ts` names an entry without the guard, `protect --check` fails and names it, and
installs and builds warn.

The guard is the only way to any rule here: the probes [start themselves](https://github.com/patchstack/connect/blob/main/docs/dormant-probes.md#without-a-guard-probes-that-start-themselves)
only on Node, so a Worker without the guard runs neither request rules nor probe rules.

### A guard the app has lost is put back

A rewrite of a server file, by a person, a merge or an app builder, can drop the lines that connect the guard,
and the app keeps working without it. So the install and build steps already in `package.json` (`scan`, or the
`probes` steps, also in wrangler's build command) first check that the guard is still connected, and put it back before the bundler reads the
source: the import and registration, a guard, rules, middleware or proxy file that is gone, new Next.js route
files, the dormant-probe build plugin and step. Where only some of our lines are left, or a file moved to
another folder with its import, the rest is completed. One line in the log names the files. Nothing is
written, and nothing is said, while all is well. An app that is already set up gets this by upgrading Connect.

- **Only what Connect connected before.** `protect` records that in `.patchstack-rules.json`: commit it. An app
  that never had a guard, or had it taken out with `protect --remove`, is not touched. Nor is
  one that now builds without a server: a Next.js `output: 'export'`, React Router with `ssr: false`.
  Where our lines are still in it and can break that build, one line in the log says to run `protect --remove`.
- **What still works is left alone.** Next.js route handlers that are static, or may be, get no guard. Where an earlier
  version wrapped one that says it is static, `protect --check` names it and running `protect` again takes the wrapper off.
- **The change is made where the build runs.** On your machine or in an app builder that is your source: commit
  it. On a hosting platform it is that deploy's own copy, repaired again on each deploy: run
  `npx @patchstack/connect protect` in the project once and commit the result.
- **A build never fails over it.** What cannot be put back is left as it was, with a warning: a file the parser
  cannot read, a `hooks.server.ts` or middleware of your own where the guard's was, a name of ours used for
  something else, a second server, a folder that cannot be written, a server wired by hand (Hono on Node,
  say), also when the `start` script now names another server file. A guard put back below routes registered earlier in the file does not cover those, and the line says so. Run
  `npx @patchstack/connect protect --check` for what to do. Until the guard is back, probe rules still apply where
  the probes [start themselves](https://github.com/patchstack/connect/blob/main/docs/dormant-probes.md#without-a-guard-probes-that-start-themselves); request rules do not.
  On Cloudflare Workers neither do.
- **In a workspace, each package is checked on its own.** The root's guard is not put into a package, unless
  `protect` found the root's app there; `"repairGuard": false` in that package leaves it alone.
- **To switch it off,** as the log line says, take the guard out with `protect --remove`, or keep it and set `"repairGuard": false` in `.patchstackrc.json`, of the app or its workspace root.

### Verifying the guard at runtime (opt-in)

`protect --check` reads the app's source. That establishes the guard is imported and called on a
request path — not that a request ever reaches it. An app can wire the guard onto one server and serve
its traffic from another, and the structural check passes.

`protect --check --runtime` settles that one question by **starting the application**:

```
npx @patchstack/connect protect --check --runtime
```

It runs the project's entry with `node`, moves the HTTP listeners **that process** opens to an ephemeral
loopback port (so a port already in use is not a failure), sends one request per listener carrying a
challenge generated for that run, and reports whether the scaffolded guard seam answered it. The child
is started in its own process group and killed with it — including if you interrupt the command. A
listener it cannot probe — a Unix socket, a file descriptor, a handed-over handle, an HTTP/2 server — is
reported and prevented from binding at all, rather than opened on the verifier's behalf.

**One process is the scope — one thread of it, and one discovery window.** If the app attempts to start
another process, the launch is refused and the answer is `2`, whatever that process is. A child can
daemonize after it starts without declaring that in its launch options, so allowing it would make the
end-of-run process-group cleanup a claim the verifier cannot establish. The app sees the launch fail
with `EPERM`. A **worker thread** is also `2`: it inherits the listener handling, but a worker has no
channel back, so its listeners can be neither counted nor asked. A worker handed a replacement
environment that does not preserve the propagated `NODE_OPTIONS` is refused, because it would not load
that handling at all.

Everything else the run finds also ends it this way: a listener that bound an address other than
loopback, a listener it cannot probe, and anything the app opens **after the discovery window closes** —
a second listener appearing while the first is still being asked cannot join a set that is already being
answered from. Closing that window is a handshake: the app is asked to stop opening listeners and its
acknowledgement is what proves nothing is still in flight, so a run that never gets one reports `2`
rather than passing. An inherited `NODE_OPTIONS` is checked before anything is launched, too: Node reads
that variable ahead of the command line, so a `--require` or `--import` sitting in your environment would
run before the listener handling was in place, and the run reports `2` rather than starting the app with
less containment than it claims. Recognised flags are passed through, with the reporter first.

A pass says exactly this: **runtime traversal reached the scaffolded guard seam.** It does not say
rules were delivered, that the deployed app is wired, or that ordinary traffic is blocked. The
challenge is generated per run, so a fixed response or a reflected header cannot answer it — but the
challenge does reach the whole app process, so this establishes traversal in a cooperating app rather
than against an app written to answer for itself.

| Exit | Meaning |
|---|---|
| `0` | A request reached the scaffolded guard seam. |
| `1` | A listener answered and the seam did not — or the structural checks failed, in which case the app is not started at all. |
| `2` | It could not be established. Neither a pass nor a failure; the structural checks still stand. |

Exit `2` is the common answer for entries this deliberately will not start. It runs `node <file>` on a
file the project already has, and nothing else — no package-manager scripts, no `node_modules/.bin`, no
build, no install. So a TypeScript entry, a framework launcher (`next start`), a watcher (`nodemon`),
another runtime (`bun`), or a script wrapped in an environment shim all report unavailable with the
reason printed. To make such a project verifiable, point a `start` script at a built, directly loadable
file — the check reports which entry it used and where it came from.

Windows reports exit `2` without starting anything: the cleanup this relies on is a POSIX process
group, and a verification that can leave a server running is worse than an unanswered question.

The explicit `dev -- <command>` wrapper also runs your selected application command. `protect`, `protect --check`, `setup`, `guide`, `scan`,
`status` and `mark-build` only read and write files, and — for `scan` and `mark-build` — report the
dependency manifest they read, or only its checksum from a production build that has no API key.
One exception to "only read and write files": when `@patchstack/connect` is not in the project yet,
`setup` adds it with your package manager (`npm install --save`, `pnpm add`, `yarn add` or `bun add`),
and like any install that runs the project's install scripts. If the package manager refuses the version
that is running (pnpm 11 and later skip versions published in the last day), `setup` lets it add the newest
version it allows, and then runs that installed version's `setup` with the same arguments.

pnpm can also refuse every install in a project until someone decides whether certain packages may run
their build scripts (`ERR_PNPM_IGNORED_BUILDS`; `esbuild`, which Vite uses, is the usual one). `setup`
does not make that decision. It stops, names the packages and tells you to run `pnpm approve-builds`,
after which `setup` can be run again. pnpm writes the refused package into `pnpm-lock.yaml` but not into
`package.json`, which makes `pnpm approve-builds` fail, so `setup` puts `pnpm-lock.yaml` back as it was
before it stops.

## Configuration

Precedence (highest wins):

1. CLI flag (`--site-uuid`, `--endpoint`, `--claim-token`)
2. Environment variable
3. `.patchstackrc.local.json` in the current directory (the credential)
4. `.patchstackrc.json` in the current directory

Environment variables:

- `PATCHSTACK_SITE_UUID` — the site UUID from your Patchstack dashboard
- `PATCHSTACK_ENDPOINT` — override the API endpoint (default `https://api.patchstack.com/monitor/pulse/manifest`). The widget tag Connect writes then names that endpoint's origin in `data-api-base`
- `PATCHSTACK_PULSE_RULES_URL` — override where the running guard fetches its rules: the **base** of the rules service (default `https://api.patchstack.com/monitor/pulse`), not a full rules URL. The guard appends `/rules/<site UUID>`, so a local test server set as `http://127.0.0.1:9911/monitor/pulse` is asked for `/monitor/pulse/rules/<site UUID>`. HTTPS, or HTTP on a loopback address, with no query or fragment
- `PATCHSTACK_TIMEOUT_MS` — request timeout in milliseconds (default `30000`)
- `PATCHSTACK_ENVIRONMENT` — manifest label: `production`, `sandbox` or `local`. Unset, the label comes from the build platform's own variables. Where the platform names the tier (Vercel, Netlify, Render, Railway, Spacefast, GitLab CI), production reports `production` and a preview `sandbox`. Vercel reads `VERCEL_TARGET_ENV` before `VERCEL_ENV`; custom targets report `sandbox`. Netlify Preview Servers report `sandbox`; Netlify Dev reports `local`, even with production settings. Vercel or Netlify with a platform marker but no tier reports `local`, without falling back to a CI branch or hosted builder. Where it names only the branch (Cloudflare Pages and Workers Builds, Coolify, AWS Amplify, GitHub Actions, GitLab CI without a tier), a branch named `main`, `master`, `production`, `prod`, `release` or `live` reports `production` and any other branch or a pull request `sandbox`. A Replit Deployment reports `production`, the Replit workspace `sandbox`. Failing all of that, a project a hosted builder generated and builds for itself (Lovable, Replit) reports `production`, because on those platforms the edit preview is a dev server and a build only happens when the owner publishes. Anything else — a developer machine, a CI runner this does not know (`CI=true` alone), a platform this does not know — reports `local`
- `PATCHSTACK_CLAIM_TOKEN` — connect the site straight to your account (see *Connecting straight to your account*)

Two files, because one value is public and the other is not.

`.patchstackrc.json` — commit it:

```json
{
  "siteUuid": "550e8400-e29b-41d4-a716-446655440000",
  "widget": true
}
```

`.patchstackrc.local.json` — the credential. `scan` writes it owner-only and adds it to your `.gitignore` and `.vercelignore` (the Vercel CLI uploads the project folder and does not read `.gitignore`), and says so if it could not:

```json
{
  "apiKey": "…"
}
```

`"widget"` is optional. `scan` treats a missing value as `true`; `setup` writes `false` for a new project unless run with `--widget`. `false` stops Connect from adding the Patchstack Connector tag (see *The Patchstack Connector*).

`"repairGuard"` is optional. `false` stops install and build scripts from putting back a guard the app has lost (see *A guard the app has lost is put back*).

Connect also keeps two fields there itself. `"claimUrl"` is the link that connects the site to your Patchstack account, saved when the site is created so it is not lost with the terminal output. Once `scan`, `status` or `claim` sees the site connected, the link is removed and `"claimed": true` takes its place, which is how `guide` knows without asking Patchstack.

**You do not write `apiKey` yourself.** The first `scan` provisions the site and Connect saves it, so setup needs no manual step.

The site UUID identifies the site and is **not** a secret — the Patchstack Connector ships the same UUID in client-side HTML.

`apiKey` **is** a secret. One credential authenticates both paths: Patchstack for JavaScript ingest (manifest, attack-surface map, package removal), where it is exchanged for a short-lived token rather than sent directly, and block-log reporting. Keep it out of the widget tag, client bundles and public env vars (`NEXT_PUBLIC_*`), and out of the committed config — `.patchstackrc.local.json` is git-ignored for that reason. For deploys, prefer `PATCHSTACK_API_KEY` in the platform's secret store.

If it is ever lost, `npx @patchstack/connect login` recovers it — approval happens in the dashboard and rotates the credential.

The credential's file is never committed, so CI needs `PATCHSTACK_API_KEY` in the environment (and `PATCHSTACK_SITE_UUID` too where `.patchstackrc.json` is also absent). A production build that has the site UUID but no key — a hosted builder's publish, typically — reports only that the build ran: it POSTs the manifest checksum to `monitor/pulse/build/<uuid>` without a credential and without the package list or map, and Patchstack records it against the package list it last received with a key. Without a key, nothing else is sent to an existing site. Every CLI request names its command and trigger in `X-Patchstack-Command` and `X-Patchstack-Trigger` headers (names only), and the coding agent running it, when one is recognised, in `X-Patchstack-Agent` (`claude`, `codex`, `cursor` and so on), and the claim-page check says whether the run holds a key (`X-Patchstack-Key: present|none`, never the key). A command that sent nothing else the site's activity records POSTs `monitor/pulse/run/<uuid>` once as it finishes, keyless, with those headers and only its exit code. Precedence is CLI flag → env var → `.patchstackrc.local.json` → `.patchstackrc.json`.

A `pulseAuth` field is still read if present, and `PATCHSTACK_PULSE_AUTH` still overrides, for deployments that authenticate Patchstack for JavaScript ingest with a different credential from block-logs. Neither is written by default, and neither is needed when the two share one.

### Connecting straight to your account

The dashboard's "Connect website" prompt carries a **claim token**. Pass it to the first `setup` (or `scan`) and the site it provisions is created in your account, so there is nothing left to connect: `setup` ends on the link to the site in your dashboard instead:

```bash
npx @patchstack/connect setup --claim-token <token>
# or: PATCHSTACK_CLAIM_TOKEN=<token> npx @patchstack/connect setup
```

The token names your account, not the project: it is never written to `.patchstackrc.json` or the credential file, it is sent to Patchstack as a request header rather than in the manifest body, and it stops working within a day. A token that has expired (or one Patchstack does not recognise) leaves the site exactly as a scan without one would — unconnected, with the dashboard link printed — and `scan` says so. Re-running `setup` with the same token against a site already in your account is a no-op that says the site is already connected; a site that belongs to a different account is left alone.

### Sandbox and production manifests

Every `scan` sends an environment label with its dependency manifest. When nothing sets one, the label comes from the build platform's own variables. Platforms that name the tier answer directly: Vercel's `VERCEL_TARGET_ENV` (falling back to `VERCEL_ENV`), Netlify's `CONTEXT`, Render's pull-request flag, Railway's environment name, Spacefast's `SPACEFAST_BUILD_TARGET`, GitLab's `CI_ENVIRONMENT_TIER`. Production reports `production`; a preview those platforms name as such reports `sandbox`. Platforms that name only the branch — Cloudflare Pages and Workers Builds, Coolify, AWS Amplify, GitHub Actions, GitLab CI without a tier — are decided by the branch name: `main`, `master`, `production`, `prod`, `release` and `live` report `production`, any other branch reports `sandbox`, and a pull-request build reports `sandbox` whatever the branch. That is an assumption about naming, so the line `scan` prints says the decision rests on the branch name; set `PATCHSTACK_ENVIRONMENT` where the live branch is called something else. A Replit Deployment reports `production` and the Replit workspace `sandbox`. Where no platform answers, the project itself gets the last word: one a hosted builder generated and builds for itself — Lovable, Replit — reports `production`, because the edit preview there is a dev server, so a build running at all is the owner publishing. Everything else reports `local` — a developer's machine, a CI runner this does not know (`CI=true` alone proves automation, not deployment), and a platform whose build environment carries no such signal. A local manifest is inventory — it tells Patchstack what the app is built from — and never counts as contact with a live site, so an app that has only been set up on a laptop shows in the dashboard as **Configured locally**, not as connected or deployed. The label also decides whether `mark-build` stamps the live-site marker, so a deployment that reads `local` ships its pages without one: set `PATCHSTACK_ENVIRONMENT=production` where builds run on a platform this list does not know. Sandboxed builders should set `PATCHSTACK_ENVIRONMENT=sandbox` in the sandbox process only. Patchstack stores and deduplicates manifests per environment, so an iterative workspace scan does not replace the last production manifest.

The environment is re-evaluated on every scan and `mark-build` run; setup does not persist an inferred tier. Hosting signals take precedence over CI branch guesses and hosted-builder dependencies. A Vercel or Netlify marker without its tier stays `local`; `scan --verbose` explains the missing signal. Vercel's target variable also works without the separate `VERCEL` marker, and custom targets report `sandbox`. Netlify's `NETLIFY_PREVIEW_SERVER=true` reports `sandbox` even if `CONTEXT` says production. Outside a hosted Preview Server, `NETLIFY_DEV=true` reports `local` even when Netlify Dev loads production settings. See the [Vercel system variables](https://vercel.com/docs/environment-variables/system-environment-variables) and [Netlify build variables](https://docs.netlify.com/build/configure-builds/environment-variables/), and [Netlify Dev implementation](https://github.com/netlify/cli/blob/main/src/commands/dev/dev.ts).

For Heroku, Fly.io, DigitalOcean App Platform or Droplets, set the tier explicitly in the environment of the process that builds the app:

| Deployment | Build setting |
|---|---|
| Production | `PATCHSTACK_ENVIRONMENT=production` |
| Staging, preview, or sandbox | `PATCHSTACK_ENVIRONMENT=sandbox` |
| Local development | Leave unset, or set `PATCHSTACK_ENVIRONMENT=local` |

In App Platform, make the variable available at build time (`BUILD_TIME` or `RUN_AND_BUILD_TIME`); a runtime-only setting cannot label the prebuild scan or stamp built HTML. Docker builds must pass it into the build steps that run Connect. DigitalOcean's documented app URL and ID variables identify an app, not its deployment tier; `NODE_ENV=production` also does not distinguish a local optimized build from a deployment. See [DigitalOcean environment configuration](https://docs.digitalocean.com/products/app-platform/how-to/use-environment-variables/).

The same holds for any server you deploy to yourself (a VPS, a bare-metal host, your own container
platform): nothing there tells Connect which build is the production one, so a build on it reports
`local`. Set the tier in the deploy script, before the install and the build:

```bash
export PATCHSTACK_ENVIRONMENT=production
export PATCHSTACK_API_KEY=…   # from a secret store, not from the script
npm ci
npm run build
```

Set it only in the script that builds what goes live. A production label on a build that is not the one
being served leaves the dashboard waiting to see that build on the live site.

An explicit `PATCHSTACK_ENVIRONMENT` overrides `.patchstackrc.json`, and the file's `environment` overrides automatic detection. When production keeps reporting sandbox after deployment, remove a workspace-only override from the committed config and from the production build environment, then rebuild and deploy. Apply sandbox overrides only to preview processes or preview deployment settings.

Do not commit `"environment": "sandbox"` to `.patchstackrc.json` when the same files are deployed to production. If one is committed anyway, a build its platform identifies as production is still treated as production, and `scan` and `mark-build` print a warning naming the file. Scope the variable to the sandbox command/process instead:

```bash
PATCHSTACK_ENVIRONMENT=sandbox npx @patchstack/connect setup
```

The generated `prebuild` scan deliberately carries no hard-coded environment. A production build with no override reports `production` only because the platform's own variables — its tier, or its branch name — say it is one; a preview or pull request on those platforms reports `sandbox` by itself, and a hosted builder's *workspace* reports `sandbox` for anything but a build lifecycle script, and must receive `PATCHSTACK_ENVIRONMENT=sandbox` from its host only if it runs builds (the Replit workspace reports `sandbox` on its own) — its published build needs no override, because a build in such a project is the publish step. Runtime protection itself is not environment-specific: `PATCHSTACK_ENVIRONMENT` labels manifests only. Use `PATCHSTACK_MODE=dry-run` when protection should observe rather than block.

During a build, the `prebuild` scan removes any previous map stamp and records the checksum of the package list being built as `_patchstack.manifest_checksum` in the guard's rules file; the deployed guard sends it when it reports the deployment live, so Patchstack knows which build is serving. A later `map --upload` in the same pre-bundle lifecycle hashes the map's policy content (excluding analyser timing and memory observations) and records that identity in the guard's existing rules file. The guard presents it on the rules request it already makes, and sends it as `build_id` in its live report (only when it is a well-formed identity), so Patchstack can tie the uploaded map to the build serving traffic; only an explicit Patchstack confirmation naming the same map lets a rule scoped to one of your app's parameter names block. A build with no confirmed identity still enforces every ordinary rule — only scoped rules drop to detect-only, with the reason reported. Outside a pre-bundle hook, `map --upload` changes no file and sends no identity. In any project whose guard has a rules file, unless `.patchstackrc.json` sets `"bundleRules": false`, a `scan` that holds the key also uploads the map, writes its identity and the site's current rules into the guard's rules file (keeping the starter signatures, only when something changed), so a keyless build of the same source — a hosted builder's publish, or any deploy without the key — ships those rules and is recognised. The same runs store a read-only rules credential in that file (`_patchstack.rules_reader`, from `monitor/pulse/rules-reader/<uuid>`), with which the published app fetches live rules and reports detections — it can read this site's rules and report detections for this site, and nothing else. Detections reported on it are stored **unverified** (set `PATCHSTACK_API_KEY` in the deployment to report as verified). See "Which build a rule belongs to" in `AGENT-INSTALL.md`.

The live report is `POST monitor/pulse/live/<uuid>` with `{"origin", "checksum"?, "build_id"?}`. The guard keeps sending it, from a later request, until the service says it stored it, and sends it again once that acknowledgement is 24 hours old. What the guard reads from the answer:

| Answer | Guard |
| --- | --- |
| 2xx `{"build_id": "<the build_id it sent>"}` (compared lower-case) | Done for that origin for 24 hours. |
| 2xx `{"build_id": null, "retry": true}`; any 2xx with `"retry": true`; 2xx whose `build_id` is null, malformed or another build's | Not stored: send again later. |
| 2xx with no body, a body that is not a JSON object, or an object with neither `build_id` nor `retry` (such as `{"status": "ignored"}`) | A service from before this contract, or a report the service chose not to store: done for 24 hours. |
| Any other status (such as `503`), a network error, or no answer within 1.5 seconds | Send again later. |

A guard that sent no `build_id` is done on any 2xx without `"retry": true`. "Later" means the first request for that origin after its cooldown, which starts at one minute and doubles with each unacknowledged report, up to thirty minutes. Each origin gets at most 12 reports in a row without an acknowledgement; after the twelfth it rests for 24 hours and then starts again with a fresh 12. Once an origin is acknowledged, the first request for it after 24 hours sends the report again, so a long-running deployment renews what the service stored instead of reporting once for the life of the process. That refresh uses the same cooldowns and budget, and each acknowledgement restarts the 24 hours. The process tracks at most 16 origins and sends at most one report a minute across all of them. It sets no timer, so neither retrying nor refreshing adds a request of its own or keeps the process alive, and a process with no traffic sends nothing. The budget is per origin because the origin comes from request headers: a host the service will not verify cannot use up the real one's reports. Such a host can still take the one-a-minute slot when the real origin's refresh falls due, which delays that refresh by minutes; it costs at most 12 reports per host every 27½ hours or so, about 160 a day for 15 hosts. Tracked origins are not evicted, so hosts a client chooses cannot push out the real origin once it is tracked; the other side of that is that 16 such hosts arriving before the real origin's first request keep it from being reported until the process restarts.

### `scan` as a build hook

`setup` wires `scan` into `postinstall`, npm's `dependencies` and `prebuild`, or an explicit `build` chain for Yarn, pnpm and Bun. Run from one of those, a report Patchstack cannot accept — no credential in the build environment, a rejected credential, a site that no longer exists, an outage — is printed on stderr and `scan` exits 0, so the install or build it is attached to carries on. Patchstack keeps the last manifest it accepted for the site until a scan that can report. Run directly (`npx @patchstack/connect scan`), the same failure exits 1.

A deploy never has `.patchstackrc.local.json`, so the usual cause is a missing `PATCHSTACK_API_KEY` in the platform's environment (see *Configuration*). The hook is recognised through `npm_lifecycle_event`, which npm, pnpm, Yarn and `bun run` set to the running script's name. `bun install` does not set it; a script it runs is recognised by Bun's user agent instead, so a `postinstall` scan under Bun does not fail the install either.

## Production virtual-patch demo

The `node-serialize` scenario demonstrates dependency detection and a live, version-scoped virtual patch against a throwaway Express application. Connect/provision the project first, deliberately add the known-vulnerable package, then run:

```bash
npm install --save-exact node-serialize@0.0.4
npx @patchstack/connect demo node-serialize
```

The demo command does not install the vulnerable package. It verifies the exact version in the lockfile, posts the production npm manifest to the configured site, polls the corresponding Patchstack for JavaScript rules endpoint for rule `18843`, runs the normal `protect` installer, checks that the guard is wired, and prints one exploit request plus one benign control request. It never starts or restarts the application and never sends either test request itself.

For a read-only walkthrough that can be run before or during the demo, use:

```bash
npx @patchstack/connect demo-guide node-serialize
```

The guide inspects the Host-created site configuration and lockfile, explains that no deployment is required, shows the complete prepare → run → restart → prove → clean-up sequence, and ends with the next exact command for the project's current state. Pass the same `--url` option when the test endpoint differs from the default.

Use `--url http://localhost:PORT/api/tasks` when the app does not use the default `http://localhost:3000/api/tasks`. Remove the deliberately vulnerable dependency after the walkthrough.

## The Patchstack Connector

The Patchstack Connector is a floating control whose form follows the site's claim state: a "Connect this website" panel while the site is unclaimed, then your vulnerability overview in the pre-production version of your app. Visitors to your live site do not see it. Connect manages its install so the UUID never has to be copied by hand:

- **`scan`** (after a successful post) adds this managed tag to the first root HTML shell it finds — `index.html`, `public/index.html`, or `src/app.html` (in an Eleventy project, the layout the home page names, or the only template with a `</body>`) — immediately before `</body>`:

  ```html
  <script src="https://cdn.patchstack.com/patchstack-widget.js" data-site-uuid="<SITE_UUID>" defer data-patchstack-connect-widget="true"></script>
  ```

- **`scan`** installs the widget tag into a plain HTML shell, and — where there is none — into a JSX root (`src/routes/__root.tsx`, `app/layout.tsx`, …) or an Astro layout (`src/layouts/Layout.astro`, `Base.astro`, or the first layout that closes `</body>`), just before `</body>`. The same tag serves both: JSX reads `defer` as a boolean attribute and passes `data-*` through. A server-rendered app has no HTML shell at all, so without this its published site carries no widget and Patchstack never hears from the live page.
- **`scan`** also adds the production marker when the root shell is JSX rather than HTML (`src/routes/__root.tsx`, `app/layout.tsx`, …), above the widget tag and guarded by the framework's production expression. A server-rendered app emits no built HTML for `mark-build` to stamp, so without it the widget reads the published site as build mode and shows the claim flow to visitors instead of the report form.

  Re-runs update the tag in place (the `data-patchstack-connect-widget` attribute marks it as managed by Connect); a pre-existing manual widget tag is left untouched. `--dry-run` never edits anything; a failed post still skips the widget tag (it needs the site UUID) but the production marker may already have been written, since it runs before the post. Projects whose root layout is code that Connect does not edit (Nuxt, …) get the exact snippet and target file printed instead — `guide` shows framework-specific placement.

- **`mark-build`** ensures the same tag in built HTML output, covering builds whose source shell Connect couldn't edit, and stamps `window.__PATCHSTACK_PROD__` so the widget hides the claim/login UI on the published site (owners reach it by appending `#patchstack` to the live URL). It then reports what it did — `stamped`, `withheld`, `no-pages` for a server-rendered build, or `no-output` — alongside the same manifest `scan` sent before the bundler ran, so the dashboard can say why a published app is or is not reporting its build. That report is the second half of one build, not a second build: Patchstack keeps one copy of the manifest and reads the two together. It is sent only for a site that is already registered, and never carries the site's address or name, which `mark-build` does not resolve. The marker says the page is the live site, so **only a production build carries it**: the environment is read the same way `scan` reads it (the build platform's own tier or branch name, then the hosted builder the project belongs to), and a local or preview build gets the widget tag, no production marker, and any marker an earlier build left behind removed — including an inline script that only sets `window.__PATCHSTACK_PROD__` and was added by hand. A `sandbox` build gets `window.__PATCHSTACK_ENV__="sandbox"` in its place, so the widget shows the owner's panel on a preview host it cannot recognise by name. Publishing a static build by hand from your machine is the case that needs `--production` (or `PATCHSTACK_ENVIRONMENT=production`), because nothing in that environment can say the build is a deployment.

- **Turning the widget off:** run `npx @patchstack/connect widget --remove`, or set `"widget": false` in `.patchstackrc.json`. Only the widget tag stops; the production marker stays, because Patchstack needs it to recognise your live build. `setup` saves `"widget": false` itself when it sets up a new project without `--widget`.

## Protect credentials on outbound redirects

When Connect follows a Fetch redirect, a change in scheme, hostname or port strips
`Authorization`, `Cookie`, `Proxy-Authorization`, `X-API-Key` and any caller-set `Host` from the next
request. Declare
any additional credential headers as part of the egress policy.

```js
import { createProtection } from '@patchstack/connect/protect';

const protection = await createProtection({
  egress: true,
  redirectSensitiveHeaders: ['X-Service-Token', 'X-Workspace-Key'],
});
```

Connect combines the configured names across active guards before the first request. Use the same
Connect version throughout a process with more than one guard: if an earlier Connect version installed
the Fetch guard first, the configured names and the Host drop are not applied, and the guard warns
once when names are configured. The setting
also needs `egress: true`; without it the guard warns once and the setting has no effect. The initial request
and same-origin redirects retain their headers. Once stripped, credentials stay out of
later hops in that chain. This applies when the Fetch guard follows the redirect.

Clients built on `node:http` that follow redirects themselves from their response listener, at once or
after an `await` or a timer it sets (node-fetch 2, follow-redirects and so axios, needle, superagent, got)
are covered too, with the guard on `node:http`. Before Node 24, which keeps no async context for free, a
request made after an `await` or a timer is taken as the redirect followed when it goes to the URL the
`Location` names (its fragment aside) within two seconds, wherever it is made. got takes `Authorization` and `Cookie` off another host
itself; other credential headers (`X-API-Key` and the names configured) are taken off by the guard. A
client that follows a redirect from anywhere else is not covered. The `undici` package's `fetch`
and redirect handler (`maxRedirections`, the redirect interceptor), and a `fetch` saved before the guard
wrapped the global one, follow a redirect inside undici: the guard reads those requests on undici's
diagnostics channels (undici 5.x to 8.x, and Node's own) and takes the same credentials off a request
undici's redirect handler makes as it reads the redirect's end. A request fetch's redirect step makes,
which it tells by the step's function name, has every credential header taken off, on a redirect to the
same origin too: no diagnostics channel says which redirect fetch follows. A bundle that renames undici's
functions (minified without esbuild's `keepNames` or terser's `keep_fnames`) is not covered for fetch:
there nothing else tells fetch's redirect step from the application's own request after
`redirect: 'manual'`, which the guard must leave alone. Keep the names, or leave `undici` out of the
bundle. Node's own `fetch` is covered either way. A
request the application makes itself, after `redirect: 'manual'` say, is left as it is. The Location is read as each client's parser reads it, the WHATWG URL parser and the legacy
`url.resolve` alike (`HTTP:host/x`, with no slashes, is another host to the second), and where it cannot be
read, any request made in the listeners is judged by where it goes. A redirect answer is any 3xx with a Location: follow-redirects, and so axios, follows them all, 304 included, and undici follows every one but 304. While a redirect answer to a request that carried a credential is handed to the
client's listeners, the first request they make, at once or later from what they run, to the Location's origin that sends one of those
credential headers again is the redirect followed, whether the header is given in the request's options
or set on it with `setHeader`, `setHeaders` or `appendHeader` before it is sent. A credential is taken
off by name, whatever its value; a cookie by its own name. There:
- Nothing an earlier request sent goes from https to http.
- `Authorization` and configured headers leave unless the request goes to the same origin: the same
  scheme, host and port. The same host moved from http to https, or on another port, is another origin,
  as for Fetch.
- A cookie leaves unless the request goes to the same host, on any port. The `Cookie` header is read
  pair by pair: a pair is taken off when an earlier request of the chain sent a cookie of that name
  (compared exactly) to a host it may not follow from, whatever its value now. A pair with any other
  name, one a cookie jar holds for the new host, stays, on a move from https to http too. A `Cookie`
  left with no pair is not sent.
- No credential goes to another host, a host under the first one's included: a subdomain may be another
  tenant of a shared domain, which only the public suffix list tells apart.
- `Proxy-Authorization` is the proxy's: it stays while the next request goes through the same proxy.
- A credential taken off stays off for the rest of the chain, back at its first origin too.

A request through a forward proxy is read by the URL in its path. A request made anywhere else is never taken as the
redirect followed; a client that follows that way must apply its own credential policy. Headers Node has already written cannot be
taken off: a credential an agent adds while it builds a request whose headers are written at once (one
sent with `http.get`, one with an `Expect` header, or one with its headers given as a list) goes out as
it came. A cookie a client's jar holds for the new host is sent there unless it shares a name with a
cookie an earlier request of the chain sent that may not follow there.

Use `egressCredentialOrigins` to restrict a header on every guarded Fetch or Node HTTP request.
This also applies when an SDK issues each redirect hop as a separate guarded request.

```js
const protection = await createProtection({
  egress: true,
  egressCredentialOrigins: {
    'X-Service-Token': ['https://api.example.com'],
  },
});
```

List exact origins, including a non-default port when needed. Header names are case-insensitive.
An empty list strips that header from every guarded request. When several active guards configure
the same header, every policy for that header must permit the destination. Fetch's cross-origin
redirect stripping still applies. Connect checks the request origin and any explicit Host header
at the global Fetch and Node HTTP/HTTPS entry points it wraps. On Node HTTP, a configured
`Proxy-Authorization` is checked against the origin of the proxy the request connects to, so it
reaches a listed proxy on a forward-proxy request; every other header is checked against the destination.

Connect strips scoped headers when a Node request uses a custom agent, Unix socket or per-request
`createConnection` callback because it cannot confirm the destination. A custom Fetch dispatcher and
clients that bypass the wrapped entry points need to enforce the credential policy in their transport.

On a redirect a `node:http` client follows itself, both apply and a header either one removes is not
sent: a `Cookie` listed for one origin does not follow to the same host on another port, where the
redirect rules alone would let it go. `egressCredentialOrigins` removes a listed `Cookie` whole, the
pairs a cookie jar added included.

## Screen outbound calls

The egress guard refuses outbound calls to internal, loopback, link-local and cloud metadata addresses
(SSRF), checked after the name is resolved. It wraps the global `fetch` and, on Node, `node:http`,
`node:https` and the TCP and TLS connections those calls open.

- **On and off.** `egress: true` installs it at start with the guard's own rules. Left unset, it is
  installed while the rules Patchstack delivers live for the site carry egress rules together with the
  service's explicit opt-in, and released when they stop: a site turns it on without a restart, and an
  application without such rules runs with `fetch` and `node:http` untouched. Rules bundled with the app
  never turn it on. The first time it turns on, the guard logs one line. `egress: false` keeps it off,
  and `PATCHSTACK_EGRESS=0` keeps it off over every option, `egress: true` included. Unless it is switched
  off, the rules fetch says `X-Patchstack-Egress: 1`, so the service sends its opt-in only to a guard that
  reads it.
- **Delivered rules alone.** Turned on by the live opt-in, the guard runs the delivered egress rules
  alone, without its own rules for internal addresses. Those refuse loopback, private networks,
  link-local and metadata addresses, which a site may call on purpose: cloud credential lookups (the AWS
  SDK reads 169.254.169.254 and 169.254.170.2) and internal services. A site that wants them sets
  `egress: true` locally, with `allowHosts` for the internal hosts it does call.
- **The application itself.** A call to a port this process listens on is never refused when it goes to
  loopback (`localhost`, `127.0.0.1`, `::1`), to the address that server is bound to, to the machine's own
  addresses for a server on every interface, or to its hostname (`HOSTNAME`): Next.js proxying a rewrite
  to its own port, a route fetching another route. Loopback on any other port is refused as before, and
  credentials still come off a redirect to another origin. Where the runtime cannot list its servers (edge
  runtimes), the rules alone decide.
- **Allowlist.** `allowHosts`, and `PATCHSTACK_EGRESS_ALLOW` (comma-separated), name hosts the guard lets
  through whatever they resolve to: an internal service the application is meant to call.
- **Resolve once, and connect to what was checked.** A name can resolve to a public address when it is
  checked and to an internal one when the socket connects (DNS rebinding). The guard screens the
  resolution the connection itself uses and hands the socket the addresses it checked, for `node:http`
  calls and, through `Socket.prototype.connect`, for Node's `fetch`. A redirect is followed by the guard,
  each hop screened and pinned the same way, and credentials stripped when the origin changes.
- **Every connection.** `egressSockets: true` screens every TCP and TLS connection the process opens,
  database and cache clients included, not only those of the calls above.
- **Limits.** A connection reused from a keep-alive pool was screened when it was opened. A client with
  its own resolver is screened on what that resolver answered. A call through a forward proxy is
  screened by its destination's name and address, and the proxy resolves the name itself, so it is not
  pinned. A `fetch` a library saved before the guard was installed, and undici's own `request`, `fetch`
  and custom dispatchers, are not wrapped: their destinations are not screened, though the credentials
  on their redirects are taken off. On edge runtimes (no `node:dns`), names are checked as names,
  and an address cannot be pinned. WebSocket connections are not screened. With `egressSockets`, a
  connection that is not one of the calls above is screened on its addresses only, as
  `tcp://host:port` with method `CONNECT`. A connection the guard cannot hand its screening resolver
  (options it cannot copy) goes ahead unscreened and is reported through `onSkip` (`screen-failed`).

## Host-managed Node applications

For one Patchstack site per Node application process, provision a site and set
`PATCHSTACK_SITE_UUID` and `PATCHSTACK_API_KEY` in its server environment. Start
the app from its project directory with the preload installed as part of Connect:

```sh
node --import @patchstack/connect/register server.js
```

If the host configures startup through environment variables, add
`--import=@patchstack/connect/register` to the application's existing
`NODE_OPTIONS`. Scope it to the running application. The preload needs both
values: where either is missing it logs one line and the app starts without
Patchstack protection (the middleware below passes every request). Whitespace
around a value is ignored; a value that is set but not valid (a quoted key, say)
stops the app with an error naming it. It waits for
the initial rules lookup using Connect's startup timeout, and
refreshes rules while the app runs. It uses the existing cache and reporting.
Set `PATCHSTACK_MODE=dry-run` to observe, or `PATCHSTACK_EGRESS=1` to enable
outbound screening now (left unset, egress rules delivered live for the site with the service's opt-in turn it
on; `PATCHSTACK_EGRESS=0` keeps it off). Connect defaults to block mode for this integration.

Import `protection` from the same entry point to inspect its `synchronization`
and `coverage()` or to mount a request adapter. Preloading alone does not attach
inbound request or response protection. Keep preview and production site
identities separate when their builds are deployed independently.

For Express, the host can add one middleware mount to its app template after
the app's existing body parser and before the routes it protects:

```js
import express from 'express';
import { expressProtection } from '@patchstack/connect/register';

const app = express();
app.use(express.json());
app.use(expressProtection);
// Register app routes here.
```

The middleware screens parsed requests and outgoing responses. A parser that
rejects a request before the middleware runs handles that error itself. Use
one mount per request path and keep any body parser and webhook configuration
the app already needs. The ESM preload and the middleware import use the same
guard instance. CommonJS apps can load the same export with `await import()`
during their async startup.

Set `PATCHSTACK_PROBES=1` as well to add dormant probes: the preload then
instruments the app's dependencies as Node loads them, so probe rules for a
vulnerable package apply. Without it the preload adds request screening through
the mount only.

This route needs no command: `@patchstack/connect` in `dependencies`, the
`--import` in the start script and the mount, so an agent with file edits only
can set it up ("File edits only: a Node server started with the preload" in
AGENT-INSTALL.md). Its limits:

- the site ID and API key are the host's secrets, set in the running app's
  environment, never in a file;
- a frozen install (`npm ci`, `--frozen-lockfile`) fails until the lockfile
  lists `@patchstack/connect`, which takes a command to update;
- a server the build bundles into one file, and a Next.js app, need the CLI
  (`protect`): the preload's hooks cannot reach dependency code a bundle
  carries inside it, and a bundler that inlines `@patchstack/connect/register`
  can fail the build.

The Fastify startup pilot attaches the existing adapter without editing the app
source or copying a plugin file. On a Node runtime with synchronous module
hooks and `require(esm)`, start a Fastify 5.12.1 app that imports one installed
copy of Fastify by package name with:

```sh
node --import @patchstack/connect/register/fastify server.js
```

Use the same site environment as the base preload. The pilot supports
unbundled ESM and CommonJS entry points. For other Fastify versions, bundled
apps, or app entries that load Fastify before the hook, use the framework's
plugin integration. Activate either the preload adapter or the in-app adapter
once per app.

Set the site UUID, server API key, and `PATCHSTACK_ENVIRONMENT` in the host's
deployment configuration. Give the build step and the app process the same
`PATCHSTACK_DEPLOYMENT_FILE` path in that release's artifact directory. Run
the following once per deployment from the app's source directory after
installing its dependencies:

```sh
patchstack-connect prepare-deploy
```

The command uses the configured artifact path. An explicit `--out <file>`
overrides it. Each release should have its own artifact directory so a
replacement or rollback can start with that release's metadata. The
command requires a lockfile and reports the dependency inventory and structural
input map. It writes only the selected output file. It exits nonzero on
a failed upload and marks the selected output incomplete until both uploads
succeed. The preload refuses an incomplete file or one for a different site.
It reports the manifest checksum and the map identity (`build_id`) with live
status, and presents the map identity when fetching rules. Patchstack still needs to confirm the map before scoped
rules can block. A rollback should start the older artifact with its original
metadata. The rules service selects rules for the build presented, and the
guard only enforces a scoped rule when its build is confirmed. A scoped rule
that arrives without confirmation can only detect.
Serialize deployments for the same site to keep the latest reported map aligned
with the build you activate. For a custom Patchstack service, configure
`PATCHSTACK_ENDPOINT` for the build and the corresponding
`PATCHSTACK_PULSE_RULES_URL` for the server.

### Gate traffic on signed readiness

With the candidate process running, set `PATCHSTACK_READINESS_URL` to a route
served by that candidate and run:

```sh
patchstack-connect verify-deploy
```

The verifier reads the same deployment file and site credentials as the
preload. It polls the selected URL with signed OPTIONS requests and checks the
site, map identity, manifest checksum, and rules service's readiness verdict.
Zero applicable rules is a valid ready state. The verifier exits nonzero if the
candidate cannot prove readiness within 60 seconds. Use `--url` to select a
candidate explicitly, `--timeout <seconds>` to change the wait, or
`--require-block` when the candidate should already run in blocking mode.

Point the verifier at the candidate before sending it production traffic. A
shared live URL could reach a different replica. Check each candidate the host
will admit. The verifier checks the chosen route and the guard's loaded
metadata. Use a separate enforcement test to prove specific rule behavior.

### Admit WebSocket connections on a Node HTTP server

Use `createWebSocketAdmission` on a server that owns its HTTP/1.1 upgrade event. Pass
the application's real authorization check and hand an admitted socket to the chosen
WebSocket library. Configure that library's native message byte limit so it can apply
it during receive and reassembly.

```js
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { createWebSocketAdmission } from '@patchstack/connect/protect';

const socketServer = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
const server = createServer(handleHttp);
server.on('upgrade', createWebSocketAdmission({
  maxConnections: 256,
  maxPendingAuthorizations: 32,
  authorizationTimeoutMs: 2_000,
  async authorize(request, { signal }) {
    const session = await verifySocketSession(request, { signal });
    return session?.mayConnect === true;
  },
  accept(request, socket, head) {
    socketServer.handleUpgrade(request, socket, head, client => {
      socketServer.emit('connection', client, request);
    });
  },
}));
```

Register the guard as the only upgrade handler on the listening server. The application
owns route selection, session verification, and any allowed-origin policy. The accept
callback synchronously hands the socket and its initial bytes to the chosen transport.
For Vite 8 in middleware mode, forward accepted upgrades to the unbound HTTP server
provided through `server.ws.server`. Keep Vite's normal HMR checks enabled.

When using `protection.screenUpgrades(server)`, call it on the HTTP server the
application owns, the server the admission handler is registered on. Screening runs before every
`upgrade` listener, so a handshake the screen refuses never reaches admission and never
takes a connection or pending slot. In Vite middleware mode, Vite has no HTTP server of
its own and a Vite plugin has no `httpServer` to screen, so the application calls
`screenUpgrades` on its own server.

Limits are global to each guard, not per client: `maxConnections` and
`maxPendingAuthorizations` count every socket the guard has admitted or is
authorizing, whoever sent it. A pending slot and a connection slot are taken before
`authorize` runs, so one client opening many handshakes can fill the pending limit and
the server refuses everyone else with 503 until those authorizations settle. Enforce a
per-client cap inside `authorize`, counted until the socket closes. Do the cheap checks
first (missing credentials, a per-address or per-session count) and return `false` before
any slow lookup, so a refused handshake frees its pending slot at once. The authorizer receives an
abort signal on timeout or socket closure. Its pending slot stays reserved until the
callback settles, so it should honor the signal and enforce its own dependency
deadline. Admission ends at handoff. The WebSocket transport and application own
message processing, control frames, and connection idle policy.

## Dormant probes (experimental)

Request rules see what arrives at the server. Dormant probes let a rule look at a call inside a dependency
(a query parser's input, a template engine's filter lookup) and refuse it when it matches an advisory. A build
plugin, the Node load-time hooks or `npx @patchstack/connect probes instrument` give the functions of
your dependencies a dormant check that costs nothing measurable until a rule for that function arrives;
`protect` wires the step that fits the project. Every server-side dependency gets a check that can block
and report, on Node and edge builds alike; the packages with advisories and the framework profiles also
get sites that a patch rule can rewrite parameters and return values at. `edgeAllDependencies: false` (or
`PATCHSTACK_PROBES_EDGE_ALL_DEPENDENCIES=0`) keeps an edge build to the packages with advisories and its
framework, for the smallest bundle. Browser builds are left alone unless a plugin is given `client: true`.
Rules travel in the bundle field `probes`, separate from the rule contract, and start in
monitor mode.

On a Node HTTP server, probe rules also work where the guard was never connected or got lost: the instrumented code starts
them with the server, and a guard takes over wherever one runs. In hosted functions (Vercel, Netlify and others) that
holds for a Next.js 15.4+ app built with `withPatchstackProbes` only. Request rules still need the guard, so connect it:
`probes verify` and `protect --check` say when it is missing. Live rules need `PATCHSTACK_API_KEY` where the app
runs, or the read-only credential `setup` keeps in the guard's rules file.

```bash
npx @patchstack/connect probes instrument        # instrument node_modules on disk
npx @patchstack/connect probes restore           # put the original files back
npx @patchstack/connect probes verify [dir]      # check the built output: exits 1 where probes or the fallback rules are missing
npx @patchstack/connect probes lint rules.json   # check probe rules before delivering them
npx @patchstack/connect protect --check          # includes a section on the probes
npx @patchstack/connect protect --check --strict # and fails where a deploy starts the app without them
```

`probes verify` reads what ships (`.next`, `.vercel/output`, `.netlify/functions`, `dist`, `node_modules`,
or a container image's application folder) and changes nothing. It lists the instrumented packages, checks
that the probe self-test's canary carries a probe, and checks that each guard it finds can load its
fallback rules (a rules file beside it, or rules inlined in the bundle). It exits 1 where no dependency is
instrumented, the canary is there without a probe, or a guard's rules cannot load. An unbundled guard that
adds the probes at load time is named instead of failing, since its files carry none on disk; `--runtime`
confirms it. Run it as the last
build step; `--runtime` also starts the app (where it can, as `protect --check --runtime` does), and then its `probe self-test` line decides: only `working`
passes, whatever the files carry on disk. Zipped functions (`.netlify/functions/*.zip`) are read inside. A generated guard
that no file imports fails; a folder with no dependency code (a `tsc` output), or a start bundle with no
notes to read and no probes, gets a `?` line and exits 2 (could not be established). Under
a Bun or Deno start command only probes on disk count, since Node's load-time hooks do not run there.
It checks the folder it runs in, so in a multi-stage image it belongs in the final stage. In a Dockerfile, after
the final install and the instrument step:

```dockerfile
RUN npx --offline @patchstack/connect probes verify
```

Supabase functions (`supabase/functions/*`) run on the Supabase Edge Runtime from their own imports:
neither dormant probes nor the request guard reach them, and `protect` and `protect --check` name each one.

With a site credential, the build plugins and `probes instrument` ask the Patchstack API which of the
app's locked package versions have advisories, sending only the names and exact versions of packages the
lockfile records as installed from the public npm registry (never workspace, local, git or
private-registry packages), and give those packages the full probe tier on top of the list bundled with
the release. The
answer is cached in `node_modules/.cache/patchstack/`; any failure keeps the bundled list and never fails
the build. `advisoryLookup: false`, `--no-advisory-lookup` or `PATCHSTACK_PROBES_ADVISORY_LOOKUP=0` keep to
the bundled list and send nothing (see [docs/dormant-probes.md](https://github.com/patchstack/connect/blob/main/docs/dormant-probes.md)).

`PATCHSTACK_PROBES=off` switches everything off; `--remove-probes` on `protect` undoes the wiring and
restores the files. A block throws only inside a request, where the guard answers it with 403; outside one
it is reported. Each rule has a CPU budget per request, and a rule that does not block pauses when it uses
too much. The service can switch every probe rule off at once (`probes_off`).

The cost on Node 22: while at least one probe rule that can block is active, the guard keeps a request
context (`AsyncLocalStorage`) so that a block is thrown only where the request's handler can answer it with
403 (`scope: "request"`, the default, and the setting to keep). On Node 22 that context adds about 50 ns to
every `await` inside a request, roughly three times the cost of a bare `await`; a handler that does real
work between its awaits sees much less. The cost lasts exactly as long as the rule: when the last blocking
rule is withdrawn the context switches off and the cost is gone. With no blocking rule there is no cost,
and Node 24 shows none either way:

<!-- als:start -->
| Node | no probe rule | a blocking rule active | after it is withdrawn |
|---|---:|---:|---:|
| 22.12.0 | 14.6 ms | 46.2 ms | 14.6 ms |
| 22.22.1 | 14.8 ms | 46.4 ms | 14.7 ms |
| 24.21.0 | 14.8 ms | 16.2 ms | 15.2 ms |

300 requests of 2,000 `await`s each, median of 7, darwin/arm64. With every probe dormant, real workloads run
within about 3% of the uninstrumented build on Node 22 and 24; a probe that is on adds about 15 ns per call in
its own function. A Node server bundle grows about 8% gzip (Express, yaml, ws, semver, qs) and 7% (React SSR).
<!-- als:end -->

How it works, the rule format, the limits and the full benchmarks: [docs/dormant-probes.md](https://github.com/patchstack/connect/blob/main/docs/dormant-probes.md).

## Programmatic API

```ts
import { scanAndReport } from '@patchstack/connect';

const result = await scanAndReport();
console.log(result.response.stored ? 'Reported' : 'Unchanged');
```

Lower-level pieces are also exported: `scanLockfile`, `buildWirePayload`, `postManifest`, `resolveConfig`.

### Path-only rule matching

Rule contract 2.12 adds `server.REQUEST_PATH`: the path is separated from the query and fragment
**before one percent-decoding pass**. Encoded `?` and `#` remain path data. Unlike `server.REQUEST_URI`,
this source does not apply iterative decoding, HTML decoding, comment stripping, whitespace changes,
or dot-segment normalization. Invalid percent encoding and unsupported request-target forms yield no
value. Additional decoding requires an explicit rule mutation justified by the application's behavior.

The Node adapter preserves the original request target; Fetch-based runtimes expose only the URL
provided by their platform, so earlier URL canonicalization cannot be reversed. `when.path` and
existing URI rules are unchanged. For path-sensitive signatures, match the route prefix and payload
together against `server.REQUEST_PATH`.

Authenticated rules requests advertise `X-Patchstack-Request-Path: 1`. The rules service must withhold
rules using this source from clients without that capability, and vary its response and ETag by the
resulting bundle. Update the rules service before distributing rules that require the new source.

### Rules that rewrite response bodies

Rule contract 2.13 adds the response-only source `response.body_framing` with value `utf8`. Use it as a
required positive condition on rules that depend on safely reframed UTF-8 output. When Connect replaces
a Fetch response body, it removes the original `Content-Length` and `Content-Encoding` so the host can
frame the replacement. Header-only changes keep the original body bytes and framing.

Authenticated rules requests advertise `X-Patchstack-Response-Body-Framing: 1`.

### Compressed request bodies

The adapters that read the request stream themselves (`node()` and the Fetch adapters `fetch()` and
`fetchGuard()`) decode a body sent under `Content-Encoding` before rules match, so rules see the same
text a body parser such as Express's `express.json()` hands the application. They decode `gzip`
(and `x-gzip`), `deflate`, `br`, and `zstd` where the running Node has it, including up to three codings
applied one over another. The Fetch adapters also screen the body as received, since a Fetch handler
reads the bytes as they were sent. On Node this uses `node:zlib`; the edge
build uses `DecompressionStream`, which decodes the formats that runtime supports. `express()`, and
`node()` registered after a body parser, screen the body the parser already decoded.

The body byte limit (`maxBodyBytes`, 1 MiB by default) counts decoded bytes. Decoding also stops once
output passes 64 KiB and exceeds 200 bytes for each byte received. In every case the text decoded so
far is still screened, and the limit reached is reported through `onSkip` and `coverage()`:

| Reason | Meaning |
| --- | --- |
| `body-cap` | the decoded body reached the byte limit |
| `decode-ratio` | the decoded body reached the compression-ratio limit |
| `encoded-body` | a coding this runtime cannot decode, or more than three; the bytes as received are screened |
| `decode-failed` | the body is not valid in its declared coding; what decoded, or else the bytes as received, is screened |

`node()` does not hand any of these bodies on as `req.body`, as with a body over the byte limit. The rules service must
withhold rules that name `response.body_framing` from clients without this capability and vary its
response and ETag accordingly.

`node()` and `createNodeMiddleware()` screen the body in its declared charset, as Express's parsers read it: a
`charset` parameter on the Content-Type (`utf-16le`, `utf-16be`, `utf-16`, `utf-32`, `iso-8859-1`, `windows-1252` and
the other single-byte charsets), and the charset of each multipart part. The body is screened as UTF-8 as well. A body
in a charset the guard does not read (`utf-7`; the multi-byte East Asian charsets Shift_JIS, GBK, Big5, EUC-KR and
EUC-JP; or a name it does not know) is reported as a `body-charset` skip, and in block mode answered with 415 rather than
passed on unscreened. A Shift_JIS, GBK, Big5, EUC-KR or EUC-JP body therefore gets 415 in block mode.

The Fetch adapters (`fetch()`, `fetchGuard()`, and the Next.js middleware, proxy and route wrappers) screen the body in
its declared charset as well as in UTF-8, read the same way: Next.js's Pages Router API routes parse a body in the
charset it declares, while `request.text()`, `request.json()` and `request.formData()` read UTF-8. A body in a charset
the guard does not read is reported as a `body-charset` skip. On Next.js, a JSON, form or text body in such a charset is
also answered with 415 in block mode, whatever the path: a rewrite, a basePath or a locale prefix can send any path to
an API route, and App Router's `text()` and `json()` cannot read such a body either. An application that reads those
bytes itself, with `arrayBuffer()`, gets 415 for those charsets in block mode too. Other Fetch hosts only report the
skip.

Multipart bodies get strict multipart header parsing, on the Node and the Fetch path alike. Each part is read the way
busboy (multer, Express), `@fastify/busboy` and `request.formData()` read it, and filed under every name, filename and
charset they read it with; a part busboy reads as a file because its Content-Type is `application/octet-stream` is
filed as a file and as a field. A part whose header block those parsers could read differently is reported as a
`multipart-headers` skip, and in block mode answered with 400: a header line that does not end in CRLF or starts with
whitespace, a header name with whitespace before its colon, two `Content-Disposition` or `Content-Type` headers, a
repeated `name`, `filename` or `filename*`, or a Content-Type the parsers take different charsets from. What browsers,
curl and the common HTTP client libraries send is not affected: quoted and unquoted values, `filename*`, a `%22` or a
backslash escape in a quoted value, header names in any case, and extra part headers. A header block cut short by the
byte limit is not checked.

`node()` hands the body on in the request stream: a body parser or handler after it reads the bytes as they were sent.
A body over the byte limit is read only up to the limit, and the rest is left in the request for the next reader, so a
large upload reaches its parser whole. Only the first `maxBodyBytes` of a body are screened; the rest reaches the
application unscreened. To screen more, raise the limit where the middleware is created:
`protection.node({ maxBodyBytes })` or `createNodeMiddleware(rules, { maxBodyBytes })`. To refuse larger bodies, set the
limit in the application's own parser, such as `express.json({ limit: '1mb' })`, which answers 413.

### Key paths anywhere in a request body

Rule contract 2.14 adds the match type `deep_key` and the keyless sources `body` and `query`.

- `body` is the whole parsed request body, and `query` the whole parsed query string, as structures.
  The keyed forms give the field names away (`post.*` answers with values only). A scalar matcher on
  either fans out over every leaf, as on any structured value.
- `deep_key`'s `key` is one dot-separated path, or a list of them, of at most 8 segments. It matches
  when the value contains the path at any depth. Consecutive segments match across nesting levels and
  inside one field name written in bracket or dot notation. So `constructor.prototype` matches
  `{"constructor":{"prototype":{}}}`, a form field `a[constructor][prototype][x]`, and a key
  `a.constructor.prototype`. It does not match a field named `constructor` that holds a string or an
  object without a `prototype`. Names are compared exactly. Only own keys count: a key reached through
  a prototype is never a match. Keys and array elements are read as own data properties, so no getter,
  `toJSON` or inherited method runs. JSON escapes are decoded before the key exists,
  so `"__proto__"` matches like `"__proto__"`. A string value has no keys; add `json_decode` to read
  a JSON field.
- Inside a bracket segment, quotes and backslashes are dropped before the comparison, as a path parser
  that unquotes them reads the name: `a["__proto__"]` and `a['constructor']['prototype']` match.
- `body` also carries the field names of uploaded file parts, and `query` the field names of the query
  string as sent, read by a flat parser. A host parser can file uploads apart from the body, or leave
  prototype keys out of its query object while another parser in the same app still reads them. These
  names hold no values, so a scalar matcher on `body` or `query` sees nothing extra.
- The search is iterative and has no depth bound. It reads up to 4,000,000 containers and keys, more than
  any body under the 1 MiB adapter cap holds. Past that (a larger body from a host parser, or a shared or
  cyclic object a host built), the value's key names are scanned instead, each shared node once: a path
  matches if each of its segments appears in some key name. The scan reads the value the same way and
  is never narrower than the search. With a nested `match`, a key name alone is never a match: the scan
  tests each key as the search does and checks the value at it, reading each array it checks once. Reaching the budget is reported as the
  `container-cap` skip.
- The scan reads an array slot by slot, as the search does, when its `length` fits the scan's remaining
  bound. Past that, it reads the array's own index properties, so a sparse array costs the elements it
  holds, not its `length`. The scan has its own bound of 4,000,000 key names and elements, which reading the
  values a nested `match` checks also spends. Reaching it ends the scan and is reported as the
  `key-scan-cap` skip: the value was not read whole, or a value at a key was not checked, so no match is
  not a miss.
- `deep_key` reads key names only. A path carried as a value, such as a JSON Patch `path` or a field
  holding `__proto__.x`, needs a value matcher on that field.

`deep_key` takes exactly one of `key` or `key_regex`, and optionally `match`:

- `key_regex` is a `/pattern/flags` literal, held to the same length and repetition-safety limits as a
  `regex` match. It is tested on each key name as written and on each of its bracket or dot segments, so
  `/^\d{7,}$/` matches the index in `items[4294967294]`. `g` and `y` are ignored.
- `match` is a nested match on the value at the key, such as `in_array`, `equals`, `regex` or
  `more_than`. The contract lists the allowed types in `nested_match_types`. Structural and whole-request
  matchers are refused. The nested match runs on a scalar value and on every scalar inside arrays the
  value holds, because a property-key coercion reads `["__proto__"]` as `"__proto__"`. It does not
  match an object. With a path, the value is the one at the path's last segment, so the path has to end
  where the field name ends. Array positions after it are allowed, because a path-setting parser reads
  `role[0]=admin` as `role: ["admin"]`. For `key: "data.type"`, `data[type]=__proto__` and
  `data[type][0]=__proto__` match, and `data[type][x]=__proto__` does not. With `key_regex`, the value
  counts when the pattern matched the whole name as written, or a segment followed only by array
  positions. A nested `regex` is compiled once per rule.
- Values the nested match reads count toward the search's budget. Past the budget, the key-name scan
  uses `key` or `key_regex` and skips `match`, so it stays wider than the search.

```json
{ "parameter": ["body", "query"], "match": { "type": "deep_key", "key_regex": "/[^A-Za-z0-9_]/" } }
```

```json
{ "parameter": "body", "match": { "type": "deep_key", "key": "type", "match": { "type": "in_array", "value": ["__proto__", "constructor", "prototype"] } } }
```

The first refuses a key name outside a column-name alphabet, for a query builder that writes keys out as
column names. The second refuses a document `type` that names a prototype member, for a store that keys a
lookup table by it.

One rule covers the prototype-pollution class in JSON, urlencoded and multipart bodies and the query
string:

```json
{
  "phase": "request",
  "action": "block",
  "rule_v2": [{ "parameter": ["body", "query"], "match": { "type": "deep_key", "key": ["__proto__", "constructor.prototype"] } }]
}
```

Authenticated rules requests advertise `X-Patchstack-Deep-Key: 1`. The rules service must withhold rules
that use `deep_key` (with any of its operands), `body` or `query` from clients without this capability, and vary its response and
ETag accordingly. A guard on an earlier contract refuses such a rule with a reported reason; it never runs
it as something else.

### The request as received

Rule contract 2.14 also adds server sources that skip normalization entirely. They are not decoded,
case-folded or whitespace-collapsed, and dot segments, backslashes and slash runs are kept as they came.

| Source | Value |
| --- | --- |
| `server.REQUEST_URI_RAW` | The request target, path and query, exactly as the application received it. |
| `server.REQUEST_TARGET_SOURCE` | `transport` when that target is the HTTP request line; `url` when it is the path and query of a URL the platform already parsed. |
| `server.RAW_HTTP_<NAME>` | Each value of the named header, verbatim. One value per occurrence where the transport keeps duplicates apart. The name is compared without case; `_` stands for `-`. |
| `server.RAW_HEADER_NAMES` | The header names as sent, one per line, in order and original letter case. Names only, never values. |

Where the bytes come from depends on the adapter:

- **Node** (`.node()`, `createNodeMiddleware`) and **Express** (`.express()`, `createMiddleware`) read
  the request line and Node's `rawHeaders`. `REQUEST_TARGET_SOURCE` is `transport`. Express's
  `originalUrl` is used, so a mounted router's rewrite of `url` does not apply.
- The scaffolded **Fastify** plugin preserves the request line, so `REQUEST_TARGET_SOURCE` is
  `transport`. It screens through the Fetch path, so headers behave as described next.
- **Fetch and edge** runtimes (`.fetch()`, `fetchGuard`, Workers, Bun, Deno, and Next.js middleware) see
  only the URL their platform built. Its parser has already resolved `.`, `..`, `%2e` and `%2e%2e` segments
  and turned `\` into `/`. Percent-escapes, slash runs and the query survive. `REQUEST_URI_RAW` answers
  with that path and query, which is what a router on the same platform reads. `REQUEST_TARGET_SOURCE` is
  `url`, and each evaluation that reads `REQUEST_URI_RAW` records the `raw-target-unavailable` skip. A host
  seam that preserved the request line (as the Fastify plugin does) makes it `transport` again. Header
  names arrive lower-cased with duplicates merged. `RAW_HTTP_<NAME>` returns the merged value, and
  `RAW_HEADER_NAMES` records the `raw-headers-unavailable` skip.
- In Next.js middleware the router runs on the Node server's request line, which middleware never sees.
  A payload that relies on dot segments or backslashes is invisible there. Require
  `server.REQUEST_TARGET_SOURCE` to equal `transport` in rules whose payload a URL parser would rewrite,
  so they cannot match on a different reading of the request.

#### Multipart part headers

Two more sources read each multipart part's headers as sent:

| Source | Value |
| --- | --- |
| `multipart.header_names` | One value per part: its header names in order, one per line. A name is the text before its line's first `:`. A line that starts with a space or tab continues the header above it. |
| `multipart.content_disposition` | Every `Content-Disposition` value, the text after the colon, verbatim. |

- Each part is read two ways, and both readings are kept. A parser that ends header lines only on CRLF
  keeps a bare CR or LF inside the line. An LF-tolerant parser ends the line there. A rule sees the reading
  the application's parser makes, so `/[\r\n]/` on `multipart.content_disposition` finds a control
  character in a field name or filename.
- A boundary counts only at the start of a line, followed by optional whitespace and a line end, or by
  `--`. The same text inside a header value, inside content, or at the start of a longer boundary is not a
  delimiter.
- Each part is also read the way the dicer-based parsers read it (`@fastify/busboy`, under
  `@fastify/multipart`, and busboy 0.x). There, a boundary at the start of a CRLF line is a delimiter
  whatever follows it, so a header written straight after the boundary, with no line end between, is the
  part's first header. A line with no colon, or with a bare CR or LF, ends that parser's header list.
- The body is split under every boundary a parser could take from the Content-Type, and the fields of
  each reading are merged. `Request.formData()` and busboy 1.x take the first `boundary` parameter whose
  name is a plain token. The dicer-based parsers drop whitespace outside quotes, so `boundary =B` is `B`,
  and read `boundary*=` as an RFC 2231 extended value: `boundary*=utf-8''B` is `B`, and `boundary*=B` is
  `=B`, with the charset decoded as `@fastify/busboy` decodes it. formidable takes the first `boundary=`
  anywhere in the value. An empty boundary (`boundary=""`) is kept, as busboy accepts it. A value filed by
  an earlier reading is not filed again. This applies to the field names `body`, `post.*` and `files.*`
  read, too. The text before the first delimiter is preamble and is not read as a part.
- A Content-Disposition folded onto a second line is unfolded for its field name and filename, as busboy
  does. The names its first line gives alone are kept as well. Every Content-Disposition header of a part
  is read, at the start of a header line and with whitespace allowed before the colon: busboy reads the
  first and `Request.formData()` the last. A part they disagree on as file or field is filed as both.
- Every part and header is read. The work is linear in the body, which the adapters already cap. A count
  cap is not used, because cheap empty parts or headers could fill it and hide the part after it.
- The record is built the first time a rule reads it. A request no rule asks about pays nothing.
- Only the adapters that read the body bytes have it: Node, Fetch and edge, and the Fastify plugin.
  Express's `.express()` reads the body a parser already produced, so a part's headers are gone. There, a
  multipart request records the `multipart-headers-unavailable` skip instead of reading as one without
  headers.

These sources are part of the raw request capability below.

Authenticated rules requests advertise `X-Patchstack-Raw-Request: 1`. The rules service must withhold rules
naming any of these sources, `multipart.*` included, from clients without this capability, and vary its response and ETag
accordingly. The raw header prefix is `RAW_HTTP_`, not `HTTP_RAW_`, so an earlier guard refuses these rules
instead of reading them as a header nobody sends.

`node --expose-gc scripts/bench-engine-capabilities.mjs` measures the per-request cost of both
capabilities on small, 1 MiB and deeply nested bodies.

### Probe rules

Rule contract 2.15 adds the probe rule schema, under `probes` in `rule-contract.json`, and changes nothing
else. Probe rules travel in the rule bundle field the schema names, apart from `firewall`; a guard on an
earlier contract ignores that field. The schema has no version of its own: it is the rule contract's.

## What gets sent

```json
{
  "ecosystem": "npm",
  "installPathsComplete": false,
  "devScope": true,
  "chainsComplete": true,
  "packages": [
    { "name": "axios",  "version": "1.6.0", "direct": true },
    { "name": "follow-redirects", "version": "1.15.6", "direct": false, "chains": [["axios"]], "chainRoots": 1 },
    { "name": "lodash", "version": "4.17.15", "direct": false, "chains": [["express-validator"]], "chainRoots": 1 },
    { "name": "lodash", "version": "4.17.21", "direct": true },
    { "name": "picomatch", "version": "2.3.1", "dev": true, "direct": false, "devChains": [["eslint", "micromatch"]], "chainRoots": 1 }
  ],
  "url": "https://your-app.example.com",
  "name": "ToDo Application",
  "trigger": "install"
}
```

That's the entire payload: the package names and versions from your lockfile, which of them depend on which, plus what your project says about the site itself — its public address and its name. No source code, no file paths, no secrets.

`direct` says whether your project (or one of its workspaces) declares the package itself, or is that workspace. For one it does not, `chains` lists the shortest routes from a package you declare down to it — `["express", "body-parser"]` for `qs` — so a vulnerability in a package you never import can be traced to the dependency of yours that brings it in. There is at most one chain per dependency of yours and three in all, none longer than ten names; `chainRoots` counts all of your dependencies that reach the package, so a larger number than the chains shown means some were left out. A chain that only a `devDependency` starts is listed under `devChains` instead. Scope belongs to the version a declaration resolves to: when one workspace declares a package for development and another declares a different version of it for production, what only the development copy brings in is still listed under `devChains`. These are package names your lockfile already lists, nothing else. `chainsComplete` says whether every package's parents were found: it is `false` for a v1 `package-lock.json`, the `node_modules` fallback, a workspace member read through the root's lockfile, a yarn v1 `workspaces` pattern other than a folder or `folder/*` (no `direct` is sent then either), and a lockfile with entries the scan could not place, and then a short or missing list means "not recorded". The chains are kept under 384 KB per report, with fewer per package for a very large app.

`"dev": true` marks a package your lockfile reaches only through `devDependencies` — build, lint and test tools a production install leaves out — so the dashboard can keep them out of what your live app is exposed to. `devScope` says whether that was decided for every package: it is read from `package-lock.json` (npm's own `dev` flag), `bun.lock` and v9 pnpm lockfiles (by walking the dependency graph) and pnpm lockfiles up to v8 (pnpm's own `dev` flag). For a yarn lockfile or the `node_modules` fallback it is `false`, and no package is marked.

A scan run in a workspace member's folder (`apps/web`, with the lockfile at the workspace root) marks packages for that member alone: a package is `dev` when the member's production dependencies do not reach it and its own or the root's `devDependencies` do, or when no member installs it for production. So a build tool the member only builds with is `dev` there even when another member ships it. Packages another member ships and this one never declares are still listed, unmarked. If the member's dependencies cannot be read with certainty from the root lockfile, `devScope` is `false`.

`trigger` says what ran the report — `install` or `build` when it runs as one of those lifecycle scripts (read from `npm_lifecycle_event`), `other` otherwise — so Patchstack can tell which step changed the package list.

The address is included so the site in your dashboard shows where it lives instead of a placeholder, and so Patchstack can check the published page still carries what was scanned. It is taken from `url` in `.patchstackrc.json` (or `PATCHSTACK_SITE_URL`) if you set one; otherwise from the one variable a host publishes to name its own production URL — `VERCEL_PROJECT_PRODUCTION_URL` on a Vercel production deployment, Netlify's `URL` in the production context, `RENDER_EXTERNAL_URL`, `RAILWAY_PUBLIC_DOMAIN` in a production environment. No other environment variable's value is read, and `url` is left out entirely when none of those says anything — a build on your own machine sends no address. An address that is not how the public reaches a website is refused: any IP address, any single-label host such as `localhost`, and the reserved suffixes (`.local`, `.internal`, `.test`, `.invalid`). If you set `url` yourself and it fails those checks, `scan` stops and says so rather than sending a different address.

The name is what the dashboard calls the site. It is taken from `name` in `.patchstackrc.json` (or `PATCHSTACK_SITE_NAME`) if you set one; otherwise from the `<title>` of the project's root `index.html`; otherwise from the `name` in `package.json`, unless that is a template placeholder such as `vite_react_shadcn_ts`. It is left out when nothing qualifies. Those two files are read only by `scan` — the commands that never post a manifest do not open them.

You can see exactly what would be sent, without sending it, by running `npx @patchstack/connect scan --dry-run`: the preview it prints is the request body itself. Patchstack only applies either field to a site that does not have one yet: it never re-points a site whose address is real, and never replaces a name set in the dashboard.

One thing travels outside that body: a claim token, when you pass one (`--claim-token` / `PATCHSTACK_CLAIM_TOKEN`), is sent as the `X-Patchstack-Claim-Token` request header so that the site is created in your account. Without one, no such header is sent.

### `scan --install-paths` (opt-in)

Pass it and each entry also carries where that version is installed:

```json
{ "name": "lodash", "version": "4.17.15", "paths": ["apps/api/node_modules/lodash"] }
```

Why you might want it: the two `lodash` entries above are not a contrived example — the same package is routinely installed twice at different versions. An advisory affecting only `4.17.15` cannot otherwise be matched to the copy your code actually loads. Node resolves an import by walking up from the importing file, so the location is what separates "you are running the vulnerable copy" from "the vulnerable copy is installed but nothing reaches it". Without it every installed version has to be treated as if the app used it — warnings about code you never call, and protection rules pinned to routes that run the safe copy.

These are repo-relative locations built from `node_modules` segments, plus a workspace directory name when a workspace pins its own copy. They come from the lockfile's own keys or from the `node_modules` walk — **never from your source tree**. No path to a file you wrote is sent by either form of `scan`.

`installPathsComplete` says whether the set is total. It is `false` without the flag, and `false` with it whenever the source cannot supply locations — a `yarn.lock` is flat because hoisting is decided at install time, and a v1 `package-lock.json` records the dependency graph rather than the installed tree. Whenever it is `false`, a missing `paths` means **"not recorded"**, never "not installed there". (The `map` command reads source files locally to report your attack surface; it transmits nothing unless you pass `--upload`, which sends that structural description — route paths, parameter names, the dependency behind each sink, and file/line locations, never file contents — to your own site's endpoint so rules can be pinned to your real parameter names. During a pre-bundle hook it also sends a digest of that exact map and records the same value in the guard's rules file; see "Which build a rule belongs to" in `AGENT-INSTALL.md`. Each upload also carries, as request headers, the package-list checksum `scan` reports for the same lockfile and the time the map was made, so Patchstack can tell a map of the current build from an older one.) Duplicate names with different versions are preserved so transitive vulnerabilities aren't missed. (`mark-build` separately stamps built HTML with a stack descriptor that may include hosting-related env variable *names* — e.g. `VERCEL` — never their values.)

## Supported lockfiles

- ✅ `package-lock.json` (npm v6 / v2 / v3) — parsed directly
- ✅ `pnpm-lock.yaml` (pnpm v5 / v6 / v7 / v8 / v9) — parsed directly
- ✅ `yarn.lock` (yarn classic v1 and yarn berry v2+) — parsed directly
- ✅ `bun.lockb` (binary) — package list resolved by walking `node_modules/`
- ✅ `bun.lock` (text) — same fallback; direct parsing coming

If both a Bun lockfile and `node_modules/` are present, Connect walks `node_modules/` to enumerate the installed packages. Run `bun install` (or `npm install`) before scanning so the directory is populated.

### Stale lockfiles

Every scanned source is validated against `package.json`: if the chosen lockfile is missing dependencies that `package.json` declares, it is treated as a fossil (e.g. a `package-lock.json` created by a one-off `npm install` in a bun-managed project) and Connect falls through to the next source — ultimately walking `node_modules/`, the installed truth — and prints a warning naming the stale file. Delete the stale lockfile to silence the warning. Without this, the manifest and the build fingerprint would silently freeze while the real dependency set drifts.

## Development

```bash
npm ci
npm run typecheck
npm run build      # before the tests: several only run once dist/ exists, and skip silently without it
npm test
```

`CONTRIBUTING.md` covers the rest — the Node versions this needs, the packaging checks, and what to run before opening a pull request. Changing onboarding, the install prompt or the setup guide? Read `MAINTAINING.md` first.

## Release process

Pull requests run typecheck, tests, build, package verification, and a production dependency audit in GitHub Actions.

Releases are cut by the `Release` workflow, which works out the next version, tags it, and hands off to `Publish`:

```bash
gh workflow run Release -f bump=patch   # or: minor, major
```

The git tag is the source of truth for the published version. `Publish` reads the version out of the tag, writes it into `package.json` in CI, then builds and publishes to npm with provenance — so you do **not** bump `package.json` before releasing. After publishing it opens a pull request bringing the committed manifest up to the version that just went out; merge that.

`RELEASING.md` has the details: how to pick the bump (a compatibility break on a `0.x` version needs at least a minor), the manual fallback, and the npm trusted-publishing configuration.

## License

MIT
