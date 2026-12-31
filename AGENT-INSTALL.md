# Patchstack Connect — setup reference

This versioned reference ships inside `@patchstack/connect` and documents each setup command and its project changes. The quick start below covers the usual JS/Node app; everything after it is reference.

## Quick start

**Requires Node.js 22.12 or later.** On an older Node.js, npm installs the package with only an `EBADENGINE` warning, and the CLI then stops with a message naming both versions. Upgrade Node.js first.

In the folder that has the app's `package.json`:

1. Install `@patchstack/connect` with the project's package manager, for example `npm install @patchstack/connect`. Run it first, so the commands below run the version installed here and not the latest release on npm.
2. `npx @patchstack/connect guide` shows what is already done (read-only). If the project already has a site, reuse it.
3. `npx @patchstack/connect setup` creates the site on Patchstack, adds the runtime guard to the server (`protect`), adds dormant probes and the build steps, and ends with a `──── Summary ────` written for the person.
4. `npx @patchstack/connect protect --check` reads the source and checks that the guard is in the request path.
5. Run the project's build, typecheck and tests (for example `npm run build`). `protect --check` reads source only, so it passes even when the build fails.
6. `npx @patchstack/connect doctor` lists anything left, each with its fix.

**Offline, behind a firewall, or with no Patchstack account yet:** `setup` cannot create the site. It still installs the guard, lists what it changed, and exits 1 with `Patchstack did not create a site for this project`. You can also skip `setup` (and `scan`) entirely: install the package, run `npx @patchstack/connect protect`, then `protect --check`, then build and test. Until `setup` connects a site, the guard blocks with the fallback rules it ships with only: no rule updates and no reports. `doctor` says `This project is not on Patchstack yet` until then, which is expected.

**What done looks like:**

- `protect --check` ends with `guard is wired ✓` and exits 0, and the project's build passes.
- Optional, and the only step that starts the app: `npx @patchstack/connect protect --check --runtime` starts it once on a loopback port and ends with `runtime traversal reached the scaffolded guard seam ✓`. For Next.js, start the app yourself and use `--runtime-url <URL>` instead.
- No probes reach the browser: `grep -rl __patchstack_probes <browser output>` (`dist/`, `.next/static/`, `build/`) prints nothing.
- After the build, `npx @patchstack/connect probes verify` exits 0: the server output (`.next`, `.output`, `.vercel/output`, `.netlify/functions`, `dist`, `node_modules`) carries instrumented dependencies, and each guard's fallback rules load. Where built output beside `node_modules` carries probes, the self-test canary in `node_modules` is not the one the app runs, and does not decide. Make it the last step of the build. In a Dockerfile, add `RUN npx --offline @patchstack/connect probes verify` in the final stage, after its install and the `probes instrument` line `protect` adds there; not in the build script, which runs in the builder stage of a multi-stage image and checks a `node_modules` the final stage does not ship.
- Verify what is deployed, after the deploy's final install: run `probes verify` in the deployable server folder once its last `npm ci` (or other install) has run. A deploy that replaces `node_modules` after the build (a clean install, a copy into a fresh image) needs `npx @patchstack/connect probes instrument` again after it.
- After upgrading the package with `npm install @patchstack/connect@<version>`, run `npx @patchstack/connect probes instrument` (or a plain `npm install`, or the build): installing one named package does not run the project's own `postinstall`, so dependencies instrumented by the earlier version stay as they were until one of those runs. A clean install (`npm ci`) runs it.
- A `working` self-test proves a probe can fire, not that a given rule reaches its route: to confirm one, send a request to a route that uses the rule's package and check it is blocked. Where `--runtime` cannot start the app and falls back to the files, start the production artefact yourself, look for `[patchstack] probe self-test: working` in its log, and send one protected request.
- `protect` and `protect --check` say `Supabase functions in supabase/functions/* are not covered` for a project with Supabase edge functions: nothing Connect adds reaches them. Tell the person.
- `protect` and `protect --check` say `Platform function folders are not covered` for a project with platform function folders, which are deployed on Deno apart from the app: nothing Connect adds reaches them. Tell the person.
- A build that logs `part of the Patchstack protection was missing and is now connected in <files>` has repaired a guard that an edit removed. Commit those files. When you rewrite a server file, keep its `#region patchstack` lines and the import of the guard.
- You end with setup's summary (see "The message you end on").

**To undo it:** run `npx @patchstack/connect protect --remove`. It also takes out the `patchstack-connect` steps `setup` added to package.json's scripts. If it exits 1, do its `to do by hand` steps and run it again; uninstall the package only once it exits 0. See "Uninstalling" for the full steps.

Plain HTML sites, hosted builders, platforms that block the CLI, workspaces and manual wiring are covered below.

What to install is decided by the person whose project it is; this file describes what the commands do and why. For most projects the two parts that matter are "JS/Node applications — the usual path" and, for a site with no `package.json`, "Plain HTML sites". The rest is reference to look things up in.

## What this package is

- **An npm package for JavaScript and Node.js projects**, published by Patchstack under the `@patchstack` scope. It is not a WordPress plugin and needs no PHP. Patchstack also protects WordPress sites; this package is its integration for JS/Node projects — Vite, Next.js, plain vanilla JS, anything with a lockfile.
- **Source and releases:** MIT-licensed, source at https://github.com/patchstack/connect. Each version is published to npm from that repository's GitHub Actions workflow with an npm provenance attestation.
- **How to check it yourself:** `npm view @patchstack/connect` shows the live registry metadata, including the repository and the attestation. After installing, `npm audit signatures` verifies the registry signatures and provenance attestations of the installed packages, this one included.
- **What it does:** it sends the project's package names and versions to Patchstack for vulnerability matching (with, for each package, which of the project's own dependencies pull it in, read from the lockfile), adds the Patchstack Connector widget to the site when asked (`setup --widget`, or `widget`), installs a runtime exploit guard (`protect`) in the server's request path, and adds scan steps to the install and build scripts. `setup` and the `prebuild` hook also upload a structural map of the server (routes, input names, the packages behind each sink, file:line) so protection rules can target the app's own parameters — never source text or environment values. Run on its own, `map` sends nothing unless you pass `--upload`. The [Command reference](#command-reference) lists every command, what it reads and writes, and what it sends.
- **Host-managed Node applications:** The optional `@patchstack/connect/register` preload starts the existing live guard for a site configured by the host. It can enable outbound screening. The host can mount its Express adapter for request and response screening. The `@patchstack/connect/register/fastify` pilot attaches the Fastify 5.12.1 adapter at startup without editing the app. The optional `prepare-deploy` command uploads the dependency manifest and structural input map for an existing site and writes a credential-free deployment metadata file for the preload. `verify-deploy` reads that file and waits for a signed readiness verdict at an explicitly configured running app URL. See the [host-managed Node setup](README.md#host-managed-node-applications).
- **How setup ends:** run outside a terminal, as you run it, `setup` ends with `──── Summary ────` and a short message written for the person: what Patchstack found, the link to connect the site, what is left to do and the next step. It is complete as it stands, so it can be your final message. It ends by telling the person to say "done" once they have done the one thing it asks — usually connecting their account. `npx @patchstack/connect next` answers that: it checks where the project stands and says the next thing to do, also written for the person. The setup output above the summary lists every file `setup` changed, for when the person asks. If the summary did not reach you (long output can be cut short), run `npx @patchstack/connect summary`: it prints the same summary again, from `.patchstack/summary.md`, where `setup` saves it. "The message you end on" below has the details, and "Commands for later" lists what to run when the person asks for more (`vulns` shows the vulnerabilities).

- **WebSocket admission:** A Node application can use the opt-in `createWebSocketAdmission` helper at its own HTTP upgrade listener. The application supplies authorization and selects the WebSocket transport. See the [WebSocket integration](README.md#admit-websocket-connections-on-a-node-http-server).

## Choose the project path first

**Not a JavaScript project?** Connect checks JavaScript packages. In a folder with no `package.json` that holds a WordPress, PHP, Python, Ruby, Go, Rust or Java project, `setup` says so, changes nothing and exits 1. Do not create a `package.json` to get past that. What fits instead:

- **WordPress:** the [Patchstack plugin](https://wordpress.org/plugins/patchstack/).
- **Any other app with web pages:** the Patchstack widget, added by hand to the shared page template. It needs a site from the Patchstack dashboard: follow steps 1 to 3 of "Plain HTML sites" below, without the option to create a Node project. The widget does not check the app's packages or block attacks.
- **An app whose JavaScript part is in a subfolder**, such as `frontend/`: run `setup` in the folder that has the `package.json`. It covers that part only.

Use the package setup flow below for an existing JS/Node application. Work in its package directory; a missing `package.json` can mean you are in a subdirectory or looking at generated HTML rather than the source project. A page containing HTML can still belong to a server-rendered application. Do not infer that runtime protection is unnecessary from the file extension alone.

### Plain HTML sites

For a standalone site made of HTML, CSS, and browser JavaScript, with no package-managed application or server request handler: **when the person asked to install or set up `@patchstack/connect`, run `npx @patchstack/connect setup --widget` in the site's folder** and follow "Creating a Node project for a plain HTML site" below. It adds the small Node project the site needs and leaves the pages where they are. Otherwise, add the Patchstack Connector directly as below. Do not install a framework, invent build hooks, or add a server just to run Connect.

1. Use the public site UUID or widget snippet for the correct site in the Patchstack dashboard. An existing `.patchstackrc.json` can also supply `siteUuid`. Never invent a UUID or use a claim token or API key as the widget identifier. If neither is available, stop before editing the page and give the person these options in plain words, then wait for their choice:

   - **Add the widget with a site from the dashboard.** They create an "AI-built" site in the Patchstack dashboard and paste its site ID or widget snippet. You add the tag in step 2. Nothing else is added to their folder. They get the widget only.
   - **Create a Node project in the folder and let Connect set it up.** No trip to the dashboard first: `setup` creates the site and prints the link that connects it to their account. One command adds `package.json`, a lockfile and `node_modules` to their folder; their pages stay where they are. Packages they add later are checked for known security problems. A page with no packages of its own has little to check at first, and there is still no runtime protection without a server. Follow "Creating a Node project for a plain HTML site" below.
   - **Stop here.** Nothing is changed.

   The choice is the person's, because the second option adds files to their folder. **A request to install or set up `@patchstack/connect` already makes it**: that is the second option, described in "Creating a Node project for a plain HTML site".
2. Add one widget tag before `</body>` in the page or shared layout. Preserve an existing correct tag. Do not add `data-build-mode`: setting it to `"false"` hides the owner's connect and log-in panels everywhere, including on the person's own machine.

   ```html
   <script src="https://cdn.patchstack.com/patchstack-widget.js" data-site-uuid="YOUR_SITE_UUID" defer></script>
   ```

   Replace `YOUR_SITE_UUID` with the real public site UUID before saving. Keep credentials out of the page. The [public widget reference](https://cdn.patchstack.com/llm.html) documents this embed and its options.
3. Verify the saved tag uses the correct UUID. If a browser preview is available, reload it and check that the Patchstack Connector appears (a "Connect this website" panel until the site is claimed); otherwise tell the user that the browser check is pending. Do not submit a vulnerability report as an installation test. Save the HTML change and remind the user to publish it when ready; do not deploy it yourself.

Report this as **Patchstack Connector installed**, with any remaining preview or publishing step. This path does not inventory local JavaScript files or scripts loaded from a CDN, scan npm dependencies, or install runtime exploit protection. External APIs used by the page require their own server-side integration.

#### Creating a Node project for a plain HTML site

Only when the person chose this option in step 1 above. Work in the folder that holds the site's pages.

The pages get a build step, even though nothing is compiled. The build is what runs `scan` before and `mark-build` after, and `mark-build` is what tells a visitor's browser that a page is the live site. Without it the live site is never recognised as deployed. The build copies the site to `dist/` and the stamp goes on the copy, so the pages the person edits stay as they are and their own machine keeps showing the owner panels.

1. Run one command in that folder:

   ```
   npx @patchstack/connect setup --widget
   ```

   In a folder with HTML pages and no `package.json`, `setup` first writes a `package.json` whose build script copies the site into `dist/` (leaving out `node_modules`, `dist`, the project files and dotfiles), adds `node_modules` and `dist` to `.gitignore`, and adds `@patchstack/connect` with npm. The pages are not moved. Then it creates the site, writes its `siteUuid` to `.patchstackrc.json`, adds the Patchstack widget to `index.html`, adds `"postinstall": "patchstack-connect scan"` and `"dependencies": "(patchstack-connect scan || exit 0)"`, and wires `"prebuild"` and `"postbuild"` around the build. In a hosted builder, scope `PATCHSTACK_ENVIRONMENT=sandbox` to the `setup` command, as in "Automated setup".
2. Put the widget on the other pages. `setup` adds the tag only to `index.html`, `public/index.html` or `src/app.html` (in an Eleventy project, to the layout its pages use). For any other page it lists the widget under `To do` and prints the tag to add. Add one tag before `</body>` on each page, or in the shared layout, exactly as printed — no `data-build-mode`.
3. When the person names where the site is published, add that host's build settings so it publishes `dist/` and runs the build. See "Deploying" below; for Netlify that is a `netlify.toml` with `command = "npm run build"` and `publish = "dist"`.
4. Two lines are expected and need no fix:
   - The note `This project has no server, so Patchstack checks its packages. Blocking attacks needs a server.` A plain HTML site has no server to protect. Do not add one, and do not offer to. `setup` adds no guard files here, and `protect --check` reports `no guard to wire` and exits 0.
   - `✘ Publish your app`. Publishing the pages is the person's step.
5. Finish with the `──── Summary ────` that `setup` prints, as in "The message you end on". It already says what was checked and the one thing to do next. To preview it on their own machine, serve the folder (for example `python3 -m http.server`). Do not publish anything yourself.

### JS/Node applications — the usual path

1. Check what is already done with `npx @patchstack/connect guide` (read-only). If the project is already provisioned, reuse it — see "Before you start — never install twice".
2. Install `@patchstack/connect` as a runtime dependency with the project's package manager. If it is missing, `setup` adds it itself.
3. Run `npx @patchstack/connect setup`. In a hosted builder, scope `PATCHSTACK_ENVIRONMENT=sandbox` to that command — see "Automated setup". With the package installed, `npx` runs the copy in `node_modules/.bin`. Where a sandbox will not run `npx` at all, run the same installed CLI with `node node_modules/@patchstack/connect/dist/cli.js setup`.
4. Finish any `✘` line under `To do` in the report at the end of `setup`. "Automated setup" names each one. Do not start, restart or stop the person's app, and do not touch its data, to check the install: `setup` never runs the app, and the protection check needs an app the person already has running.
5. Run `npx @patchstack/connect doctor`. Fix every `✗` it reports, as its `Fix:` line says, and run it again until none is left. In a Lovable or Replit project, setup's output asks for this again, just before its last line: if `doctor` says "Patchstack is not installed in this project", the changes setup made were not kept, so setup did not finish: run it again, and tell the person if it still says so. A `✗` marked "for the app owner" (connecting their Patchstack account, publishing the app) is not yours to fix: the summary already hands it to the person.
6. Finish with the `──── Summary ────` that `setup` prints: what Patchstack found, the link, what is left to do and the next step, with a reminder to deploy when they are ready. See "The message you end on".

**In a workspace repo** — a root `package.json` that declares `workspaces`, or a `pnpm-workspace.yaml` that lists `packages`, with the app in a package such as `apps/web` (Hostinger Horizons generates this shape) — run every command from the repo root. The site is recorded in the root's `.patchstackrc.json`, and `setup` wires the guard and the widget into the app package from there. Do not run `setup` inside the app package, and do not create a `.patchstackrc.json` there. When `setup`, `scan`, `widget` or `protect` is run inside a package of a repo whose root records the site, it runs at the root instead and prints `Running at the project root (…)`.

If your tool will not run the command, see "When your tool will not run this CLI". The sections below describe what each command reads, writes, and sends.

## Command reference

Every command at a glance — what it does, whether it reads your source, what it writes, and what leaves your machine. Full behavior, flags, and edge cases follow in the sections below.

| Command | What it does | Reads your source? | Writes to your project | Sends over the network |
|---|---|---|---|---|
| `scan` | Provision (or reuse) the site and POST the dependency list for vulnerability matching. Also runs automatically via `setup` and the install/build hooks. | No source analysis — lockfile only (plus each yarn workspace's `package.json`, to tell its dev dependencies apart); `node_modules/` is enumerated when no lockfile can be read (e.g. `bun.lockb`) or when the lockfiles present disagree. It also reads the `<title>` of the root `index.html` and the `name` in `package.json`, to report what the site is called. In an install or build script of a project `protect` was run in, it (or the first `probes` step, where no scan runs) reads the server source to check that the guard is still connected. During `prebuild` only, it reads the scaffolded guard and its co-located rules JSON to remove a previous map stamp and record the build's checksum. | `.patchstackrc.json` (public: site UUID + settings, the link to connect the site, and whether it is connected yet); `.patchstackrc.local.json` (the API key, created owner-only), a `.gitignore` entry for it and a `.vercelignore` entry for it (the file is created if missing, in every project: the Vercel CLI uploads the project folder and does not read `.gitignore`) — the CLI says so if it could not add either; during `prebuild`, removal of a previous `_patchstack.build_id` from the guard's own rules file so a later build cannot carry stale coordinates, and `_patchstack.manifest_checksum` in that file: the checksum of the package list the build is compiled from; in an install or build script, the files `protect` writes, where it connected the guard before and the app has lost it: the guard is put back, one line names the files, and `"repairGuard": false` in `.patchstackrc.json` switches it off; when it puts the site's rules into the guard's rules file, `.patchstack-rules.json` at the project root (a digest of each rules file as written; commit it, since `protect --remove` checks it before deleting a rules file); the widget `<script>` tag in the root HTML shell — only after a successful post; the production marker in a code root shell — before the post, since it needs no site UUID | Package names + versions, and for each whether the project declares it and the chains of package names that pull it in; this site's public address and name, where the project or build environment states them; the site UUID, to check whether the site is connected to an account yet (skipped once `.patchstackrc.json` records that it is) |
| `setup` | One bounded command: scan, widget (with `--widget`; it warns, with the entries to add, when the app's Content-Security-Policy does not list the widget), install + verify guard, upload map, pull live rules, wire build hooks. In a folder of HTML pages with no `package.json` it first writes one with a build step; when `@patchstack/connect` is missing it adds it with the project's package manager, falling back to the newest version the project accepts and finishing with that version's `setup`. Never starts the app or runs a build. | Local integration and structural source analysis | `package.json` and `.gitignore` for a plain HTML folder, the dependency and lockfile when it adds itself, config, widget, guard/framework files, scripts, map identity in the guard rules JSON, `.patchstack-rules.json` (a digest of each rules file as written; commit it, since `protect --remove` checks it before deleting a rules file), git-ignored `.patchstack/` cache | Package inventory and site identity; structural map (routes, input names, packages, file:line, identity); authenticated Patchstack for JavaScript rules lookup. No source code or environment values |
| `dev -- <command> [args]` | Runs only the explicitly selected dev-server command, with continuous map synchronization. In a Lovable or Replit project, and in a pnpm project whose environment is `sandbox`, `setup` wraps a recognizable single-command dev script automatically; elsewhere `setup --dev-sync` opts in, and ordinary setup leaves dev scripts unchanged. | Polls source/config/lockfile metadata and parses source for changed maps; ignores outputs, hidden files, dependencies and symlinks | Guard rules JSON map stamp and local rule cache | Package inventories, structural maps and authenticated rule lookups; attempts coalesced to at most once per three minutes, except that a changed `package.json` or lockfile reports the package inventory within seconds, at most once per ten seconds. App/network failures do not trigger automatic restarts. The child receives `PATCHSTACK_DEV_SYNC=1`, keeping map-specific rules detect-only during HMR; broad/hardening rules retain normal modes |
| `setup --runtime-url <URL>` / `protect --check --runtime-url <URL>` | Check activation at one explicitly selected running URL, without starting or restarting an app | Local map stamp and server-side credential | None beyond ordinary setup changes | One signed read-only OPTIONS challenge, using `x-patchstack-activation`; no API key or bearer token sent to that URL, no redirects, HTTPS except loopback HTTP. Response includes loaded site/map identity, last lookup time, source health, mode, readiness and rule counts; no rule bodies, secrets or source |
| `map` | Local attack-surface analysis; setup invokes it with upload, and wires prebuild uploads. | Server source parsed with TypeScript (app compiler or CLI dependency) | `--out` file if requested; an uploaded map is stamped into the guard rules JSON during setup or a pre-bundle build hook | Standalone command sends nothing unless `--upload`. Setup and its build hook upload structure only, never source text or environment values; beside it, as headers, the package-list checksum `scan` reports for the same lockfile and the time the map was made |
| `protect` | Install the always-on runtime guard; auto-wire known stacks, or scaffold a generic guard + print a wiring plan (exit 1 while that plan is left to do, unless no server was found at all); an Encore app (`encore.dev`) is reported as not supported, and nothing is added to it. `--check` verifies the guard is wired and carries the project's site when one is recorded (exit 1 if not; a project where no file listens, serves or exports a request handler, such as a queue worker, has no request to guard, and passes with `no HTTP server to guard — nothing to wire`); `--check --strict` also exits 1 where a hosting config or a Docker final stage starts the app without dormant probes, or another dormant-probe line is marked ✗ (such as a build that no longer adds them), and 2 where a `?` line says whether a deploy ships them cannot be told from the repository (a Docker stage with no shell that copies `node_modules` from an image built elsewhere, or a wrangler config whose deploy runs another build command); `--demo` seeds a broad sample rule set. Also adds dormant probes, through what every build or start runs where it can: a build plugin in the build config for bundled apps (Vite, Next.js, Nuxt, Astro's `vite` key), `probes instrument` in the build or postinstall script, and for Node servers without a bundler (Express, Fastify, NestJS, Hono) the guard import as the fallback where that script did not run (its load-time hooks; for an ES module entry they miss the entry's static imports, so a deploy that skips the script still fails `--check --strict`); the script is the only mechanism for Workers, Bun, and Next.js's own server, with `instrumentation.ts` for Next.js. `--check` names the mechanism in a `probes:` line, with the scripts it still depends on and what skips them ([table](https://github.com/patchstack/connect/blob/main/docs/dormant-probes.md#how-probes-get-into-the-production-build)); `--no-probes` leaves them out and `--remove-probes` takes them out, the guard's load-time hooks included (both record `"probes": { "enabled": false }` in `.patchstackrc.json`, which a later `protect` clears); `PATCHSTACK_PROBES=0` also stops them at runtime. `--remove` takes out what `protect` added and the `patchstack-connect` steps `setup` added to package.json's scripts, where they are as `setup` wrote them. `probes verify [dir]` reads the built output (no network, writes nothing) and exits 1 where no dependency carries probes, the self-test canary has none, or a guard's fallback rules cannot load (an unbundled guard that adds the probes at load time gets a `!` line instead); `--runtime` also starts the app once (sending one request where the self-test line waits for it), and its probe self-test line decides (only `working` passes); where it cannot start the app it exits as `protect --check --runtime` does (`2`, or `0` for Next.js) on the files' result. It reads inside zipped functions, and checks the folder it runs in: in a multi-stage image, run it in the final stage. Runs automatically **only** via `setup` — never by `scan`, `guide`, `status`, or `mark-build`. | Reads local wiring/route source for integration; does not produce an attack-surface map | Guard/framework files (e.g. `middleware.ts`, `src/patchstack/`, supported Next App Router handlers); `.patchstack-rules.json` (a digest of each rules file as written; commit it, since `protect --remove` checks it before deleting a rules file); the build config (for a Next.js app without one, a new `next.config.mjs`), `package.json` scripts and the final stage of each Dockerfile for probes; `probes.enabled` in `.patchstackrc.json` for the probe opt-out; `tsconfig.json` for a TypeScript guard: `"resolveJsonModule"`, and where Node runs the server's TypeScript itself `"allowImportingTsExtensions"` (no emit) or `"rewriteRelativeImportExtensions"`, each only where the project does not set it | Nothing when it runs. The probes it adds to the build make one request per build when the build has the site's credential: the app's package names and exact versions, only those installed from the public npm registry, to `monitor/pulse/probe-advisories/<your site uuid>`, to learn which of them have advisories and need full probes. The answer is cached in `node_modules/.cache/patchstack/` for up to a day. No source, paths or other packages are sent; `PATCHSTACK_PROBES_ADVISORY_LOOKUP=0` or `PATCHSTACK_PROBES=0` turns it off |
| `demo node-serialize` | Production-backed walkthrough: confirm the vulnerable package is present, scan, wait for live rule `18843`, install + verify the guard, print test requests. Does not install the package or start/restart the app. | Local integration reads via `scan` and `protect` | Same files as `scan` + `protect` | `scan` payload; polls the public Patchstack for JavaScript rules endpoint (never the printed test requests) |
| `demo-guide node-serialize` | Read-only companion: explains the prepare/run/prove/cleanup sequence and prints the next command. | Reads local protection wiring for verification | Nothing | Nothing |
| `guide` | Print this project's setup status: what is left to do and the four steps, with tailored commands. `--full` adds this reference. | Reads local protection wiring for verification | Nothing | Nothing |
| `status` | Re-print the site UUID and its link (to connect it, or to its dashboard once connected) and check whether the site still exists (active / removed / could not verify) and whether it is connected to an account. | No | The connected note in `.patchstackrc.json`, when it changed | Site-existence and connection checks |
| `next` | Say where the project stands and the one thing to do now: connect the account (with the link), or go live (with the same steps `go-live` prints, or asking where the app is hosted when the project does not say). Answers the "done" the summary ends on. | Reads the project files `guide` and `go-live` read | The connected note in `.patchstackrc.json`, when it changed | The site UUID, to the public claim page that says whether it is connected (skipped once `.patchstackrc.json` records that it is) |
| `doctor [--url <live app>]` | Check that everything Patchstack needs works, and print each problem with its fix: the install, the site, the account, the guard's wiring, its rules file, the read-only rules credential, the map link, the build steps, and whether the published app fetches its rules. A problem only the app's owner can fix (connecting the account, publishing) is marked as theirs. Exits 1 when it finds a problem. | Reads the project files `guide` and `protect --check` read | Nothing | The site UUID, to the public claim page that says whether it is connected (skipped once `.patchstackrc.json` records that it is); the read-only rules credential from the guard's rules file, and the site key when this machine holds one, each once to `monitor/pulse/token`, to check Patchstack accepts them; one GET with that token to `monitor/pulse/sync-status/<your site uuid>`, which answers only when the published app (read-only credential) and a key-holding copy last fetched rules, and how many (doctor never fetches rules itself, which would be recorded as a fetch); with `--url`, two GET requests to that address: its page, and the same page with a test attack in a `file` parameter, which another firewall in front of the app may also flag |
| `vulns` | Show what Patchstack found in this project's packages: vulnerabilities by how exploitable they are, and outdated packages, as counts, with the link that shows the details. Once the site is connected, it also lists each vulnerable package with the version that fixes it. | No | Nothing | The site UUID, to the public claim page that returns the counts; once the site is connected and this machine holds the site key, one authenticated GET to `monitor/pulse/findings/<your site uuid>` |
| `go-live [--host <name>]` | Show how to deploy on the project's host. In a hosted builder (Lovable, Replit, Bolt) that is one step, the builder's own publish button, and no key is involved. On a host the person manages it is three steps: add the project's API key, commit, deploy. Heroku, Fly.io and Cloudflare Workers get one more, setting `PATCHSTACK_ENVIRONMENT=production` for the live build, because a build there can carry nothing that says it is production. Adding the key is optional there: the live app gets protection rules without it, and with it what the app reports is verified. The host is read from project files (`vercel.json`, `netlify.toml`, `wrangler.toml`, `fly.toml`, `render.yaml`, `railway.json`, `amplify.yml`, `Procfile`, `.replit`, `.bolt`, a Lovable project's packages) or named with `--host`. The commands it prints read the key from `.patchstackrc.local.json` as they run; it never prints the key. In a project with the widget, it ends by saying the owner opens the panel on the live site at the site's address plus `#patchstack`, and that visitors do not see it (`next` says the same once the app is built for production). | Reads those project files only | On Vercel only, the `.vercelignore` entry for `.patchstackrc.local.json` when it is not there already (the file is created if missing): the Vercel CLI uploads the project folder and does not read `.gitignore` | Nothing |
| `widget [--remove]` | Add the Patchstack Connector widget tag to the root page (in a workspace repo, the app package's root page), or take the tag Connect added out with `--remove` (a tag added by hand is left alone). Saves the choice as `"widget"` in `.patchstackrc.json`, which `scan` and `mark-build` follow; `setup --widget` saves the same choice. Warns, with the entries to add, when the app's Content-Security-Policy does not list the widget. | Reads the root page to find where the tag goes; to find a Content-Security-Policy, reads `package.json` (for `helmet`), the root page's CSP meta tag, header configs (`next.config.*`, `middleware`/`proxy`, `vercel.json`, `netlify.toml`, `_headers`) and the server entry file. Nothing is run | `.patchstackrc.json`; the widget `<script>` tag in the root HTML shell or framework root | Nothing |
| `init <site-uuid>` | Optional: pre-seed `.patchstackrc.json` with an existing UUID. | No | `.patchstackrc.json` only | Nothing |
| `mark-build` | Ensure the widget tag in built pages, and — **on a production build only** — stamp the live-site flag + build fingerprint. A local or preview build is stamped with neither, and has a stale marker removed; `--production` forces it for a build published by hand. Run as a `postbuild` step. | No | Build output only (`dist/ build/ out/ .output/public/ _site/`; in a workspace repo with no pages there, the app package's) — never source | The same manifest `scan` sent, plus one word for what it did with the marker — and only for a site already registered |
| `claim` | Attach the site to a Patchstack account from the terminal: print a link the user opens to sign in (or sign up) and poll (10 min). Whoever approves becomes the owner. Does **not** rotate the credential. Same result as opening the dashboard link `scan` prints. Not usable in CI. | No | The connected note in `.patchstackrc.json`; and, if the server issues a credential for a checkout that had none, `.patchstackrc.local.json` with its `.gitignore` and `.vercelignore` entries | Device-code request + approval poll |
| `login` | Recover a lost credential for an existing site: print an owner-approval link and poll (10 min). Approving **rotates** the credential. Not usable in CI. | No | New credential into `.patchstackrc.local.json` on approval, with its `.gitignore` and `.vercelignore` entries | Device-code request + approval poll |
| `uninstall` | Signal Patchstack that the package is being removed: an unclaimed record is deleted, a claimed one is flagged. Does **not** touch local files. | No | Nothing local | Removal signal |

`setup` uploads a structural attack-surface map after installing the guard; the build hooks it installs upload a fresh map before bundling. Standalone `map` remains local without `--upload`. `protect` reads and edits integration source but transmits nothing. `scan` sends package names + versions and the declared public site identity, not source text. Map uploads additionally include routes, parameter names, package attribution, relative file:line locations, coverage limitations, and a policy-map digest. `scan --install-paths` remains separately opt-in for package installation locations.

The explicit `--runtime-url` check is the exception to ordinary `protect --check` being local. Both CLI and running guard need the site's credential. The guard answers only a valid, fresh HMAC challenge on OPTIONS; invalid or absent challenges retain ordinary app routing. `{ activationCheck: false }` disables it. An answer proves the guard and map loaded on that checked route, not whole-application coverage or exploit blocking. The challenge is sent from where the CLI runs, so `<URL>` must be reachable from there: in a hosted builder that is the preview's public address, where the workspace shell often cannot reach `localhost` or start a second server. Setup without a URL reports activation as unchecked. Let the framework reload first; restart/rebuild/deploy only if the current guard did not load. The responder reads loaded policy without forcing a refresh; normal cold-start initialization still applies.

Runtime rule polling also has a request-triggered check, for hosts that freeze idle instances and for hosts that run many copies of the app (such as Cloudflare Workers), each holding its own rules. Once the rules are older than `refreshMs` (or `requestRefreshMs`, which sets it; `requestRefreshMs: 0` opts out), the request waits for the fetch. Every 30 seconds before that, a serving guard also re-checks in the background: no request waits, and on a host that provides `waitUntil` (Cloudflare Workers' `ctx.waitUntil`, or the runtime's own where a framework passes no context, the one Nitro puts on the request, or Vercel's request context) the check is handed to it to finish after the response. A background check that fails or is cut off delays only the next background check, never the refresh a request waits for. When the rules have not changed the API answers 304 with no body. A fetch the host froze with the process does not count as a failure: it is made again at once after the thaw, or by the next request. It shares in-flight work, backs off on failure, and waits at most 2500ms by default (`requestRefreshTimeoutMs`, clamped to 50–3000ms) before using last-known-good rules. This path calls the existing authenticated rules/token endpoints only: no source analysis or manifest report runs inside a request. A request carrying the header `x-patchstack-sync` makes that refresh run during the request even before the interval is up, at most once per 15 seconds per process; the request is otherwise screened and served as usual. Patchstack sends it to the site's live address, with a cache-busting `patchstack_sync` query parameter, after the site's rules change and when its owner chooses Sync now, so a rule change applies on that request instead of at the next interval. The header carries nothing and authorizes nothing: the fetch it triggers is the guard's own authenticated rules request, and anyone can send it to bring that fetch forward within the same limit. Every rules request also names the rule contract the guard runs (`X-Patchstack-Rule-Contract`) and the package version (`X-Patchstack-Connect-Version`), so the rules service can leave out rules this version cannot run. `protection.synchronization` is a local snapshot, not another network request. Updating rules never adopts a new source/map identity.

## Package and command behavior

- **`scan` sends the dependency list plus this site's public address and name** — read from lockfiles or installed package metadata. Each report also names what ran it (`trigger`: `install`, `build` or `other`, from `npm_lifecycle_event`). It sends no source code or git history. Setup additionally uploads the structural map described below.
  - **`scan --install-paths` is the one exception, and it is opt-in.** It adds where each package sits in the dependency tree — repo-relative paths made of `node_modules` segments, plus a workspace directory name when a workspace pins its own copy. They are read from the lockfile's own keys or from the `node_modules` walk, **never from your source tree**: no path to a file you wrote is sent by either form of `scan`.
  - Why it exists: the same package is routinely installed twice at different versions, and without the locations an advisory affecting only one of them cannot be matched to the copy your code actually loads. Node resolves an import by walking up from the importing file, so the location is what distinguishes "you are running the vulnerable copy" from "the vulnerable copy is installed but nothing reaches it". Absent them, every installed version has to be treated as if the app used it — warnings about code you never call, and protection rules pinned to routes that run the safe copy.
  - Why it is off by default: it widens what leaves the machine, so it is your explicit choice and not a consequence of upgrading the package. (`mark-build` additionally stamps built HTML with a coarse stack descriptor that may include hosting-related env variable *names* — e.g. `VERCEL`, `CF_PAGES` — never their values.)
- **Only `scan` looks for the address and the name.** They are resolved in the one code path that reports them, so `guide`, `status`, `login`, `uninstall`, `mark-build`, `init`, `protect`, `demo-guide` and `map` neither read the host's URL variables nor open `index.html` or `package.json` for this. `setup` and `demo` do, because both run `scan`.
- **The address is the one your visitors use, and, apart from the tool's own `PATCHSTACK_*` settings, it is the only env var value read.** A site provisioned by a scan from a developer machine has no address, so the dashboard shows a placeholder and Patchstack cannot check that the published page still carries what was scanned. `scan` therefore sends `url` when — and only when — it can know it: `url` in `.patchstackrc.json` or `PATCHSTACK_SITE_URL` if you set one, otherwise the single variable a host publishes to name its own **production** URL (`VERCEL_PROJECT_PRODUCTION_URL` on a Vercel production deployment, Netlify's `URL` in the production context, `RENDER_EXTERNAL_URL`, `RAILWAY_PUBLIC_DOMAIN` in a production environment). Preview and branch deployments are excluded, as are hosts that publish no production signal. An address that is not how the public reaches a website is dropped: any IP address (in either family, however it is written), any single-label host such as `localhost` or `production`, and the reserved suffixes (`.local`, `.internal`, `.test`, `.invalid`, `.home.arpa`, …). A `url` you set explicitly that fails those checks is refused with an error rather than replaced by a guess. When nothing qualifies, `url` is omitted from the payload rather than guessed. Patchstack only ever applies it to a site that still has no address; it never re-points a site whose address is already real.
- **The name is read from your project, never from the host environment.** `name` in `.patchstackrc.json` (or `PATCHSTACK_SITE_NAME`) if you set one; otherwise the `<title>` of the project's root `index.html` (`public/index.html` if there is no root one), read from the file as text — a title your app sets from script is not seen; otherwise the `name` in `package.json`, unless it is a template placeholder such as `vite_react_shadcn_ts`. It is omitted when nothing qualifies, and it only ever fills in a site that has no name yet — a name set in the dashboard is never replaced.
- **Mapping is automatic in `setup`, in its prebuild hook, and in the explicitly opted-in `dev -- <command>` wrapper.** It parses server source and sends structure, not source text. A standalone `map` command prints locally and uploads only with `--upload`. `protect`, `scan`, `guide`, `status` and `mark-build` do not invoke mapping.
- **`scan` makes up to three source edits:** the Patchstack Connector's `<script>` tag, the production marker, and — during `prebuild` only — the existing guard rules file, where it removes a previous `_patchstack.build_id` and records `_patchstack.manifest_checksum`, the checksum of the package list being built. None runs on `--dry-run`; all are idempotent. `"widget": false` disables only the first; the production marker and the rules-file edit are independent, the marker because Patchstack needs it to recognise the live build, stamp removal because it prevents old coordinates being attributed to a new build, and the checksum because the deployed guard sends it to name the build it runs.
  - The **widget tag** goes in the root HTML shell — the first of `index.html`, `public/index.html`, or `src/app.html` that exists, or in an Eleventy project the layout its pages use (the home page's `layout`, or the only template with a `</body>`) — and only after a successful post, because it carries the site UUID.
  - The **production marker** goes in a root shell that is JSX rather than HTML (e.g. `src/routes/__root.tsx`, `app/layout.tsx`), inside a `{/* #region patchstack */}` block placed above the widget tag. It is written *before* the post: it carries no site UUID and needs no network, and build scripts commonly chain `patchstack-connect scan || true`, where waiting on the server would mean an offline build silently ships without the flag. The marker is guarded by the framework's own production expression (`import.meta.env.PROD`, or `process.env.NODE_ENV === 'production'`), so it is inert in dev and preview builds. Without it a server-rendered site has no built HTML for `mark-build` to stamp, and the widget treats the published site as build mode. `mark-build` writes to build output only (`dist/`, `build/`, `out/`, `.output/public/`, `_site/`), never to source. `guide` writes nothing, `init` writes only its own `.patchstackrc.json`, and `status` writes only the connected note in `.patchstackrc.json`. `guide` sends nothing either: it reports a site as connected from that note, which `scan`, `status` and `claim` keep current.
- **`setup` runs `scan` → `protect` → map upload → live-rule lookup**, then reports the outcome. Provisioning precedes guard installation. The map is stamped into the guard source for the NEXT startup/build; restart an already-running preview/server to load it. The rule lookup uses the runtime validator and source-scoped local cache without creating a running guard or installing global hooks. Pending, ready-empty, and unknown generation states are distinguished; none proves the running app loaded the guard. Failed uploads/pulls appear under Missing and can be retried by rerunning setup. It also wires install scans, prebuild scans + map uploads, and postbuild marking (explicit build chains for Yarn, pnpm and Bun), preserving existing commands. It never starts, builds or deploys the app. In a Lovable or Replit project, in a pnpm project whose environment is `sandbox`, or with explicit `--dev-sync`, recognizable single-command development scripts are wrapped for continuous synchronization; other scripts are left untouched with a manual command suggestion. Ambiguous/custom integration code still requires review rather than being overwritten.
- The package also exposes **`protect`** directly (runtime request guard; its templates live under `dist/protect/`). `setup` invokes it automatically; `scan`, `guide`, `status`, and `mark-build` do not. It writes only local files and auto-wires known stacks — **Cloudflare Workers** without a framework (passes the default export of the module wrangler's `main` names through the guard; the guard's import, a small wrapper function and its use are the only edits), **TanStack Start + Supabase** (patches `src/start.ts` to screen requests, responses and server-function arguments, and the Supabase client to tunnel browser traffic through the guard when the client has the layout it recognises — otherwise the client is left untouched and `protect --check` lists that browser-to-Supabase traffic as not covered; when `src/start.ts` cannot be patched either, the TanStack Start server entry below is used), **TanStack Start** with a platform-managed `src/server.js` Worker entry and a `src/start.js` or `src/start.ts` (a builder's layout: adds a request middleware to `requestMiddleware` in `src/start`, after the app's error capture, and leaves `src/server.js` as it is), **TanStack Start** (documented server Fetch entry without requiring Supabase), **vinext** (the Next.js API built by Vite into a Cloudflare Worker, recognised before Next.js even where `next` is listed: wraps the default export of the Worker entry the Cloudflare plugin config or wrangler config names as `main` with `protectFetch`; where `main` is `vinext/server/fetch-handler`, writes `worker/index.ts` in front of it and points `main` there; the Next.js config wrapper and proxy are not added), **Next.js** (scaffolds or composes middleware/proxy and adds request/response checks to supported App Router handlers; a handler it cannot compose is left unchanged and listed by `protect --check` as optional coverage, since the middleware already screens every request), **SvelteKit** (`src/hooks.server.ts`), **Astro** (`src/middleware.ts`), **React Router** (framework mode — a `.server` guard wired from the root route's `middleware` export, the seam Hostinger Horizons and similar builders leave writable), **Nuxt** (`server/middleware/` screens requests and native Node responses), **NestJS** (`app.use(patchstackMiddleware)` in the bootstrap, or `await app.register(patchstackFastify)` on the Fastify platform), **Fastify** (`app.register(patchstackFastify)`; in an app `fastify start` runs, the create-fastify layout, as the first line of the plugin its entry exports), and **Express** (`app.use(patchstackMiddleware)`). On **any other stack** it scaffolds a framework-agnostic guard under `src/patchstack/` and prints a wiring plan, exiting 1 — then you finish the install by importing that guard into your server entry (`protectFetch(handler)` for a Web-Fetch server, or `app.use(patchstackMiddleware)` for Node/Express) and running `patchstack-connect protect --check --strict` to confirm it is wired (exit 1 until it is, and where a hosting config or a Docker final stage would start the app without dormant probes: each such line says what to change). Lines marked `!` are optional coverage the guard works without; they do not fail the check. Passing `--demo` seeds a broad sample rule set (for demonstrations, not production).
- **`demo node-serialize` is an explicit production-backed walkthrough.** It requires `node-serialize@0.0.4` to already be present in the lockfile; it does not install the vulnerable dependency. It runs the same production `scan`, polls the configured site's public Patchstack for JavaScript rules endpoint until rule `18843` is served, runs `protect`, verifies the generated guard, and prints exploit/benign test requests. It writes the same manifest/widget and guard files as those underlying commands. It does not start/restart the app and does not send the printed requests.
- **Standalone `map` is local unless you pass `--upload`.** It skips dependencies, build output and hidden directories and does not follow external symlinks by default. It reports detected entry points, inputs, sinks, dependency calls and evidence tiers with coverage limitations. Besides the built-in database, filesystem, process, HTTP and evaluation APIs, it models the request-facing entry points of `cross-spawn`, `undici`, `tar`, `mongodb`, `mongoose` and `vm2` (listed, with the argument each one takes attacker data in, under `packageSinkModels` in `capabilities.json`). When a skipped directory turns out to hold source, the map names it with what its name suggests (build output, tool cache, static assets, vendored, hidden), whether the project's `.gitignore` files exclude it (read from disk; git is not run), and the top-level folders where source was read. Static analysis is best-effort, not a completeness guarantee. `setup` runs this analysis after guard integration and uploads it automatically.
- **`map --upload` and `setup` send structural analysis** to `monitor/pulse/input-map/<your site uuid>`. The upload includes no source code, file contents or environment variable values. Setup and pre-bundle uploads derive `_patchstack.build_id` from the policy map and write it into the existing guard rules file. A standalone upload outside a build remains unbound and changes no guard file. In any project whose guard has a rules file, unless `.patchstackrc.json` sets `"bundleRules": false`, a `scan` that holds the key and reports successfully outside a build runs the same synchronization as setup: it uploads the map, writes its identity into the guard rules file, fetches the site's current rules and writes them into that same file — keeping the starter signatures, and only when something changed — so a keyless build of the same source (a hosted builder's publish, or any deploy without the key) ships those rules and presents an identity Patchstack already holds. Setup and the development synchronization write the rules there too, under the same condition. In the same runs they POST `monitor/pulse/rules-reader/<your site uuid>` with the site credential and store the answer as `_patchstack.rules_reader` in that file: a read-only credential that can fetch this site's rules and report detections for this site, and nothing else — no uploads, no map, no other site — and is the same on every run. A published app without the site credential fetches live rules with it, so a rule released after the publish reaches the running app at its next refresh, without a rebuild. It also reports detections on that credential (`monitor/pulse/detections/<your site uuid>`), which Patchstack stores as **unverified** — the credential ships in the app, so such a report is forgeable by anyone who can read it; these events are shown apart and never feed the dashboard's aggregates. Set `PATCHSTACK_API_KEY` in the deployment to report as verified instead. On the first request the live app serves, the guard also POSTs `monitor/pulse/live/<your site uuid>` with the public origin it is serving and, when its rules file carries one, the `_patchstack.manifest_checksum` the `prebuild` scan recorded, and, when its rules file carries a well-formed one, the `_patchstack.build_id` it presents on the rules fetch (as `build_id`, so Patchstack can tie the uploaded map to the build serving traffic), so a server-rendered deployment registers as live without waiting for a browser; it is authenticated by the same credential and sends no request data. Rotating or revoking the site credential retires it. Anyone who can read the project's files can read the site's rules with it, so treat the guard rules file as you would the rest of the app's server code, and never import it into browser code. No recognized routes still means useful import/coverage evidence and is uploaded. API failures are reported without failing a production build. Without a credential nothing is uploaded: a hosted builder's publish holds no key, so its map reaches Patchstack from the workspace — its routine `scan` and its development synchronization — under the same identity, and the publish only writes that identity into its guard. Setup then retrieves Patchstack for JavaScript rules, including delivered response-phase policies, using the same build identity. Only a matching server verdict permits scoped enforcement. The guard rules file is that bundle for a deployed app without the key, current as of the last synchronization; it is server code, not a client bundle, and does not replace runtime rule refresh. A deployment that holds the key fetches with it instead.
- **`demo-guide node-serialize` is the read-only companion.** It checks the Host-created site configuration and vulnerable lockfile entry, explains the complete local prepare/run/restart/prove/cleanup sequence, and prints the next exact command. It does not require a deployment and does not change files or contact Patchstack.

## Before you start — never install twice

- `npx @patchstack/connect guide` prints a read-only live checklist of the four steps (install, connect, sync, deploy) and the one next step, with any missing build hook, widget tag or runtime protection wiring listed under `To do`. Add `--verbose` to `guide`, `scan` or `setup` for the technical detail (site UUID, endpoint, environment and what decided it, checksum, files written, the exact package.json lines and the runtime protection checks).
- If `.patchstackrc.json` contains a `siteUuid` key, the project is already provisioned. Reuse that UUID; run `npx @patchstack/connect status` to re-print it and its link. **Do not delete the file and provision a second site.** (A `.patchstackrc.json` with other keys — e.g. an `endpoint` override — but no `siteUuid` is *not* provisioned yet; scan normally.) In a workspace repo, check the root's `.patchstackrc.json`: an app package without a `siteUuid` of its own belongs to the root's site, not to a new one.
- If `@patchstack/connect` is already in `dependencies`, skip the install command. If it is only in `devDependencies`, move it with the matching package manager so production runtimes that prune dev dependencies can load the generated guard.
- If the widget script tag (`cdn.patchstack.com/patchstack-widget.js`) is already in the layout, don't add a second one — `scan` also respects an existing tag: it updates its own managed tag in place and leaves a manual one untouched.

## What the person sees while setup runs

The person who asked for this may not have written the project, and may never have installed a package. Installs and builds here can run for several minutes, and many coding tools show them little of the output. These are the points that usually need explaining, with wording that fits someone who does not write code. Nothing in the install depends on them.

- **The wait.** Adding a package can reinstall everything the project is built from, which is slow but normal. For example: "I'm adding Patchstack to your site. This takes a few minutes because it has to download the pieces your site is built from."
- **What Patchstack does.** A site is built from hundreds of ready-made pieces of code, and new security problems are found in them all the time. Patchstack keeps a list of the pieces this site uses and warns the owner when one of them turns out to be unsafe.
- **What changes.** A few config files and build steps are added, and on an app with a server, the protection files. The widget is the only part that shows on the page, when it was asked for.
- **What the link is for.** Opening the link `setup` prints and signing in connects the site to a Patchstack account, which is where the reports are. Once the site is connected, the link opens the site in the dashboard.
- **Whether the app is protected.** Three things have to be true: the protection is installed in the project; the site is connected to a Patchstack account that includes protection (until then, Patchstack's rules report attacks without blocking them); and the app has been published again since setup. Before all three, "protected" is not accurate.
- **What did not work.** If a step is not available on this platform, the useful part for the person is which one it is and what they go without.

Words such as lockfile, dependency, manifest, registry, UUID and environment variable mean little to someone who does not write code.

### The message you end on

When setup is finished, the person reads one short message, not a transcript of the install. Many tools do not show the person a command's output, only your reply, so the summary reaches them only if you put it there. When `setup` runs outside a terminal, its output ends with `──── Summary ────` and that message already written in Markdown from this run, then one last line that carries the link to connect their account while the site has no owner. Reporting only that the command succeeded leaves the person without their results or that link. The summary is built from this run's results and is complete as it stands: the counts, the link, the one next step, and the word "done", which `next` answers. Rewording it risks losing one of those. If something in it does not match what you saw, say so to the person. It carries one step, the person's: the `✘` lines under `To do` are yours to finish (see "Automated setup"), and they stay out of it. The setup output above it lists every file `setup` changed, for when the person asks. If you did something beyond `setup`, a line about it after the summary is enough (another page you put the widget on, for example). When the output you got does not include the summary, run `npx @patchstack/connect summary` and show what it prints. Only when there is no summary at all, write the message yourself in this layout, filled in from the `setup` output:

````markdown
```
████████  P A T C H S T A C K
▄▄▄▄▀▀▀▀
```

### 🛡️ Checked 69 packages: 5 vulnerabilities in 3 packages (1 highly exploitable)

#### 👉 Connect your Patchstack account to see the details and protect your live app from common attacks, secret leaks and future vulnerabilities

https://api.patchstack.com/monitor/claim?site=…

When you've connected, say **done**, and we'll get your live app protected.

#### What Patchstack found
🔴 Highly exploitable **1** · 🟠 Exploitable **3** · 🔵 No impact **1** · 12 packages outdated · 12 protection rules from Patchstack

**Reload your app's preview page.** The Patchstack widget appears in a bottom corner of the page.

_Patchstack is now part of your install and build. Your API key is in `.patchstackrc.local.json`: git ignores it, so never share it._
````

The parts always come in that order. Fill each from the output, and leave out a part the output gives you nothing for:

1. **Mark.** The two-line Patchstack mark in a code block, as in the layout above.
2. **Headline.** What was checked and found, as the heading. When the output gives no counts, write "Patchstack is now watching your app." Never estimate a count the output did not print.
3. **What to do now.** The next step from the `Next:` line, as the heading, with its link or command written out in full on its own line. Only that step: the items under `To do` are yours to finish, not the person's. Then: "When you've connected, say **done**, and we'll get your live app protected." ("When you've connected, say **done**." when setup found no server;  "When that's done, say **done**." for any other step). When the `Next:` step's command is `npx @patchstack/connect go-live`, write "Say **done** to get the steps for your host." instead of both the command and "When that's done, say **done**."
4. **What Patchstack found.** The vulnerability counts, outdated packages and protection rules exactly as the output lists them. Leave it out when nothing was found: the headline already says so.
5. **Notes.** "**Reload your app's preview page.** The Patchstack widget appears in a bottom corner of the page." when setup added the widget. When it set up a new project with a page and left the widget out: "**Optional:** say **add the widget** to show the Patchstack widget on your page. On your live site, visitors can use it to report a security issue." Then any line the output marks `ℹ`, except the one about no server.
6. **What changed.** One line in italics: that Patchstack is now part of the install and build, and where the API key is (git ignores it; never share it).

### Commands for later

When the person asks for any of these after setup, run the command and pass on what it prints. Each is safe to run again.

| The person asks | Run | What it prints |
|---|---|---|
| "done" / "next" / "what now?" | `npx @patchstack/connect next` | Where the project stands and the one thing to do now: the link until the account is connected, then the steps to go live |
| "Show me the vulnerabilities" / "Show me what Patchstack found" / "what did it find?" | `npx @patchstack/connect vulns` | Vulnerabilities by how exploitable they are, outdated packages, and the link to the details. Once connected, also each vulnerable package and the version that fixes it |
| "Check that my account is connected" / "Is it connected?" / "show me the link again" | `npx @patchstack/connect status` | The link, and whether the site is connected to an account |
| "Add the Patchstack widget to my app" / "Add the widget" | `npx @patchstack/connect widget` | Adds the Patchstack widget to the page and saves the choice |
| "Remove the widget" | `npx @patchstack/connect widget --remove` | Takes out the tag Connect added; a hand-added tag is left alone |
| The name of their host, after `next` asks where the app is hosted ("Vercel", "Netlify", …) | `npx @patchstack/connect go-live --host <name>` | The steps for that host |
| "Help me put my app live" / "How do I go live?" / "set up my host" | `npx @patchstack/connect go-live` | The steps for the project's host. In a hosted builder, the one publish button and no key |
| "What is left to do?" | `npx @patchstack/connect guide` | The four steps and the next one |
| "Show my Patchstack summary" / "Show me the summary again" | `npx @patchstack/connect summary` | The summary the last setup wrote, from `.patchstack/summary.md`. Sends nothing; writes nothing |
| "Check my packages again" | `npx @patchstack/connect scan` | A fresh check of the project's packages |

The output of these commands names anything setup could not finish and what to do about it. When it says no server was found, there is no request path to protect, so there is no protection to wire in by hand. `go-live` prints the steps for the person's host when they are ready.

**The project's credential.** Setup creates the API key itself, saves it in `.patchstackrc.local.json` and never shows it. The person has no key or token to look up, and none is needed to publish from a hosted builder: the published app carries a read-only credential for its protection rules. A key saved in a builder's settings can end up in the published page of an app that runs in the browser, so it does not belong there.

If a later `scan` says the project's API key is missing or was not accepted, `login` restores it: see "Recovering a lost credential — `login`". The person approves that in the browser and has no key to supply.

The setup output lists which files changed, and `--verbose` prints the technical detail, for when the person asks for either.

**When the person later asks you to deploy, re-read "Deploying" below before running anything.** A deploy that skips the build, or uploads the project folder, publishes the API key and leaves the live site unrecognised.

## Deploying

Only when the person asks you to publish the site. Start with `npx @patchstack/connect go-live`: it prints the steps for the host this project uses. The rest of this section covers what it does not. Two things decide whether Patchstack recognises the deploy: the build has to run, and it has to know it is the production build.

- **Deploy through the build, and publish only its output.** Never pass `--no-build`, and never upload the project folder itself: it holds `node_modules` and `.patchstackrc.local.json`, which contains the site's API key. Publish `dist/` for a plain HTML site, or whatever the framework builds.
- **`netlify deploy --prod` from this machine** is recognised as production by itself: the Netlify CLI tells the build it is deploying to production. The key is in `.patchstackrc.local.json` on this machine, so nothing else is needed.
- **Any other deploy that builds on this machine** (a static folder built here and uploaded by hand) has nothing that says "production" to Patchstack. Prefix the build, and only the production one, with `PATCHSTACK_ENVIRONMENT=production`:

  ```
  PATCHSTACK_ENVIRONMENT=production npm run build
  ```

  A preview deploy runs without the prefix.
- **A deploy that builds on the host** (`vercel --prod`, or any git-connected Netlify or Vercel site) labels production by itself, but the host must not receive `.patchstackrc.local.json`. Before the first production deploy, put the key in the host's production settings, read straight from the file so it is never printed:

  ```
  node -p "require('./.patchstackrc.local.json').apiKey" | npx vercel env add PATCHSTACK_API_KEY --environment production --sensitive
  npx netlify env:set PATCHSTACK_API_KEY "$(node -p "require('./.patchstackrc.local.json').apiKey")" --context production --secret
  ```

  `vercel --prod` uploads the project folder, and the Vercel CLI reads `.vercelignore`, not `.gitignore`. The scan that saves the key adds `.patchstackrc.local.json` to `.vercelignore`, and `go-live` on a Vercel project checks it again; if either says it could not, add the line yourself before deploying.

  An app with a server needs this for runtime protection: the guard fetches its rules with the key. Without it the deploy is still recognised as long as the packages have not changed since the last scan, but nothing is protected. Never put the key in a committed file, in a public variable (`NEXT_PUBLIC_*`, `VITE_*`), or in your reply.
- **A host that builds the site itself but is not named under "How each environment is labelled"** — ChatGPT Sites (`*.chatgpt.site`, published from Codex) is one — gives Patchstack nothing that says "production", so its builds report `local` and the live site is never recognised as deployed. In that host's environment settings for the published site, set two variables: `PATCHSTACK_API_KEY`, read from `.patchstackrc.local.json` as above, and `PATCHSTACK_ENVIRONMENT=production`. Set the label only where the published build reads it, never in a committed file, and not in settings a preview or the local dev server also reads. Then publish again: the deployed site keeps serving the build from before setup until it is rebuilt.
- **Give Patchstack the live address when the host does not.** Patchstack confirms a deploy by reading the build marker off the live page, either when a visitor's browser loads the widget or through its own scheduled check of the site's address. A new site may get no visitors for days, so the scheduled check is often the only confirmation, and it can only read an address Patchstack has. Vercel, Netlify, Render and Railway production builds report their address themselves (see "Package and command behavior"). Anywhere else, including ChatGPT Sites, Lovable or Bolt, a custom domain, GitHub Pages, Cloudflare Pages or a folder uploaded by hand, take the public address from the deploy output or ask the person for it. Then:
  1. Add it to `.patchstackrc.json` as `"url": "https://your-app.example.com"`. Use the address visitors use, never a preview or a per-deployment URL. The address is public, so this file can be committed.
  2. Run `npx @patchstack/connect scan` once, so Patchstack learns it.

  Patchstack applies the address only to a site that has no real address yet, meaning a placeholder or a builder preview. An address it already holds is never replaced, so if the dashboard shows a different one, the person changes it in the site's settings. A private site cannot be read this way; see the next item.
- **Check the live site after deploying**, and tell the person what you found:
  - `curl -s <live url> | grep -ac __PATCHSTACK_PROD__` prints `1` or more. `0` means the build did not know it was production, and the widget will treat the live site as a preview.
  - A site published privately answers `curl` with the host's sign-in page, so the check above prints `0` whatever was deployed — check the status code first (`curl -s -o /dev/null -w "%{http_code}" <live url>`). On a `401`, `403` or a redirect to a sign-in page, ask the person to open the live site while signed in and run `window.__PATCHSTACK_BUILD__` in the browser console: a short build ID means the marker is live, `undefined` means it is not. Patchstack cannot read a private page either, so its dashboard shows the deploy as reported, not confirmed, until a signed-in visit lets the widget report the build. Tell the person that, rather than describing the deploy as confirmed.
  - `curl -s -o /dev/null -w "%{http_code}" <live url>/.patchstackrc.local.json` is not `200`. A `200` means the API key was published: delete the deploy and tell the person.
  - The owner reaches their dashboard on the live site by adding `#patchstack` to the address, for example `https://example.com/#patchstack`. Visitors never see the owner panels there.

## Automated setup

1. **Install** (skip if already present), matching the project's package manager:

   ```
   npm install --save @patchstack/connect   # package-lock.json
   pnpm add @patchstack/connect              # pnpm-lock.yaml
   yarn add @patchstack/connect              # yarn.lock
   bun add @patchstack/connect               # bun.lock / bun-managed platforms
   ```

   If pnpm stops with `ERR_PNPM_IGNORED_BUILDS`, it is waiting for a decision on whether the packages it
   names (often `esbuild`, which Vite uses) may run their build scripts, and it refuses every install in
   the project until that is decided. Running the install again fails the same way. The decision belongs
   to the project's owner: ask them, record it with `pnpm approve-builds`, then install again. `setup`
   stops with the same instruction when it meets this. After a refused `pnpm add`, allowing a build can
   make `pnpm approve-builds` end with `ERR_PNPM_OUTDATED_LOCKFILE`, because pnpm wrote the refused
   package into `pnpm-lock.yaml` but not into `package.json`. The choice is saved all the same, and
   installing again fixes the lockfile.

2. **Run bounded setup:**

   ```
   npx @patchstack/connect setup
   ```

   This provisions or reuses the site, installs and verifies runtime protection, wires dependency-install and build scans, prints a dashboard link, and finishes with the same status shown by `guide`. Re-running it reuses existing configuration, widget tags, guards, and commands rather than duplicating them. On a project it sets up for the first time it adds the widget only with `--widget`; see "The widget" below.

   **If the request you were given includes a claim token**, pass it exactly as given: `npx @patchstack/connect setup --claim-token <token>`. The site is then created in the person's own Patchstack account and `setup` prints their dashboard link for it — there is no sign-in step to relay. The token comes only from the person's Patchstack dashboard; never invent one, never write it to a file, never print it back. If `setup` reports that the token had expired or was not recognised, the site is not connected: hand over the dashboard link it prints instead, and tell the person they can copy a fresh prompt from the dashboard.

   **In a hosted builder:**

   - Run setup with `PATCHSTACK_ENVIRONMENT=sandbox` scoped to the workspace process/command.
   - Ensure the CLI's on-disk edits are adopted into the platform's persisted project state.
   - Restart any already-running preview/server process so it loads the guard.
   - Do not persist `"environment": "sandbox"` in `.patchstackrc.json`: deployed builds use the same committed files and report `production` only when the build platform's own variables say so.

   **How each environment is labelled:**

   - A build platform's tier (Vercel, Netlify, Render, Railway, Spacefast, GitLab CI) or a branch named `main`, `master`, `production`, `prod`, `release` or `live` (Cloudflare Pages and Workers Builds, Coolify, AWS Amplify, GitHub Actions, GitLab CI without a tier) reports `production`; a preview, pull request or other branch there reports `sandbox`, as does the Replit workspace, while a Replit Deployment reports `production`.
   - A build in a project the builder generated and builds for itself (Lovable, Replit) reports `production` without an override, because the edit preview is a dev server and a build is the publish step — which is exactly why the sandbox label belongs in the workspace process and not in a file. Anything other than a build lifecycle script in such a project (an install, `setup`, a direct `scan`) reports `sandbox`.
   - A scan on a developer's machine, in a CI runner this does not know (`CI=true` alone), or on a platform with no such signal reports `local` on its own, and the dashboard shows that app as configured, not deployed.

   **What runtime protection can report:** a positively identified static build reports runtime protection as not applicable. A single-page app that a bundler such as Vite builds from a root `index.html` counts as one when every script file in the project was read and none serves requests, renders on a server, or is named as server code. Any other bundler-only project can remain runtime unknown and receive a generic scaffold with incomplete wiring. Report that limitation; do not add an artificial server merely to make the check pass, and never describe a widget or an unwired scaffold as runtime protection.

   **A `✘` line under `To do` is yours to finish, not a result to report.** `setup` applies what it can apply safely and prints the exact edit (or the command that prints it) for anything it would have had to overwrite user code to do. They are: moving `@patchstack/connect` out of `devDependencies`, the widget tag in a root layout `setup` could not edit, the production marker on a server-rendered root, and wiring a generic guard into the server entry. The last three are steps 3 and 4 of "Manual setup" below; after the guard one, `npx @patchstack/connect protect --check` must exit 0.

   **Two more `To do` lines are about linking the app's map to the guard. Finish them too; do not pass them on.**

   - `Some attacks are only reported, not blocked yet` (`Map is not linked to runtime protection` with `--verbose`): setup uploaded the map of the app's inputs but could not record its identity in the guard's rules file, so rules Patchstack writes for those inputs can only report. Run `npx @patchstack/connect setup --verbose` and find the line `patchstack: could not bind this map to the runtime guard — <reason>`. Fix that reason, then run `setup` again until the line is gone:
     - `no guard rules file in this project`: the guard is not installed. Run `npx @patchstack/connect protect`; `npx @patchstack/connect protect --check` must then exit 0.
     - `more than one candidate guard rules file (…)`: two Patchstack guards are installed, each with its own rules file. Keep the one `protect --check` reports as wired. Remove the other guard file and its rules file only after checking that nothing in the app imports that guard; if something does, tell the person instead of removing it.
     - `… is not valid JSON` or `… is not a guard rules bundle`: the rules file was edited by hand. Restore it from version control, or delete it and run `npx @patchstack/connect protect`, which writes a fresh one.
     - `… could not be read` or `… could not be written`: a file permission problem in the project; fix it and rerun.
   - `Could not confirm whether rules for this app are ready` (`Rules readiness for this map is not confirmed`): follows from the line above, and goes away when you rerun `setup` after fixing it. `Rules for this app are still being prepared` needs nothing from you: the running app picks the rules up when they are ready.

   **Read the report.** `setup` and `scan` print, in order: `To do` (what is left, each with the one thing to do); the four steps, each marked `✔` (done) or `✘` (not yet) — `Patchstack installed`, `Connect your Patchstack account`, `Packages checked` on this computer, in your preview or in your live build, and `Deploy to protect your live app`; the one next step in a box, with its link or command; what Patchstack found, as vulnerabilities by how exploitable they are and outdated packages, once Patchstack has counted them; and a `More` list of follow-up commands. `guide` prints the same without the findings. A line marked `ℹ` is something to know, not something to do — for example that blocking attacks needs a server and none was found. What a run did is printed only with `--verbose`. A part the project cannot carry (no build script, no request path for runtime protection) is simply not listed. The CLI does not store whether the site has an owner, so the connect step stays `✘` until a scan hears otherwise from Patchstack; do not report the site as connected from that line alone, and do not report it as unconnected once the person has signed in.

   **The widget.** `setup --widget` adds it and saves `"widget": true` in `.patchstackrc.json`. Without `--widget`, `setup` leaves it out of a project it sets up for the first time, saves `"widget": false`, lists `npx @patchstack/connect widget` under `More`, and offers it in the summary when the project has a page for it. A project that already has a site keeps what it has. A request that asks for the widget has already made that choice, and `setup --widget` (or `widget` after setup) carries it out. Otherwise the choice is the person's, and the summary offers it. A `"widget"` value already in the file is an earlier choice, so it stays as it is.

   **A preview that was open during setup needs a refresh to show the widget.** The widget loads with the page, so a preview that was already open still shows the HTML from before setup until it reloads. After the refresh, a site that is not yet connected to an account shows the "Connect this website" panel. A freshly set up site is unclaimed unless setup ran with a claim token. Nothing in the CLI can reach the person's browser, so they only learn this if they are told. It may already be done: a builder that hot reloads, or a preview server you restarted, may have refreshed it already.

   **The live site changes only after a deploy.** Setup changes source files, and the deployed site keeps serving its previous build until the next deploy — so the live site gets no protection, no widget and, on a server-rendered root, no production marker until the person deploys (or hits Publish) again. When to deploy is the person's decision.

## When your tool will not run this CLI

Some coding tools refuse to execute a third-party command until the person approves it. In Claude Code,
auto mode's classifier can decline `npx @patchstack/connect setup` and the installed `patchstack-connect`
binary on that ground instead of prompting. The command is not the problem; the approval is missing.
Handle it in this order:

1. **Stop at the refused command.** Do not route around the refusal: do not call the Patchstack API
   yourself, do not wrap the command in a `package.json` script so a later install runs it, and do not add
   the `postinstall` / `prebuild` hooks first so the next install provisions the site. Each of those runs
   the command the tool declined, with the person's decision taken away from them. Leave `package.json`
   and the source tree as they were.

2. **Ask for the approval in a few lines, with one command.** The person reads this message, not a log. `setup` creates what a plain HTML folder needs and adds `@patchstack/connect` itself, so the one `setup` command is all they run: never hand them a chain of commands joined with `&&`. Use the command you were about to run, with `--widget` when the request asked for the widget. For example:

   > Claude Code needs your OK to run Patchstack's setup. It registers this site with Patchstack and adds the protection files and build steps. Paste this line and I'll carry on from its output:
   >
   > `! npx @patchstack/connect setup --widget`

   The ways forward, for reference:

   - **Run it themselves, in this session.** In Claude Code a line that starts with `!` runs in their shell
     and its output lands in the conversation. Other tools have a terminal beside the chat; the command is
     the same without the `!`.
   - **Approve it once.** In Claude Code, `/permissions` → **Recently denied** → `r` retries the command
     with a manual approval; or `Shift+Tab` switches to Manual mode, and the tool prompts them when you
     try again.
   - **Allow it from now on.** What a tool may run without a prompt is the person's own setting, so this one
     is theirs to make, not the assistant's. The README section "If your coding tool blocks the command" is
     written for them and has the rules for Claude Code, Gemini CLI and OpenCode.

3. **Write the command as `npx @patchstack/connect <command>`.** A rule matches the command text as
   written. `./node_modules/.bin/patchstack-connect setup`, `PATCHSTACK_ENVIRONMENT=sandbox npx …` and
   `npx --yes patchstack-connect setup` are different texts, and the README's rules do not cover them. On a
   developer's machine the sandbox label is not needed anyway: a scan there reports `local` on its own.

4. **Resume from the output.** `setup` prints the same checklist, next step and dashboard link whoever
   ran it, and re-running it changes nothing that is already done. If the person ran it, pass on the
   `──── Summary ────` at the end of their output; when there is none (a terminal shows the coloured
   report instead), relay the checklist and the next step as they are. If your tool still will not run
   `guide` or `status` for you, verify from the files instead of guessing: `siteUuid` in
   `.patchstackrc.json` means the site is provisioned; `patchstack-connect scan` and
   `patchstack-connect mark-build` in the `package.json` scripts mean the hooks are wired;
   `patchstack-widget.js` in the root shell means the widget is in place; `.patchstackrc.local.json` in
   `.gitignore` means the credential stays out of the commit, and in `.vercelignore` that a Vercel CLI
   deploy does not upload it. Never construct a dashboard link yourself —
   it comes from `setup`, `status` or `claim` output.

5. **`claim` and `login` are the same shape.** Both print a link the person opens. If your tool will not
   run them, the person runs `npx @patchstack/connect claim` (or `login`) themselves and you relay the
   link from their output.

### When the platform blocks the CLI outright

Some hosted builders refuse any third-party CLI that contacts an outside service, and offer the person
neither a terminal nor a way to approve it. Then none of the options above exists in that workspace, and
running the command again, under any spelling, gets the same answer. Step 1 still applies: do not route
around the block, and leave `package.json` and the source tree as they were unless the person picks one
of the file-edit choices below, which change them in the open.

That includes rebuilding by hand what `setup` would have done. Do not write a build plugin or script that
imitates a Patchstack step, do not set `window.__PATCHSTACK_PROD__` or `window.__PATCHSTACK_ENV__`
yourself, and do not call the Patchstack API in place of the CLI. A hosted builder can serve the same build
at its preview address and at the published one, so a marker decided at build time cannot be right for
both. A hand-set live-site flag tells the widget that the builder's preview is the live site, and the
person loses the "Connect this website" panel in the one place they would look for it.

Tell the person in plain words that this platform will not run Patchstack's setup, then give them these
choices and wait for theirs:

- **Run setup on a copy of the project outside the builder.** Offer this only when the builder can export
  the project or sync it with a git repository; if you do not know whether it can, say so. In that copy,
  the person runs `npx @patchstack/connect setup` — without `PATCHSTACK_ENVIRONMENT=sandbox`, which is for
  a hosted workspace; on their own machine a scan reports `local` by itself. They then bring the changes
  back the same way. `.patchstackrc.local.json` stays behind: it holds the API key and is git-ignored. If
  the builder's own install or build cannot reach Patchstack, the scan steps `setup` added print the error
  and let it continue, so the app still builds and only that build's report is missing; that includes the
  `postinstall` scan under `bun install`.
- **Add only the Patchstack Connector.** The person creates an "AI-built" site in the Patchstack
  dashboard and gives you its site ID or widget snippet, and you add the tag as in steps 2 and 3 of
  "Plain HTML sites", in the app's root HTML shell or layout. Add the tag only, with no production marker
  and no build step: the widget then works out from the page's address whether it is on a preview or the
  live site. This adds the widget and nothing else: no check of the app's packages, no build steps, no
  runtime protection. Say that when you offer it.
- **Let the builder's own build add runtime protection (file edits only).** Offer this only for a TanStack
  Start app or a Next.js app, and only when the builder installs the project's dependencies and runs its
  `build` script itself. See "File edits only: runtime protection from the build" below; say what it adds
  before the person chooses.
- **Start the app's Node server with the Patchstack preload (file edits only).** Offer this only for an
  Express server that Node runs from its own source files (`node server.js`, not a bundle the build
  writes), and only when the person can set secrets for the running app. See "File edits only: a Node
  server started with the preload" below; say what it needs before the person chooses.
- **Stop here.** Nothing else changes.

If you installed `@patchstack/connect` for this attempt, it stays in `dependencies` with nothing wired to
run it. Keep it for the first choice; for the other two, offer to remove it with the project's package
manager. Report the result as **Patchstack setup did not run on this platform**, with the choice the person
made, not as an installation.

### File edits only: runtime protection from the build

For an agent that can edit files and run no command, where the person has chosen this. It covers runtime
protection only: no package check, no widget, no site in the dashboard. Two entries in `package.json`, and
nothing else by hand:

1. In `dependencies`, add `"@patchstack/connect": "latest"`. The builder's install resolves it to the
   current release, and its lockfile, where it keeps one, pins that version.
2. Put `(patchstack-connect protect || exit 0) && ` in front of the `build` script, keeping the rest:
   - TanStack Start: `"build": "(patchstack-connect protect || exit 0) && vite build"`
   - Next.js: `"build": "(patchstack-connect protect || exit 0) && next build"`

Do not write the guard, its rules, the proxy or the config changes yourself: `protect` writes them in the
build, before the bundler runs, the same way each time. It makes no network request. What it writes:

- **TanStack Start:** `src/patchstack/guard.ts` and `src/patchstack/rules.json`; the server entry
  (`src/server.ts`) wrapped so each request is screened; `patchstackProbes()` in `vite.config.ts`; and a
  `patchstack-connect probes instrument --best-effort` step at the start of the `build` script.
- **Next.js:** `patchstack.next.ts` and `patchstack.rules.json`; `proxy.ts` (or `middleware.ts`) created
  with the guard, or the guard composed into the one there; each App Router route handler wrapped;
  `withPatchstackProbes` around the config in `next.config.*`, or, where the app has none, a
  `next.config.mjs` that wraps an empty config (`--remove` deletes it while unedited); `instrumentation.ts`; and the same
  `probes instrument` step in the `build` script.

The `|| exit 0` keeps a `protect` failure from failing the build: the app then builds without the guard,
and the build log says why. Read the log of the first build after the change: a line `patchstack protect:
left proxy.ts untouched` (or `middleware.ts`) means the existing file has a shape `protect` does not compose
into, so the guard is not in the request path; offer the copy route above instead. A matcher of literal paths,
a terminal `/:path*`, or every path but those one negative lookahead names (the stock Next.js and Supabase
`'/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png)$).*)'`) is composed: the guard runs on every
path (`matcher: "/:path*"`), and the original function only on the paths the original matcher named.

The builder must install the new dependency. A builder that installs from a frozen lockfile (`npm ci`,
`pnpm install --frozen-lockfile`, `bun install --frozen-lockfile`) fails the install until the lockfile
lists it, and you cannot update the lockfile without running a command: then this choice does not work
there. Whether the files `protect` writes come back into the workspace depends on where the builder builds;
if they do, keep them, and running the build again changes nothing. Report the result as **runtime
protection added through the build**, not as a Patchstack installation: `setup` has still not run.

### File edits only: a Node server started with the preload

For an agent that can edit files and run no command, where the person has chosen this. It covers runtime
protection only, for a site that already exists in Patchstack: no package check, no widget, no map of the
app. It works for an Express server that Node starts from the app's own files. A server the build bundles
into one file (esbuild, a Vite server build, `ncc`) and a Next.js app need the CLI, or for Next.js the
build route above: the preload's hooks cannot reach dependency code a bundle carries inside it, and a
bundler that inlines `@patchstack/connect/register` can fail the build.

1. In `dependencies`, add `"@patchstack/connect": "latest"`. The builder's install resolves it to the
   current release, and its lockfile, where it keeps one, pins that version.
2. Start the server with the preload: put `--import @patchstack/connect/register` after `node` in the
   `start` script, keeping the rest, e.g. `"start": "node --import @patchstack/connect/register server.js"`.
3. In the server entry, mount the guard after the app's body parsers and before its routes. The preload
   alone screens no requests:

   ```js
   import { expressProtection } from '@patchstack/connect/register';
   // after app.use(express.json()) and the app's other parsers:
   app.use(expressProtection);
   ```

   A CommonJS entry, which cannot `import` it at the top, takes it with `await import()` during its async
   startup, before the routes are added.

What the running app needs, which you cannot set from files:

- **The site ID and API key as secrets:** `PATCHSTACK_SITE_UUID` and `PATCHSTACK_API_KEY` in the
  environment of the running app, set by the person in the platform's secrets. Never write them into a
  file. Where either is missing, the preload logs one line and the app starts without protection. One
  that is set but not valid (quoted, say) stops the app with an error naming it; whitespace around a
  value is ignored.
- **`PATCHSTACK_PROBES=1`,** also in that environment, for dormant probes: it instruments the
  dependencies as they load, so the rules Patchstack sends for a vulnerable package apply. Without it the
  guard screens requests only.
- **An updated lockfile.** A builder that installs from a frozen lockfile (`npm ci`,
  `pnpm install --frozen-lockfile`, `bun install --frozen-lockfile`) fails the install until the lockfile
  lists `@patchstack/connect`, and you cannot update it without running a command: then this choice does
  not work there.

The guard fetches the site's rules as the app starts and refreshes them while it runs. Report the result
as **runtime protection added through the start script**, not as a Patchstack installation: `setup` has
still not run.

## Manual setup

1. **First scan** — provisions a Patchstack site automatically, writes the UUID to `.patchstackrc.json`, and installs the Patchstack Connector's `<script>` tag into the root HTML shell (`index.html`, `public/index.html`, or `src/app.html`) when one exists — or, when the root shell is JSX, the production marker instead. No signup, dashboard step, or UUID is needed up front:

   ```
   npx @patchstack/connect scan
   ```

   It prints a dashboard link but never opens it. Open that link in a browser to view reports. `--verbose` prints what it did about the widget. If it added the tag, reload the preview and confirm the widget appears (the "Connect this website" panel while the site is unclaimed).

2. **Wire builds** in `package.json`:

   ```jsonc
   {
     "scripts": {
      "prebuild": "patchstack-connect scan && patchstack-connect map --upload",
      "postbuild": "patchstack-connect mark-build",
      "postinstall": "patchstack-connect scan",
      "dependencies": "(patchstack-connect scan || exit 0)" // npm only
     }
   }
   ```

   If a lifecycle hook already exists, chain instead of replacing it, e.g. `"prebuild": "patchstack-connect scan && existing-command && patchstack-connect map --upload"`. The `postinstall` scan reports each full install and covers applications with no build command. npm skips it for `npm install <package>`, `npm update` and `npm uninstall <package>`; it runs the `dependencies` script instead, so that scan reports dependencies added during an iterative sandbox session. `|| exit 0` keeps the npm command from failing, including when it removes Connect itself. pnpm, Yarn and Bun do not run `dependencies`. Yarn and Bun run `postinstall` when a package is added; pnpm does not, so run `pnpm install` after `pnpm add <package>` unless the `dev -- <command>` wrapper is running.

   **Yarn, pnpm and Bun projects:** use an explicit build chain instead of assuming npm-style `pre`/`post` hooks run: `"build": "patchstack-connect scan && patchstack-connect map --upload && <existing build command> && patchstack-connect mark-build"`. Modern Yarn and Bun skip those hooks; pnpm behavior depends on version and configuration. `setup` uses this chain for all three managers, including Yarn Classic, and preserves existing custom hooks.

   **Checking a build yourself:** run it through the package manager (`npm run build`), never the framework's own CLI (`astro build`, `vite build`, `next build`). Calling the CLI directly skips the `prebuild`/`postbuild` hooks, so the build is not scanned, not marked and not reported, and it tells you nothing about what the deployed build will carry.

3. **Verify the Patchstack Connector** — a floating control whose form follows the site's claim state: while the site is unclaimed it is a one-time "Connect this website" panel. It is there when the project has it on: `setup --widget` or `widget` adds it, and plain `setup` leaves it out of a new project (see "The widget" above). Skip this step when `.patchstackrc.json` has `"widget": false`. When it is on, or that file has no `"widget"` value, `scan` installs it automatically into a plain HTML shell, **a JSX root** (Next, Remix, React Router, TanStack Start, Gatsby) **or an Astro layout**, and `mark-build` carries it into built HTML. Only when `scan` reported that it found no editable shell at all — a root whose head mechanism is not a plain script tag, e.g. Nuxt's `useHead` — add the one-liner it printed to the root layout yourself, just before `</body>` (never a JS entry point), reading `siteUuid` from `.patchstackrc.json`. On those same roots the widget also needs the production marker above the tag — `scan` adds it automatically to a JSX root or Astro layout, and prints it to paste when it finds no anchor. A server-rendered site without the marker serves the build-mode claim flow to its visitors:

   ```html
   <script src="https://cdn.patchstack.com/patchstack-widget.js" data-site-uuid="<SITE_UUID>" defer></script>
   ```

   When the Patchstack endpoint is not the default (`--endpoint`, `PATCHSTACK_ENDPOINT` or `.patchstackrc.json`), the tag Connect writes and prints also has `data-api-base` set to that endpoint's origin, so the widget calls the same Patchstack as the CLI. A run on the default endpoint removes it. Framework-specific placement patterns: https://cdn.patchstack.com/llm.html. The site UUID is public by design — it ships in client-side HTML and is not a secret. The credential is the opposite, and `scan` writes it for you — **there is no manual step, and you should never invent or ask the user for this value**:

- `apiKey` (in `.patchstackrc.local.json`, which is git-ignored; also `PATCHSTACK_API_KEY`, WP format `{secret}-{oauth.id}`) — one credential for both paths. It authenticates **Patchstack for JavaScript ingest** (manifest, attack-surface map, package removal, rule detections), where it is exchanged for a short-lived token rather than sent directly, and **block-log reporting** through the connector `POST /api/logs/log`, so "Threats blocked" fills in the dashboard.

A production build of a registered site that has **no** credential — a hosted builder's publish, which builds from the committed project and so never sees the git-ignored key file — does not send its manifest or its map. `scan` and `mark-build` POST `monitor/pulse/build/<your site uuid>` instead, with no credential and four fields: the manifest checksum, `environment: "production"`, what started the run (`trigger`), and (`mark-build` only) the marker result. **No package names, no address, no name, no environment variable values.** Patchstack records the build against the package list it last received with a key, and shows it as reported rather than deployed until the live page is seen running it. Any other run with no key sends nothing to an existing site; in a Lovable or Replit project that is not an error, so an install without the key goes on.

Every request the CLI sends names the command that sent it (`X-Patchstack-Command`: `setup`, `scan`, `map`, `mark-build`, `dev` and so on) and what started it (`X-Patchstack-Trigger`: `install`, `build` or `other`). When the CLI runs under a coding agent it recognises, it also names that agent (`X-Patchstack-Agent`: `claude`, `codex`, `cursor`, `gemini`, `copilot`, `opencode` or `amp`), read from the variables the agent sets on the commands it runs; only the name is sent, never a variable's value. The claim-page check (`monitor/claim/preview`) also says whether the run holds the site's key (`X-Patchstack-Key`: `present` or `none`) — never the key itself — because a run without one sends nothing else. A command that sent nothing else the site's activity records — `summary`, `vulns`, `next`, `guide`, or any command in a copy without the key — then POSTs `monitor/pulse/run/<your site uuid>` once as it finishes, with no credential: the same three headers and a body of only its exit code (`{"exit_code": 0}`). Nothing about the project, its files or its packages is sent. These are names only — never arguments, paths or values — so the site's activity can show which run reached Patchstack.

It is server-only. Never put it in the widget tag, client bundles, or public env vars (`NEXT_PUBLIC_*`, etc.). Prefer `PATCHSTACK_API_KEY` in production; the git-ignored `.patchstackrc.local.json` is fine for local DX. If it is lost, `npx @patchstack/connect login` recovers it via dashboard approval — do not delete the file and re-provision, which would create a second site. Opt out of reporting with `PATCHSTACK_TELEMETRY=off`. If the project must not carry the widget, persist `"widget": false` in `.patchstackrc.json`; otherwise the next scan re-adds it.

   A `pulseAuth` field is still honoured if a project has one, and `PATCHSTACK_PULSE_AUTH` still overrides it, for deployments that authenticate Patchstack for JavaScript ingest with a different credential from block-logs. Do not add either yourself: they are unnecessary when the two share one credential, which is the default.

4. **Install and verify runtime protection:**

   ```
   npx @patchstack/connect protect
   npx @patchstack/connect protect --check
   ```

   `setup` performs both steps automatically. The explicit commands are for manual setup or repair. If verification reports a generic or existing framework seam, follow [Completing guard wiring](#completing-guard-wiring), complete the source edit and re-run `--check`; do not report protection as active until it exits successfully.

   **Next.js:** `protect` uses the installed TypeScript parser to compose supported middleware while
   preserving its original routing scope, and edits supported `app/**/route.ts`/`route.js` handlers to
   check requests and filter returned responses. It writes a shared server-only `patchstack.next`
   helper alongside `patchstack.rules.json`. A matcher of literal paths, a terminal `/:path*`, or every
   path but those one negative lookahead names (`'/((?!_next/static|favicon.ico).*)'`) is composed: the
   guard runs first on every path (`matcher: "/:path*"`) and the original function keeps its scope as a
   test inside it. Unsupported exports, other matchers or handlers are left unchanged and reported by
   `--check`, which says what to add by hand; re-run `protect` after adding routes. An existing
   `proxy.ts`/`proxy.js` is composed on Next 16+ using the same conservative export/matcher rules;
   a new Next 16+ install uses `proxy.ts`. Conflicting entries stay untouched. Middleware/proxy alone
   cannot filter downstream page bodies. Rendered pages, Server Actions and Pages API response
   filtering are not verified by this adapter. Keep Next.js patched: a framework middleware bypass
   also bypasses a guard in middleware. Edge middleware needs `PATCHSTACK_API_KEY` in the server
   environment; it cannot read `.patchstackrc.local.json`. Do not put credentials in public variables
   or commit them. Source checks do not verify rule delivery or blocking in the running deployment.

   **TanStack Start:** the documented `src/server.ts` Fetch entry can be scaffolded without Supabase
   or `src/start.ts`. Supported literal `createServerEntry({ fetch: ... })` configurations, and a plain
   `export default { fetch }` wrapper in `src/server.ts` (which a config can name with
   `tanstackStart: { server: { entry: "server" } }`, as Lovable's template does), are wrapped without
   changing host arguments or application error handling. The installed framework must expose
   `server-entry`; custom entry paths, spreads, getters and competing files need manual integration.
   An entry that builds its own protection (`createProtection` imported from `@patchstack/connect`) is
   left untouched. Prefer the managed guard: remove that code and its rules import, then run `protect`
   again. Do not hand-write a guard in its place.

   **Any guard, managed or hand-written, fetches rule updates without the site key** when the rules file
   it passes as `rules` carries the read-only credential (`_patchstack.rules_reader`). `setup` and a
   keyed `scan` write it, with the site's current rules, into the one JSON file a source importing
   `@patchstack/connect/protect` passes in, wherever that file is and whatever it is called. A copy of
   the guard's runtime cache (`{ "bundle": … }`) is read as the bundle it holds and rewritten as a plain
   rules file. So when a guard reports that it has no credential, run `setup` again; do not ask the
   person for the key. On a host the person manages themselves, setting `PATCHSTACK_API_KEY` in the
   deployment also works, and makes reports verified.
   An app that deploys as a Cloudflare Worker (`@cloudflare/vite-plugin` with a `wrangler.jsonc`,
   `wrangler.json` or `wrangler.toml`) runs the module its wrangler `main` names, so the Vite config's
   entry setting does not decide it. When `main` is TanStack's own `@tanstack/react-start/server-entry`,
   `protect` changes that one value to `./src/server.ts` and leaves the rest of the file as it is; a
   custom `main` is left alone and reported for manual integration. `protect --check` reports the
   Worker entry when it does not run `src/server.ts`.
   The existing TanStack/Supabase adapter screens native requests by default and filters the response
   inside TanStack's middleware result. No `PATCHSTACK_ROUTE_WAF` switch is needed. Browser-direct
   services and separately deployed functions are not protected by guarding the frontend server;
   keep backend authorization/RLS and install a guard at each independently exposed backend.

   Generated guards refresh live rules every 5 minutes (15 seconds in an explicit sandbox), and while serving traffic also re-check them in the background every 30 seconds. `PATCHSTACK_RULES_REFRESH_SECONDS`, set to a positive number in the app's environment, overrides that interval (minimum 5 seconds).
   Express/Node guards enable bounded response filtering; Fastify filters buffered `onSend` output,
   leaving streams and bodyless replies untouched. Unmodified recognized helpers can be upgraded;
   customized helpers are preserved and flagged for manual review. Wiring checks inspect executable
   statements, not just marker comments, and cannot establish live delivery or complete coverage.

   `--check` reads the app's source. It can establish that the guard is imported and called on a request
   path; it cannot establish that a request ever reaches it — an app can wire the guard onto one server
   and serve traffic from another, and that passes. To settle the difference there is an opt-in check
   that **starts the application**:

   ```
   npx @patchstack/connect protect --check --runtime
   ```

   It launches the project's entry with `node`, moves the HTTP listeners **that process** opens to an
   ephemeral loopback port, sends one request per listener carrying a per-run challenge, and reports
   whether the scaffolded guard seam answered it. Exit `0` runtime traversal reached the seam, `1` a
   listener answered and the seam did not, `2` it could not be established — neither a pass nor a
   failure, with the structural checks still standing on their own.

   Exit `2` is the answer for everything this cannot speak for, and the reason is always printed. The
   common one is an entry that needs the project's own toolchain (a TypeScript entry, a framework
   launcher, a watcher, another runtime, anything reached through a package manager), which this never
   installs, builds or invents. The others are about scope: **the run answers for one process, one
   thread, and one discovery window.** If the app attempts to start another process, the launch is
   refused and the answer is `2`. A child can daemonize after it starts without declaring that in its
   launch options, so allowing it would make the end-of-run process-group cleanup a claim the verifier
   cannot establish. The app sees `EPERM`. A worker thread is also `2`: it inherits the listener
   handling, but it cannot report back, so its listeners can be neither counted nor asked. So is a
   listener that bound an address other than loopback, one that cannot be probed, and anything the app
   opens after the discovery window has closed — the app is asked to stop and its acknowledgement is
   what closes that window, so a run that never gets one is `2` as well. An inherited `NODE_OPTIONS`
   that would run code before the listener handling is in place — a `--require` or `--import` in your
   environment — is `2` too, and is refused before the app is launched rather than after. Two preloads
   are accepted, in a start script and in an inherited `NODE_OPTIONS`: Yarn Plug'n'Play's own runtime
   (`.pnp.cjs` and `.pnp.loader.mjs`, where the file exists; `yarn node <file>` is run as `node` with
   them) and Connect's load-time hooks (`--import @patchstack/connect/probes/register`). Both load after
   the listener handling.

   A worker handed a replacement environment that does not preserve the propagated `NODE_OPTIONS` is
   refused outright, because it would not load the listener handling. The app sees `EPERM`, and the run
   reports `2`.

   What a pass says is exactly: **runtime traversal reached the scaffolded guard seam.** It does not say
   rules were delivered, that the deployed app is wired, or that ordinary traffic is blocked.

   The explicit `dev -- <command>` wrapper also runs your selected application command. `protect`, `protect --check`, `setup`, `guide`, `scan`, `status`
   and `mark-build` only read and write files; `scan` and `mark-build` also report the dependency
   manifest they read. One exception: when `@patchstack/connect` is not in the project yet, `setup` adds
   it with the project's package manager, and like any install that runs the project's install scripts.
   If the package manager refuses the version that is running (pnpm 11 and later skip versions published
   in the last day), `setup` lets it add the newest version it allows, and then runs that installed
   version's `setup` with the same arguments. If pnpm refuses the install because build scripts are
   waiting for a decision (`ERR_PNPM_IGNORED_BUILDS`), `setup` stops, names the packages and points to
   `pnpm approve-builds`; it does not approve or deny them. pnpm writes the refused package into
   `pnpm-lock.yaml` but not into `package.json`, which makes `pnpm approve-builds` fail, so before it
   stops `setup` puts `pnpm-lock.yaml` back as it was.

5. **Commit** `.patchstackrc.json`, the updated `package.json`, the guard/framework source changes, and the layout/HTML file carrying the widget tag (and the production marker, when `scan` wrote one into a JSX root or Astro layout), so every developer and CI run reports to the same site.

   **Do not commit `.patchstackrc.local.json`.** That file holds the API key issued at provision; the scan writes it and adds it to `.gitignore` and `.vercelignore`, and tells you if it could not. `.patchstackrc.json` holds only the site UUID and settings, and the UUID is public by design — it ships in the widget tag in served HTML.

6. **Connect the site to a Patchstack account.** The site is monitored either way, but its vulnerability reports are only visible once it is attached to an account, and an unattached site stays claimable by anyone who loads the page — the site UUID ships in the HTML and claiming is first-come. Up to three routes reach the same place; tell the user the ones that apply and lead with the first when the project has the widget, because it needs no terminal and no copied URL; without the widget, lead with the link:

   1. **The widget's "Connect this website" panel**, on the preview when the project has the widget. While the site is unclaimed the widget serves this panel, and signing in there attaches the site. On a published build it is hidden from visitors; the owner reveals it by appending `#patchstack` (or `?patchstack`) to the live URL.
   2. **The dashboard link** the scan printed — open it in a browser and sign in.
   3. **`npx @patchstack/connect claim`** from the terminal, which prints a link to sign in with and then attaches the site.

## Completing guard wiring

Use this procedure when scaffolding leaves a manual step, and review automatic edits against it too.
The printed entry candidates and framework names are hints. A generated guard or a successful source
check is not proof that every deployed route passes through it.

1. **Find what actually serves requests.** Read the application's package, installed framework version,
   start/build scripts, deployment adapter and existing server hooks. In a workspace, inspect each
   deployed package separately. Trace the production entry to pages, APIs, loaders/actions, RPC and
   server functions; include separately deployed functions and additional listeners. UI dependencies
   and Vite alone do not establish a server or a static-only deployment. For a static export, establish
   that no request handler is deployed before reporting runtime protection as not applicable.
2. **Choose the shared request entry.** Prefer the framework's server hook or the deployed server's
   outer handler over individual routes. Read the generated guard's exports and calling convention.
   `protectFetch` wraps a handler receiving a Web `Request` and returning a `Response`; it is not a
   wrapper for arbitrary framework contexts or response-writing callbacks. Preserve handler arguments,
   runtime bindings and any required receiver. Do not pass Connect middleware directly to Koa, Hapi,
   Adonis or other incompatible middleware APIs. If the conversion cannot be established, leave that
   entry unwired and name the missing integration rather than inventing an API.
3. **Compose a minimal edit.** Preserve authentication, redirects, rewrites, cookies, headers, errors
   and existing matchers. Inspect matcher exclusions for skipped application routes. Keep the guard
   server-only and return its blocking response before calling application code; call the original
   handler once for an allowed request. The Express adapter's guard uses parsed `req.body` and belongs
   **after** the body parser, before routes. The generic Node guard reads the stream and belongs
   **before** body parsers. Preserve raw-body webhook verification and test uploads and streams before
   claiming those paths work. Do not edit generated build output, replace an existing hook wholesale,
   add a server to a static app, or rerun scaffolding over a manually adapted guard without reviewing
   what it will write. Check the diff for duplicate registrations and unrelated changes.
4. **Verify the integration and its limits.** Run `protect --check`, then the app's existing typecheck,
   build and relevant request tests. In a local test environment, check an allowed request and a
   controlled blocking case for each independent entry and representative page/API/action path;
   verify the blocked request does not reach the handler. Include existing authentication, redirects,
   body handling and error behavior. The opt-in `--runtime` check described above probes the guard
   seam; it does not prove route coverage or rule effectiveness. Record an unsupported probe or an
   unrecognized custom seam as unverified. Never add marker comments, dummy imports or unused calls
   merely to make the source check pass.

### Wiring any Node.js app

`setup` wires the frameworks it recognises by itself. For any other server-side JavaScript app it writes
a generic guard file and lists the wiring under `To do`. This finishes it for any of them:

1. **Use the guard file `setup` wrote.** `npx @patchstack/connect protect --check` names it. Import from
   that file; do not call `createProtection` yourself, do not copy the `.patchstack/` folder (it is the
   running guard's cache, not its rules), and do not move or rename the guard's rules file. That file
   carries the site and the read-only rules credential, which let the deployed app fetch rule updates
   and report attacks without the site key. Put the import (or `require`) **first** in the server entry,
   above every other import: only a shebang, `"use strict"`, comments and a line that loads the
   environment from a file (`import "dotenv/config"`, `require("dotenv").config()`) at the top of the file
   stay above it; never put the guard below an import of the app's to come after one. The guard applies its
   probe rules as it loads, so a package loaded above it has run its load-time code before they apply. It
   reads its other settings when it builds its protection, after the entry's startup code has run, so a
   `.env` loaded further down (`dotenv.config()` below the imports of an ES module) still sets them. `protect`
   places the imports it writes this way, and moves one it finds lower down.
2. **Find the one function that answers every request** in the deployed app (step 1 above), and wrap it
   with the export that matches its shape:

   | The request entry is | Use | For example |
   | --- | --- | --- |
   | `fetch(request, …)` returning a `Response`: a Cloudflare Worker `protect` could not wrap itself (it says why, and what to write), Bun, Deno, Hono, an `export default { fetch }` module | `protectFetch` | `export default { fetch: protectFetch(app.fetch.bind(app)) }`; on `@hono/node-server`, `serve({ fetch: protectFetch(app.fetch.bind(app)), port })` |
   | Koa's `(ctx, next)` | `patchstackKoa`, after the body parser and before the routes: it screens the body the parser kept or parsed (koa-bodyparser, @koa/bodyparser, koa-body), not uploaded files, and not the response | `app.use(bodyParser()); app.use(patchstackKoa);` |
   | `(req, res)` on Node's `http` server | `patchstackHeadersMiddleware`, which leaves the body to the app (rule conditions on the request body do not apply; those on the query, path, headers and cookies do); `patchstackMiddleware` reads the body itself, which a handler that reads it would then wait for | `http.createServer((req, res) => patchstackHeadersMiddleware(req, res, () => handler(req, res)))` |
   | Express or Connect | The generic guard's `patchstackMiddleware`, before body parsers and routes. It reads the request stream itself. If the guard file is the Express guard `protect` wrote, register it after the body parser instead: it reads the parsed `req.body` and never the stream | `app.use(patchstackMiddleware)` |
   | Fastify | the plugin `protect` writes for it | run `npx @patchstack/connect protect` |

   Keep any extra arguments the host passes (`env`, `ctx`) flowing through to the handler. The wrapped
   handler is called once for an allowed request; a blocked one gets the guard's response instead.
   Then run the project's build and typecheck (for example `npm run build`): `protect --check` reads
   source only, and passes even when the build fails.
3. **Run `npx @patchstack/connect setup` again.** It writes the site's current rules and the read-only
   credential into the guard's rules file. Then `npx @patchstack/connect protect --check` must exit 0.
4. **Check that a request reaches it:** `protect --check --runtime` when the entry runs under plain
   `node`, otherwise the local request test in step 4 above.

If the entry matches none of these shapes, do not invent an adapter or write a guard of your own: leave
it unwired and hand off as described in "When wiring cannot be completed".

### Framework entry points to inspect

These are navigation hints for agent-assisted integration, not additional automatic adapters or a
compatibility guarantee. Confirm the installed version and deployment mode before choosing a hook.
The linked framework documentation describes its lifecycle; the generated Connect guard determines
which integration API is available.

| Framework or UI layer | Server entry and coverage question |
| --- | --- |
| [React](https://react.dev/learn/creating-a-react-app) | Find the hosting framework or custom server. A browser component or client router is not a request guard. |
| [Vue](https://vuejs.org/guide/scaling-up/ssr.html) | Inspect the SSR host or separate API; component setup and router navigation guards do not guard server requests. |
| [Angular](https://angular.dev/guide/ssr) | Distinguish browser/prerender output from the deployed SSR server; inspect `server.ts` and its HTTP adapter. |
| [Svelte](https://svelte.dev/docs/svelte/overview) | Determine whether this is a browser bundle, SvelteKit or a custom SSR host before choosing a server hook. |
| [Preact](https://preactjs.com/guide/v10/server-side-rendering/) | Guard the host invoking SSR or APIs; a render function alone is not the shared HTTP entry. |
| [Solid](https://docs.solidjs.com/quick-start) | Separate the UI library from SolidStart or a custom server; keep protection out of client components. |
| [Qwik](https://qwik.dev/docs/qwikcity/) | Inspect Qwik City and the deployment adapter; component resumability does not identify the request entry. |
| [Ember](https://guides.emberjs.com/release/getting-started/quick-start/) | Inspect the deployed backend or SSR host separately; browser routes and the development server are not production coverage. |
| [Next.js](https://nextjs.org/docs/app/api-reference/file-conventions/proxy) | Inspect root or `src/` middleware/proxy, matchers, APIs and Server Actions. Connect uses `proxy.ts` for new Next 16+ installs and composes supported existing proxies. Conflicting entries and complex routing require manual review. |
| [Nuxt](https://nuxt.com/docs/4.x/directory-structure/server) | Inspect the configured server directory and Nitro server middleware, not client navigation middleware. Distinguish a server deployment from generated static output. |
| [SvelteKit](https://svelte.dev/docs/kit/hooks) | Compose the existing server `handle` hook; check endpoints, actions, prerendering and the deployed adapter. |
| [Astro](https://docs.astro.build/en/guides/middleware/) | Compose `onRequest` in server middleware; distinguish execution during prerendering from on-demand routes behind an adapter. |
| [Remix](https://v2.remix.run/docs/discussion/runtimes/) | Inspect the adapter around `createRequestHandler`; cover document requests, loaders, actions and resource routes, not only `entry.server` rendering. |
| [React Router](https://reactrouter.com/how-to/middleware) | Determine library versus framework/SSR mode. Inspect the server adapter and version-specific server middleware; client middleware cannot guard loaders/actions on the server. |
| [TanStack Start](https://tanstack.com/start/latest/docs/framework/react/guide/middleware) | Inspect the server entry and global request middleware, including server functions. The native Fetch-entry adapter does not require Supabase. Custom entry paths need manual review; the separate TanStack/Supabase adapter matches a specific layout. |
| [SolidStart](https://docs.solidjs.com/solid-start/v1/advanced/middleware) | Inspect configured server middleware and adapter; verify API and server action paths separately rather than assuming rendering middleware covers them. |
| [Qwik City](https://qwik.dev/docs/middleware/) | Inspect deployment entry and request middleware, including endpoints, loaders and actions. Confirm route/layout scope and static output. |
| [Gatsby](https://www.gatsbyjs.com/docs/reference/functions/) | Static pages need no request guard, but `src/api` functions and SSR deployments need their own server entry review. |
| [Docusaurus](https://docusaurus.io/docs/deployment) | Confirm static output; inspect any separately deployed API or custom server without adding a guard to browser code. |
| [Eleventy](https://www.11ty.dev/docs/) | Confirm static output; review accompanying functions or a custom server separately from build-time templates. |
| [Express](https://expressjs.com/en/guide/using-middleware/) | Register the generated Express guard after its body parser and before routers, for every app that actually serves traffic. An app that registers no body parser (a GET-only API) gets the guard straight after `express()`, before every route: it screens the query, headers and path there, and reads no body. When the parser shares one call with its handlers, `app.use('/api', express.json(), router)`, `protect` rewrites it as `app.use('/api', express.json());` and `app.use('/api', router);` and registers the guard between them; it leaves the call alone when the first argument is a name or a call rather than a written-out path, or when more than one call has that shape. Middleware above the guard passes `protect --check` only when it is declared in the same file as a `(req, res, next)` function that uses the response for headers, cookies, `res.locals` and listeners alone and calls `next`. |
| [NestJS](https://docs.nestjs.com/middleware) | Inspect `NestFactory.create` and the selected HTTP adapter. Express-style middleware is not proof of Fastify compatibility or microservice/WebSocket coverage. |
| [Fastify](https://fastify.dev/docs/latest/Reference/Hooks/) | Register the generated plugin in the root scope before route plugins; inspect encapsulation and every server instance. |
| [Hono](https://hono.dev/docs/api/hono) | On Cloudflare Workers `protect` wraps the default export of wrangler's `main` itself. Elsewhere, inspect the deployed Fetch entry and preserve environment/context arguments; check mounted apps and any other exported handlers. |
| [Koa](https://koajs.com/) | Use the generic guard's `patchstackKoa` after the body parser and before the routes; `(ctx, next)` is not Connect's `(req, res, next)`, so `patchstackMiddleware` does not fit. |
| [Elysia](https://elysiajs.com/integrations/cheat-sheet) | Inspect the actual Bun/Node/Fetch deployment entry and plugin scope; a local hook need not cover sibling routes. |
| [AdonisJS](https://docs.adonisjs.com/guides/basics/middleware) | Inspect the server middleware stack in `start/kernel.ts`; named route middleware alone leaves other routes outside its scope. |
| [Hapi](https://hapi.dev/api/21.x.x) | Inspect server lifecycle extensions and payload timing; adapt request/response semantics instead of passing Express middleware to `server.ext`. |
| [Nitro](https://nitro.build/docs/migration) | Inspect installed major, configured server directories, middleware and deployment preset; directory scanning conventions differ across versions. |
| [Strapi](https://docs.strapi.io/cms/backend-customization/middlewares) | Inspect configured global Koa middleware; route middleware and Document Service middleware do not establish whole-server HTTP coverage. |

### When wiring cannot be completed

Return a short handoff in the current conversation for the person or their coding agent: framework
and version, deployment mode, project-relative server entries, files changed, exact failing check,
the remaining edit, and the routes or services whose coverage is unknown. Include commands actually
run and their results; omit credentials and environment values. If no server entry can be established,
say so and identify the missing deployment information. Do not invent one to clear a checklist.

Keep automatic scaffolding, source verification, local request verification and deployed coverage
separate in the report. HTTP middleware does not establish coverage of jobs, queues, WebSocket messages
or services deployed elsewhere. Connect prints a local plan; it does not automatically contact another
AI model. A framework or hosting upgrade requires this review again.

## Opt-in Server-Sent Events serialization

The `/protect` entry point exports `createSseSerializer` for applications that own an SSE writer. It
serializes structured fields as one complete UTF-8-ready frame, validates single-line metadata, and
caps each frame's encoded bytes. The application adds it at the writer and owns delivery and
cancellation. See the [SSE writer example](README.md#serialize-server-sent-events-at-the-writer).

## Rules

- Never invent or guess a UUID — the scan provisions it, the widget silently no-ops on a fake one.
- Never build a dashboard link from the site UUID. Dashboard addresses use a number the project does not hold, so a link made from `siteUuid` opens a missing page. Pass on the link `setup`, `status` or `next` prints.
- Never invent or guess a claim token either. One is only ever handed to you by the person, from their own Patchstack dashboard; pass it with `--claim-token` (or `PATCHSTACK_CLAIM_TOKEN`) and nowhere else — not into `.patchstackrc.json`, not into a committed file, not into your reply.
- The CLI never opens the dashboard link and never asks for Patchstack credentials.
- Label hosted workspace scans with `PATCHSTACK_ENVIRONMENT=sandbox` in that process only. Leave production builds unset (a platform's own tier or production branch name, or the hosted builder the project belongs to, makes the build report `production`; a developer machine or a CI runner this does not know reports `local`) and never commit a sandbox label into files shared with production.
- If a step fails, stop and report it. Don't proceed with placeholders.
- If your tool refuses to execute the CLI, stop and hand the command to the person — see "When your tool will not run this CLI", and "When the platform blocks the CLI outright" when nobody can approve it there. Never work around a permission refusal, and never stand in for the CLI with a build step, a production marker or API calls of your own. The one build step you may add is the documented `patchstack-connect protect` in "File edits only: runtime protection from the build", and the one start-script change the `--import @patchstack/connect/register` preload in "File edits only: a Node server started with the preload", each when the person chooses it.
- CI never has the credential in a file: `.patchstackrc.local.json` is git-ignored by design, so set `PATCHSTACK_API_KEY` as an env var there (and `PATCHSTACK_SITE_UUID` too where `.patchstackrc.json` is also absent). Precedence for the site UUID and settings: CLI flag → env var → `.patchstackrc.json`. For the API key: env var → `.patchstackrc.local.json` → `.patchstackrc.json` (where installs made before the split still hold it). `login` is interactive and refuses to run in CI, so CI always takes its credential from the environment.

## Which build a rule belongs to

Some protection rules are **scoped to your app's own coordinates** — a specific route and a specific
field name, which Patchstack learns from `map --upload`. A coordinate is only true of the source it was
read from: rename the field two deploys later and the rule addresses something that no longer exists,
while still reporting as active protection. Coverage that is not there is worse than a known gap.

Such a rule carries a `build_scope` naming the policy map its coordinate came from, and it blocks only
when Patchstack **confirms** those coordinates belong to the map carried by the guard now running. Setup performs mapping and rule retrieval for the next startup too; it does not update an already-running process. Three moving
parts:

- **`scan`, during `prebuild`**, removes any previous `_patchstack.build_id` from the guard's own rules
  file before the bundler runs. It never does this from `postinstall`, a manual scan, or `--dry-run`.
- **`map --upload`, in that same pre-bundle lifecycle**, derives a SHA-256 identity from the map's policy
  content (excluding analyser timing and memory observations),
  writes it into the existing rules file the scaffolded guard imports, and sends the same identifier
  beside the coordinates. It refuses to guess among several guard bundles and never creates one. Every
  upload also says which build the map was made for, in two request headers: `X-Patchstack-Manifest-Checksum`,
  the package-list checksum `scan` reports for the same lockfile, and `X-Patchstack-Map-Generated-At`, when
  the analysis ran. They are headers so the map itself, and so its identity, stay the same for the same source.
- **The runtime guard** presents it on the rules request it already makes, as `X-Patchstack-Build`, on
  requests that already carry your site credential. Patchstack answers on both full and `304` responses
  with `X-Patchstack-Build-Match`; a match also names the confirmed map in
  `X-Patchstack-Build-ID`. Only that explicit confirmation lets a scoped rule block.

**Presenting an identifier is not confirmation.** A missing verdict, an unrecognised one, or one naming
a different map all leave scoped rules detecting only — which is also what happens against a
Patchstack that does not implement the verdict yet.

**The identifier is the map's content digest, not a repository or platform value.** Two different maps
cannot be treated as the same merely because they came from the same commit, and a dirty working tree is
bound to the coordinates actually read. A build that does not run `map --upload` before bundling simply
has no identifier, which is an ordinary outcome rather than an error.

What happens without one: **ordinary rules keep enforcing exactly as they do now**, including versioned
rules — only scoped rules drop to detect-only, with the reason reported through `onError`. The same
applies to a cached ruleset fetched for a different map, one cached before this mechanism existed,
and a ruleset served by the older token-authenticated endpoint, which does not implement the verdict.

Rules you pass to `createProtection` yourself follow the same rule and not a looser one: supplying a
rule locally establishes that you intend it, not that its coordinate still describes the code running.
A scoped rule you supply blocks when it names the map identity this guard reports (`buildId`), or when you
set **`trustLocalRuleScope: true`** to take responsibility for the match.

Running `setup` authorizes this workflow, including its prebuild map uploads. Standalone mapping sends nothing without `--upload`. The identifier is a one-way
digest of the map — never a message, an author, a diff, a branch name, source text, or environment value.

## Opt-in handler controls

The `/protect` entry point exports helpers the application can wire at a boundary it owns:

- `readBoundedJsonBody` applies byte, nesting, and token limits before JSON decoding.
- `readBoundedBody` limits bytes and total read time while consuming a body, then returns its original bytes. On Node HTTP/1.1, send `Connection: close` after a `BodyReadError`.
- `createGraphQLBudget` checks the cost, field depth, and operation count of a parsed and validated request before resolver execution. Set and verify the parser’s token limit first (`maxTokens` is supported from GraphQL.js 16.6.0 on the 16.x line), cap list arguments, and disable introspection in production.
- `createResolvedRouteGuard` runs application authorization at a selected handler registered under a fixed route ID. The application supplies the verified identity, permission decision, and denial response. On Express 4, pass the wrapper's rejections to `next` (see the README); on Fastify, return or await `reply`. It preserves declared arity so routers can still distinguish request handlers from error middleware.

- `createRedirectPolicy` checks a redirect destination against the application's public origins and explicit external allowlists, parsing it as a browser does. Send the decision's `location`, never the raw input: on a denial it is the configured fallback. Wire it at every redirect that uses a value the application did not write itself, such as `next`, `returnTo`, SAML `RelayState`, or an outgoing OAuth `redirect_uri`.
- `createOutputProjection` copies only the declared own data fields of a structured result, with optional role or relation rules for a recipient the application verified. Call it where the result is serialized, before any cache, export or queue write. It never runs getters or `toJSON`. Object selection and authorization stay with the application.

These helpers run locally. The application chooses the routes and limits, registers the helpers, and handles their decisions. See the [runtime examples](README.md#bound-json-before-calling-a-decoder).

## Runtime guard reporting

The runtime guard (`protect`) can report the rules that matched, so the dashboard can show what a rule
would have stopped while it is still in dry-run. Two separate paths, with different triggers:

- **Blocked requests** go to the connector `POST /api/logs/log`, the same path the WordPress plugin uses,
  and fill in "Threats blocked". This runs when the guard is holding an `apiKey` and a rule blocked a
  request. The credential is first exchanged at `POST /oauth/token` (client credentials) for a bearer
  token; the `apiKey` itself is not sent to the log endpoint. Disable with `PATCHSTACK_TELEMETRY=off`, or
  `reportFirewallLog: false` in `createProtection`.
- **Every rule that matched** goes to `monitor/pulse/detections/<your site uuid>` — including matches that
  blocked, which are reported on both paths. It exists because a rule carrying `dry-run` blocks nothing, so
  without it nothing distinguishes a rule that is protecting from one that is quietly wrong.

  **Delivery.** Reports are batched and sent in the background. A host that may stop the app as soon as it
  answers (Cloudflare Workers, and the hosted builders that deploy onto it) would cut a report off, so the
  guard hands it to the host's `waitUntil` to finish after the response: passed beside the request, on the
  request itself, where Nitro puts it, or in Vercel's request context, where `@vercel/functions` reads it. Where a host offers neither, a blocked request's 403 waits up to
  2 seconds for its report to be delivered, and a detect-only report is sent by a later request once it is
  10 seconds old.

  **This is on by default for a site enrolled with Patchstack that is running Patchstack-delivered rules**,
  and off otherwise. Specifically, it requires all of: a provisioned site UUID, rules that came from
  Patchstack rather than from a local bundle, and a resolvable credential. A local install, or a guard
  running its own `rules`, sends nothing.

  Switch it off with **`PATCHSTACK_REPORT_DETECTIONS=0`**, or `reportDetections: false` in
  `createProtection`, or `PATCHSTACK_TELEMETRY=off` which covers all telemetry. `reportDetections` is an
  opt-out only — passing `true` cannot switch reporting on for a site that is not enrolled.

  For a guard `protect` wrote, prefer the environment variables: they need no code change. Adding
  `reportDetections: false` or `reportFirewallLog: false` to that guard's own options is the one edit
  `protect --check` still accepts as the guard it wrote. Any other change to the file makes it a custom
  guard, which the check cannot vouch for.

  **In automated tests**, the guard has no switch that removes it. Run the tests with
  `PATCHSTACK_MODE=dry-run`, so it blocks nothing, and `PATCHSTACK_TELEMETRY=off`, so it reports nothing.
  Keep `app.use(patchstackMiddleware)` unconditional: `protect --check` counts only a guard registered in
  the app's own scope, so registering it inside an `if` reads as unprotected.

  `protection.detectionReporting` names the current state locally, so a guard that is not reporting says
  which reason applies: `on`, `disabled-by-config`, `disabled-by-telemetry-opt-out`, `not-enrolled`,
  `no-managed-rules`, or `unavailable-no-credential`.

  **How the state reaches Patchstack, and what that costs on the network.** The state travels as a header
  on the rules request the guard already makes — no extra request for it. Two of the six never travel:
  `not-enrolled` makes no site-addressed request at all, and `unavailable-no-credential` cannot produce an
  authenticated one, and the header is withheld from unauthenticated requests. Those two are local
  diagnostics only.

  There is one case that does add a request. The header is set before the rules request finishes, so a
  guard booting with no cached rules declares `no-managed-rules` and then receives managed rules on that
  same response. When that happens it sends **one immediate POST to the detections endpoint containing the
  corrected state and no detections at all** — an empty `detections` array plus `reporting_state`. It is
  sent once per process, only when the state changed, and never when the guard already had cached rules.
  Without it, a guard with rule refreshing switched off would leave Patchstack holding the pre-resolution
  answer for the life of the process.

What a detection report contains, per matched rule — on every phase, whatever fired it: the rule id, the revision of the rule when the
bundle carried one, the identifier of the rule bundle in use, which phase matched,
the rule's category and the action it declares, whether it was enforced,
which call it belongs to, the request path **with the query string's values removed**,
that query's parameter names, the method, and a timestamp.

Which call it belongs to is a token your guard mints and repeats on every rule that matched the same
request or the same outbound call. It exists because two rules matching one call is ordinary rather than
unusual — a rule that enforces and a rule that only observes are meant to match the same thing — so
without it, adding these reports up counts one call more than once.

Nothing about the request goes into it: not the address, not the path, not a header. It is drawn from
your runtime's randomness where that exists, and from the clock plus `Math.random` where it does not,
which is how this package already makes its own instance id. It is never a secret and never a boundary —
nothing is authorised by holding it — so what it has to do is not collide between two calls. A request and the response to it share one token; an
outbound call gets its own, because an outbound attempt is a thing in its own right and one made outside
any request has no request to belong to.

The category and the declared action say what KIND of rule matched — "a secret-exposure rule that
redacts", "an SSRF rule that blocks". Both are read from the rule your guard was served, and both are
`null` when that rule declares neither: a rule whose class nobody can state is reported as one, not
filled in. Neither is the same as `enforced`, which is whether the rule acted on this particular
request: a rule declaring `block` while only observing reports exactly that, and that is what a
detect-only deployment consists of. Each batch also carries a count of reports dropped when traffic outran the flush,
so a partial sample is not read as a complete one.

Two fields depend on the phase, because one kind of detection has a client and the other does not. A
**request or response** detection also carries the user agent,
and the client address together with where that address came from.
An **egress** detection — a rule that fired on a call your application made outbound — carries neither:
the call was your application's own, so there is no visitor to attribute it to, and those fields read
`null` and `unavailable` rather than being guessed at. "What values a report can contain" below says the
same thing about captured evidence.

Every field is bounded in size, and an event that had to be shortened says so.
`truncated` lists **which fields were shortened**.
`parameters_total` records **how many parameters the rule reads**, when a rule reads more than the event
names.
`query_keys_total` records **how many query parameters the request carried**, counted as DISTINCT names,
when it carried more than the event lists — a parameter repeated three times is one name to look up. The
names themselves are the ones the guard addresses a parameter by, so `?first+name=x` is reported as
`first name`. Both appear only when something really was shortened, so their absence is not a claim of its own —
and a shortened route or rule id is marked rather than passed off as complete, because a reader must not
use one as a key believing it names the whole thing.

Delivery is retried, up to four attempts per batch, with exponential backoff and jitter, honouring a
`Retry-After` header when the endpoint sets one. Only failures worth retrying are retried — unreachable,
rate-limited, or a server error; a batch that was refused on its merits is not sent again. Every attempt
of one batch carries the same `Idempotency-Key` header, and a different batch carries a different one, so
a redelivery is identifiable as the same batch rather than a new one — an acknowledgement can be lost
after the server has already taken a batch. One request is in flight at a time, so a slow endpoint slows
the queue rather than opening more sockets; each attempt is abandoned after 10 seconds, so a request that
never settles cannot hold that slot; and a batch that exhausts its attempts is dropped and counted rather
than retried forever. Stopping a guard makes one last attempt at whatever is outstanding and counts
anything it could not send. `stop()` returns a promise that settles once the reporters have finished or
been given up on, so a shutdown handler can `await protection.stop()` instead of racing the last batch
against process exit. Each reporter has its own budget, and when it runs out that reporter is ended: its
requests are aborted, it starts nothing further, and it discards what it was holding. An abort is a
request to stop, not a guarantee — a transport that ignores it is detached rather than completed, so
"resolved" means the reporter is finished with it, and a runtime that kills the process still wins
regardless. Every detection event ends up delivered, refused or dropped and is reported in the health
counts. The block log keeps the same kind of local counts: `protection.blockLogHealth()` returns how many
block records were accepted, delivered, failed or dropped, and how many are still queued. Those counts
carry no request data and stay in your process.

The client address is reported with its **provenance**, because an address is only as trustworthy as
whatever supplied it. `client_ip_source` is one of `runtime` (the address the transport observed),
`trusted-proxy` (read from a forwarded header, through peers you declared via `trustedProxy`), or
`unavailable`. When it is `unavailable` the `client_ip` field is **omitted entirely** rather than sent
empty, so a missing address cannot read as a failed lookup of a real one. A forwarded header is never
trusted implicitly: with no `trustedProxy` policy the address is whatever the transport observed, and in a
runtime that exposes no transport peer there is no address to report at all unless your code supplies one
with `peerAddress` (below).

### Behaviour change: how the client address is determined

The guard resolves the client address itself, once per request, and shares that one answer with rule
matching, block logging and detection reports — so those cannot disagree about who a request came from.
Two consequences if you are upgrading:

- **Express and Node: forwarded headers are no longer read implicitly.** Earlier versions took the
  address from `X-Forwarded-For`, `CF-Connecting-IP` or `X-Real-IP` (the Node guard), or from `req.ip`
  (the Express guard, where it reflects Express's own `trust proxy` setting). Neither source can be
  verified by the guard, and any client can send those headers, so both guards now read the transport
  peer. **If your app runs behind a proxy or load balancer, addresses will now show as the proxy's**
  until you declare your proxies with `trustedProxy` (below) — which affects attribution in reports and
  any rule matching on `server.ip` or `REMOTE_ADDR`.
- **Fetch runtimes report no address unless you supply the peer.** A WHATWG `Request` exposes no
  transport peer, so a Fetch guard (Workers, Deno, Bun, edge) has nothing to observe on its own, and no
  forwarded header is accepted in its place: `client_ip_source` is `unavailable` and no address is sent.
  Earlier versions reported the forwarded header here, so an address-scoped rule that appeared to work on
  such a runtime was matching a client-supplied value. Where your runtime does know the peer, pass
  `peerAddress: (request, ...handlerArgs) => string` — for example `(req, info) => info.remoteAddr.hostname`
  on Deno, or `(req, server) => server.requestIP(req)?.address` on Bun. It receives the request and the
  arguments your handler was called with (`fetchGuard()(request, ...args)` and
  `screenResponse(response, request, ...args)` pass them on), and that address then counts as the
  transport peer, including for `trustedProxy`. With `trustedProxy` set and no peer supplied, the guard
  warns once, because the policy can never apply.

`trustedProxy` is the only way to make a forwarded header count. It takes the proxies you actually run —
`{ peers: ['10.0.0.0/8'] }`, or `{ hops: 1 }` to trust that many hops in from the peer, plus optional
`header` and `isTrusted` — and the chain is then read from your application inward, stopping at the first
hop you have not declared. There are no built-in provider presets: a header a provider sets is
indistinguishable from one a client sent unless you say which peers may set it.

The parameter names are **identifiers, and they name the request region they refer to** — `post.title`,
`get.redirect_to`, `cookie.session`, `server.HTTP_AUTHORIZATION`. So a rule that inspects a cookie or an
`Authorization` header sends that cookie's or header's **name**. They are read from the rule's own
definition, not from your traffic, so they describe what is being screened rather than what any request
contained.

### What values a report can contain

**A request or response detection** carries the request's method and path,
the query string's parameter **names**,
the user agent, the client address with its provenance, and a timestamp.

**An egress detection** — a rule that fired on a request your application made outbound — carries the
outbound method and path, the query's parameter names, and a timestamp. It carries **no user agent and no
client address**: the call was your application's own, so there is no visitor to attribute it to, and
those fields read `null` and `unavailable` rather than being guessed at.

Beyond that baseline, either can include the **values of the parameters a rule names** — and nothing
else. Counting that a
rule fired is not enough to act on it: whoever triages a detection still has to decide whether the request
was really an attack, and for that they need to see what the rule saw.

**A rule earns each permission by naming what it reads.** What may be captured is derived from the rule
itself, never configured per site:

- a rule naming a parameter (`post.title`, `cookie.session`, `server.HTTP_AUTHORIZATION`) permits **that
  parameter's value**, because the rule was written to inspect it;
- a prefix (`post.field_*`) permits the values of keys that match, and no others;
- a rule reading `raw` or `all` — the whole request — permits **nothing at all**, so the broadest rules
  grant the narrowest capture;
- **response** values are never captured: the phase that reads them exists to redact secrets, and
  capturing them would collect the very values that redaction stops leaving;
- **raw request bytes** need an explicit, reviewed opt-in on the individual rule, and are then limited to
  a short prefix of the body.

**Everything is bounded, and the bounds report themselves.**
At most 10 values per detection, at most 512 characters each, and at most 5 values from any one prefix. A value shortened to fit is marked; values a bound
left out are counted; a value refused because it was not a plain string, number or boolean is counted
separately; and a read that failed is counted as a failure rather than as absence — so a short list is
never mistaken for a complete one.

**A `capture.plan` identifies the permissions, not the rule.** Each report carries a `capture.plan` reference derived
from the permissions themselves — which parameters, which prefixes, which bounds — so what a given report
was permitted to include can be established after the fact, without the rule in front of you. It
identifies the PERMISSIONS, not the rule: two different rules that read the same parameters share one
reference, and the rule document is identified by `rule_id` with `rule_revision`.

**Capture is the union of everything the rule reads, not only the condition that matched.** The engine
reports which rule fired, not which of its conditions did, so a rule reading `post.title` and
`cookie.session` permits both values whichever one triggered the detection. A rule scoped to one parameter
captures one; a broad rule captures what it is broad about.

**One header value always travels, whatever the rule names: the User-Agent** — on a request or response
detection, where there is a client to attribute. It is part of the baseline above, because attribution is
what this channel is for and a detection without it cannot be told from another client's. It is the only
exception to the rule-scoped policy, and the only header value sent without a rule naming it.

**What a report never contains:** the value of any parameter the matched rule does not name — the
User-Agent above excepted; any response body, header or status value;
the request body, other than the reviewed raw prefix above;
and anything at all from a rule that reads the whole request without that opt-in.

**One qualification on the query string.** The exclusion above is about baseline URL metadata: `route` and
`query_keys` describe a URL without disclosing what was in it. It is not a promise about captured
evidence. A rule that names `egress.url` reads the outbound URL, so its capture carries that URL as the
rule read it — query values included. That is the rule-scoped policy working as described, not an
exception to it: the rule named the parameter, so the parameter's value travels. The value recorded is the request as the
engine resolved it — URL- and entity-decoded — and not the result of a rule's own further mutations.

Reports are batched, capped in memory, retried a bounded number of times, and dropped if Patchstack cannot
be reached — a reporting failure never delays or fails a request.

The endpoint needs a credential, so an enrolled site with none resolved starts nothing: the guard warns
once at boot and `protection.detectionReporting` reads `unavailable-no-credential` instead of `on`.
When reporting is on, `protection.detectionHealth()` returns local counts — detections attempted,
acknowledged, refused or unreachable, dropped for queue pressure — and the time of the last
acknowledgement. Counts for the state POST described above are kept separately under `capability`, since it
carries no detections and would otherwise read as one. Those counts stay in your process; nothing extra is
sent to report them.

`protection.stop()` stops everything the guard has running in the background — the rule-refresh loop, the
block-log reporter, the detection reporter — and flushes what is buffered. With `egress: true` it also
removes this guard's outbound-request screening; once no guard in the process is screening, `fetch` and
`node:http`/`node:https` are restored. Call it on shutdown; it is safe to call twice.
`protection.stopRefresh()` stops only the rule refresh: the reporters and outbound-request screening keep
running.

When more than one guard in a process has `egress: true`, an outbound call is checked by each of them and
refused if any one refuses it. A host listed in one guard's `allowHosts` is still refused when another guard
refuses it.

Four more endpoints the package can call, for completeness:

- `GET monitor/widget/settings/<your site uuid>` — how `status` tells "this site was deleted on
  Patchstack" apart from "still active". It sends no credential and nothing about your project; the site
  UUID in the path is the whole request.
- `GET monitor/claim/preview?site=<your site uuid>` — how `scan` and `status` tell whether the site is
  connected to an account yet, the same lookup the claim link's page makes. It sends no credential and
  nothing about your project; the site UUID is the whole request. `scan` stops asking once
  `.patchstackrc.json` records `"claimed": true`.
- `GET monitor/pulse/findings/<your site uuid>` — how `vulns` lists the vulnerable packages of a connected
  site and the version that fixes each. It is authenticated with the short-lived token the site key is
  exchanged for, and sends nothing about your project; the read-only rules credential is refused.
- `GET api/get-rules/3` — the older rules path, used only when the guard is configured with a `token`
  instead of a site UUID. The zero-configuration flow provisions a site UUID and uses
  `monitor/pulse/rules/<uuid>` instead, so this is unreachable unless you pass `token` yourself.

## Verifying the install

- `npx @patchstack/connect status` re-prints the site UUID and its link (to connect it, or to its dashboard once connected), and checks whether the site still exists on Patchstack (`Site status: active / removed / re-connected from another copy of the app / could not be verified`).
- `npx @patchstack/connect doctor` runs every check at once and prints each problem with its fix; `--url <live app>` adds the live app: whether its page names the build it runs (without that, the dashboard has to guess what is published), the widget, and a test attack.
- `npx @patchstack/connect protect --check` verifies from the source that the runtime guard is connected to the request path. It does not run the app. When the project records a site, it also fails if a guard Connect wrote does not carry it (`the guard carries this project's Patchstack site`): such a guard blocks with the rules it shipped with but fetches no rule updates and reports nothing. Run `npx @patchstack/connect protect` from the project root to fill the site in, then deploy.
- `npx @patchstack/connect protect --check --runtime` additionally **starts the app** on a loopback port and sends it one request, to establish that a request reaches the guard seam. Opt-in, and the only command that runs the application; exit `0`/`1`/`2` as described in step 4. Where the app has dormant probes, it also prints the guard's probe self-test (`probe self-test: working`, `partial` when packages loaded before the guard have none, which `--strict` fails on, or `not_instrumented` / `hooks_missing` when the probes did not reach the running build) and any `probes stale: N` count; the started app logs the same lines.
- Load the site in a browser — the widget should appear, as the "Connect this website" panel while the site is unclaimed. Refresh a page that was already open before the tag was added: the widget only loads with the page.
- On the deployed site, the widget appears only after a deploy that includes these source changes.

## Answering "is Patchstack installed?" / "is Patchstack removed?"

These are **two independent states** — never conflate them:

1. **The site record on Patchstack** (remote). Deleting the site in the dashboard or through the widget's uninstall flow removes it. Reporting stops and the widget stops rendering, but nothing in the project changes.
2. **The local integration** (this repo): the widget `<script>` tag, `.patchstackrc.json`, the `@patchstack/connect` dependency, the runtime guard files, and the build hooks.

Local files alone cannot tell you whether the site was removed from Patchstack. Run `npx @patchstack/connect status` and read the `Site status` line, then answer with both states. For example, when the site was removed but the local files remain, say: *"The site itself was removed from Patchstack — reporting has stopped and the widget no longer renders. The local integration code (widget tag, `.patchstackrc.json`, `.patchstackrc.local.json`, the dependency) is still in the project; want me to remove it?"* — not "Patchstack is still installed."

`Site status: re-connected from another copy of the app` is different: the website still exists, under another copy of this app, and this copy no longer reports. Do not offer to uninstall. Relay the steps `status` prints.

## Attaching the site to an account — `claim`

A scan provisions the site without an owner. It is monitored from that moment, but its reports are
only visible once someone attaches it to a Patchstack account. Opening the dashboard link that `scan`
and `status` print does that. `claim` does the same thing from the terminal, for when the link is
output nobody is looking at.

```
npx @patchstack/connect claim
```

```
  Your code:  BQDX-7ZKM
  Claim at:   https://api.patchstack.com/monitor/pulse/device?code=BQDX-7ZKM

  Open that link and sign in to Patchstack — or create an account — to attach
  this site to it. Whoever approves becomes the site's owner.
```

**If you are an assistant running this, the sequence is three steps:**

```
1.  npx @patchstack/connect claim     → prints the link, exits straight away
2.  Give the user the link. Wait for them to say they have done it.
3.  npx @patchstack/connect claim     → the SAME command again, after they confirm.
```

- **Step 1 exits immediately** when the output is piped or captured, rather than blocking for ten
  minutes on a link you cannot see yet.
- **Step 3 is the same command.** While a request is still valid it resumes rather than restarting, so
  running `claim` again never invalidates the link the user is looking at. If they have not finished
  yet it says so, with the time remaining, and exits 0.
- **An already-claimed site exits 0, not 1.** It is the goal state. Re-running after the user claimed
  in the browser reports that and stops; it is not a setup failure.

`claim --wait` is the blocking variant. Prefer the plain re-run — it keeps each command short, which
is what fits a conversation.

### What it does not do

- **It does not rotate the credential.** The project already holds one from provisioning, and CI,
  deploys and other checkouts keep working. (`login` is the command that rotates; use it only to
  recover a lost credential.) A credential is written only when the server issues one for a checkout
  that had none.
- **It does not open a browser**, and it cannot claim on the user's behalf: the approval is a person
  signing in to Patchstack.
- **It does not work in CI** — there is no browser and no one to sign in. It refuses and exits 1.

## Recovering a lost credential — `login`

Use this when the project **already has a site** but its credential is gone or rejected: `.patchstackrc.local.json` was deleted, the repo was cloned without it (it is git-ignored, so a fresh clone never has it), a container was recycled, a hosted builder's workspace no longer has it (a builder may not keep git-ignored files), or ingest started failing with 401. The site UUID `login` needs comes from the committed `.patchstackrc.json`.

> **Do not "fix" a missing credential by deleting `.patchstackrc.json` and running `scan` again.** That file holds the site UUID, and without it `scan` provisions a **second site** — the original, with all its history and its widget tag already live on the deployed page, is orphaned. `login` recovers the credential for the site you already have.

### In a hosted builder

In Lovable, Replit, Bolt and similar builders, `login` is the fix. In a Lovable, Replit or Bolt project the CLI's missing-key and rejected-key messages say so. Elsewhere they also name `PATCHSTACK_API_KEY`: that is for CI and for hosts the person deploys to themselves, not for a builder's workspace. Publishing from a builder needs no key at all, and `go-live` there says so.

- Do not ask the person for the key, do not open the builder's secrets or environment settings for it, and do not tell them to create or copy one in the Patchstack dashboard. Setup never shows the key, so the person has none to give you; `login` writes a new one.
- If a `PATCHSTACK_API_KEY` secret was already added in the workspace, ask the person to remove it first. It is read before `.patchstackrc.local.json`, so a wrong value keeps being used after `login`.
- After `login`, run `scan`, then ask the person to publish again. See "Consequences to tell the user about" for why.

### What it does

```
npx @patchstack/connect login

  Your code:  WDJB-MJHT
  Approve at: https://api.patchstack.com/monitor/pulse/device?code=WDJB-MJHT

  Waiting for approval…  ✓ Credential restored
```

The command asks Patchstack for a short code, prints a link, and polls until the site's **owner approves it in the dashboard**. On approval it writes the new credential into `.patchstackrc.local.json`, adds it to `.gitignore` and `.vercelignore`, reports whether `.gitignore` covers it and warns when `.vercelignore` does not, and exits. The link opens the approval page with the code already filled in, so the person only has to confirm.

### Outside a terminal it takes two runs of the command

**The command exits immediately when you run it.** It detects that its output is being captured rather than watched by a person, prints the link, and returns. It does **not** block waiting for approval, because the link would not be visible until it exited — by which time the code would have expired, and it would look like the command had hung.

```
1.  npx @patchstack/connect login     → prints the link, exits straight away
2.  give the user the link, verbatim  → they approve it in the browser
3.  npx @patchstack/connect login     → the SAME command again, after they confirm.
                                        It resumes the request and finishes the flow
```

- **Never wrap step 1 in a timeout or kill it** — it returns on its own. If you find yourself waiting on it, something else is wrong.
- **Step 3 is the same command.** While a request is still valid it resumes rather than restarting, so running `login` again never invalidates the link the user is looking at. If they have not approved yet it tells you so, with the time remaining, and exits.
- **Nothing changes until step 3 runs.** Approving only marks the request; the credential is rotated and written when the CLI redeems it. So an abandoned flow is harmless — the site keeps working — but the credential is not restored until you come back.
- **Surface the link verbatim.** Approval happens in the user's own signed-in Patchstack account, in their browser. No password or key passes through the conversation.
- **Report the outcome.** On success, say the credential was restored *and* that the previous one no longer works — see the warning below.

`login --wait` is the blocking variant: it polls until approved instead of returning. Prefer the plain re-run — it keeps each command short, which is what fits a conversation.

It is deliberately a human-in-the-loop step: starting the flow proves nothing about who is running it, so the only authorisation is an owner approving in the browser.

(In an interactive terminal the same command prints the link and then waits, since a person can watch it stream.)

### Consequences to tell the user about

**Approving rotates the credential — the old one stops working immediately.** Anywhere it was configured needs the new value: CI secrets, hosting-platform env vars, preview environments, other developers' checkouts. Say this before they approve, not after.

A hosted builder's published app runs without the key, so there is nothing to update in the builder's settings. Rotating does retire the read-only credential that app carries (see "Package and command behavior"). So after `login`, run `scan`, which writes the new one into the guard's rules file, and ask the person to publish again. Until they do, the live app cannot fetch new rules or report what it blocks.

### When it will not work

| Situation | What happens | What to do |
|---|---|---|
| Site was never claimed | `409` — no owner exists to approve | Ask the user to claim the site in the dashboard first, or, if the site is disposable, delete `.patchstackrc.json` **and** `.patchstackrc.local.json` and `scan` to provision a fresh one — leaving the old credential behind means the next scan starts out holding one that belongs to a different site |
| Running in CI | Refuses to start | CI takes its credential from `PATCHSTACK_API_KEY`; `login` is for a developer machine |
| No `siteUuid` configured | Refuses to start | There is no site to recover — run `scan` |
| Code expired | `--wait` ends after 10 minutes | Start again from step 1 for a new code |
| `--wait` with nothing pending | "No login is waiting for approval" | Run step 1 first; `--wait` resumes a request, it does not start one |

## Uninstalling

Remove only the pieces that are actually present — check for each first. If none are present, Patchstack isn't installed; report that and stop. If the user asked to remove only one piece (e.g. "just the Patchstack Connector"), remove only that piece.

1. **Read the site UUID from `.patchstackrc.json` before deleting anything.** It is the only local record of the provisioned site — report it to the user at the end so they can identify the site in their dashboard.
2. **Remove the Patchstack Connector snippets** from the layout/template: the `<script src="https://cdn.patchstack.com/patchstack-widget.js">` tag and any `PatchstackWidget.init(...)` call (which may live in a separate client component/plugin/effect). Afterwards, grep the repo for `patchstack-widget` and `PatchstackWidget` to confirm nothing remains.
3. **Remove runtime protection before uninstalling the package**: run `npx @patchstack/connect protect --remove`. It takes out everything `protect` added, and the steps `setup` added to `package.json` scripts, and nothing else: the guard and rules files, their imports and `#region patchstack…` blocks, the Next.js route-handler and middleware wiring, the dormant-probe build steps (putting back the files `probes instrument` changed in `node_modules`), the `tsconfig.json` options `protect` turned on (`"resolveJsonModule"`, `"allowImportingTsExtensions"`, `"rewriteRelativeImportExtensions"`; `"resolveJsonModule"` stays on, named in a line, where the app now imports JSON itself), a compiled guard left in build output (such as `dist/patchstack/`), and `node_modules/.cache/patchstack-probes/`. A file edited since `protect` wrote it is kept and named in a `to do by hand:` line, and the command then exits 1; do those steps, then run `protect --remove` again: it finishes the files it kept (the rules files, `protect-edits.json`, the `tsconfig.json` options). Go on to step 4 only once it exits 0. For the rules files, `protect` and `setup` record a digest of what they wrote in `.patchstack-rules.json` at the project root; a rules file is deleted only while it still matches. One written by an earlier release, which kept no record, is deleted only while it matches a rules file `protect` ships. A rules file an earlier release refreshed with the site's rules has no record and matches none, so it is kept and listed, and the command exits 1; delete it by hand if it holds no rules of the project's own. The guard itself stays while any file still imports it, with those lines named. Then run the project's typecheck and build, and `rg "patchstack|x-ps-target"` (or the available equivalent) to inspect any remaining source hit.
4. **Check the hooks in `package.json` scripts.** `protect --remove` takes out each `patchstack-connect` step `setup` added (in `postinstall`, `dependencies`, `prebuild`, `build`, `postbuild`, and the `dev` wrapper) where it is exactly as `setup` writes it, keeping the rest of a chained script and deleting a script it leaves empty. A step in any other form is named in a `to do by hand:` line: remove only that `patchstack-connect …` part (in `dependencies`, the whole parenthesised group) and keep the rest. Do this before uninstalling the package: a `postinstall` left in place keeps `"hasInstallScript": true` in the lockfile.
5. **Signal Patchstack that the package is being removed**: run `npx @patchstack/connect uninstall` (while the package is still installed and `.patchstackrc.json` still exists). If the site was never claimed, this deletes its anonymous record on Patchstack; if the site is claimed, it is only flagged — the record stays until its owner removes it in the dashboard. A failed signal must not stop the uninstall; continue with the remaining steps.
6. **Uninstall the package** with the manager matching the lockfile: `npm uninstall` / `pnpm remove` / `yarn remove` / `bun remove` `@patchstack/connect`. Don't hand-edit `node_modules` or the lockfile.
7. **Delete `.patchstackrc.json` and `.patchstackrc.local.json`** (the second holds the API key and is git-ignored, so it is present locally even when the repo shows nothing), remove the `.gitignore` and `.vercelignore` entries setup added for it (delete `.vercelignore` if that entry was all it held), and remove `PATCHSTACK_SITE_UUID`, `PATCHSTACK_API_KEY` (and public-prefixed variants like `NEXT_PUBLIC_PATCHSTACK_SITE_UUID`) from env files and CI variables.
8. **Commit** the changes. Reporting stops immediately. On HTML shells the `window.__PATCHSTACK_PROD__` flag that `mark-build` stamped on production builds lives only in build output — the next build simply won't contain it (rebuild if build output is committed). On JSX roots and Astro layouts `scan` wrote the same marker into source; remove that managed `#region patchstack` block (or the hand-pasted equivalent) with the widget tag in step 2.

The `uninstall` signal is the only account-side effect local removal can have: it deletes an *unclaimed* (anonymous) record and merely flags a *claimed* one. A claimed site keeps using a site slot until its owner removes it in the dashboard at https://app.patchstack.com — end your report by telling the user this, alongside the site UUID from step 1. Never attempt to authenticate or remove a claimed site on the user's behalf.

The reverse also holds: removing the site on Patchstack's side (dashboard delete or the widget's uninstall flow) does not touch these local files — they must still be removed with the steps above. `npx @patchstack/connect status` shows `Site status: removed from Patchstack` in that state.
