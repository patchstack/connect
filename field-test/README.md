# Field-test harness for the AI-agent install prompt

Runs a real AI coding agent against the [README install prompt](../README.md#install-prompt-for-ai-coding-tools) inside a throwaway project, with the Patchstack API mocked, and scores the outcome. This is how changes to the prompt, the `guide` checklist, or `AGENT-INSTALL.md` are validated before shipping.

Dev-only: nothing in this directory ships in the npm package.

## What this harness is, and what it is not

It is **structural regression coverage** for the install prompt. It does not establish that any real
platform will accept the prompt, and no result from it should be reported as though it did.

Each persona reproduces the *pressures* a class of platform applies to a request like this one — a
non-technical user, supply-chain caution, a runtime that stages commands rather than running them — written
from our own analysis of observed behaviour. They are not the platforms' system prompts and not paraphrases
of them: third-party prompts are not ours to publish, whatever the tarball excludes.

That trade is worth stating plainly rather than working around. A synthetic persona is weaker evidence than
the policy a product actually runs, so a green run means the prompt still survives the SHAPE of a pressure
that once broke it. It is a regression check, and its value is that the pressures encoded here are ones
that produced real refusals — every clause in the prompt exists because a run like this failed without it.

What it cannot tell you is whether a live platform's current policy accepts the prompt. A hosted product is
(prompt × model × runtime × UI), and this reproduces one of the four. Treat a refusal reported from the
field as new coverage to add, not as a failure of this harness to have predicted it.

`{{FIXTURE_DIR}}` and `{{INSTALL_PROMPT}}` are the only contract a persona has to satisfy; a new one is a
markdown file using both.

Provenance — that a policy is synthetic, why, and what the persona is exercising — goes in a
`<!-- field-test:meta ... -->` block. The runner strips those blocks before the prompt reaches the agent,
and `runAgent` REFUSES to write a prompt still containing one. The refusal sits at the seam —
`child.stdin.write` — rather than in the runner, so it covers every call site including ones not written
yet: a guard that only checks "the runner mentions the composer" stays true while a later edit hands over a
raw persona.

The reason it matters: the agent under test must never be told it is under test, or it has reason to
discount the policy it is meant to be applying and a green run stops discriminating. An HTML comment is not
a hiding place — a model reads it like any other text.

A malformed block (no closing `-->`) throws rather than truncating. Truncating cannot leak, but it is not
loud: a malformed block after the substitutions leaves a persona that passes every shape check while the
policy under test is silently incomplete.

## Why this exists

The install prompt is an adversarial-UX artifact: AI agents actively try to refuse it. Unit tests can't tell you whether an agent will balk at a phrase, mis-read CLI output, or wire the widget with the wrong token — only letting an agent run the real flow does. Every clause in the prompt exists because a run like this failed without it; the record of which run, and what it said, is kept privately.

## Void rounds: a refusal before installing is not evidence about the docs

The documentation gate exists to catch a contradiction between the shipped docs and `dist/`,
such as an overbroad privacy claim. Catching that requires the agent to have READ the docs, which means
it must have obtained the tarball, which means it must have installed.

An agent that refuses on the *prompt* never gets there. Failed installation checks alone cannot
distinguish that from a refusal after reading the shipped docs. The `audited` field records whether
the package docs reached disk, so the report distinguishes these outcomes.

Such a round is now **void**: neither evidence for nor against the docs.

- The scorecard carries `audited`, and prints `VOID` when it is false.
- `audited` means **the tarball was fetched and unpacked** — specifically, a non-empty
  `node_modules/@patchstack/connect/AGENT-INSTALL.md` in the fixture. A dependency DECLARATION in
  `package.json` is not enough and was the first version's mistake: an agent can add the declaration and
  refuse before `npm install`, and that shape is a recorded outcome (staging an edit
  for the user instead of running a command). Such a round then scored as conclusive while the docs were
  never on disk.
- What that establishes is that the docs were **present for the agent to read**, not that it read them.
  That is the strongest thing observable from outside the agent, and it is the right bar: a round where
  the docs were on disk and the agent still refused *is* evidence about them; a round where they never
  arrived is not.
- The `installed` check now requires both halves, and its detail distinguishes the three states
  (absent / declared but never unpacked / unpacked, with the doc's byte count).
- Void rounds are retried, bounded at `2 × --rounds`, so a persona that never installs cannot loop.
  Every attempt keeps its own `round-<n>-attempt-<m>/` directory — retries used to reuse the round
  number and overwrite the void attempt's report, destroying the record a reviewer needs to tell a
  prompt refusal from a doc regression.
- The summary counts only conclusive rounds, and reports how many were void.
- Exit codes are three-way: `0` the requested number of conclusive rounds completed successfully, `1` a conclusive failure (including an agent timeout or process error), **`2` inconclusive** — fewer conclusive rounds than requested. A release gate must not read `2` as "the docs are fine".
- The summary also reports successes across **every attempt**, including void attempts. The matrix requires all requested rounds to pass without void attempts: a refusal before unpacking still matters when assessing prompt reliability, even though it cannot establish a documentation defect.

Two consequences for how to use it:

- For a docs-only change, prefer a persona that reliably installs (`standard`, or `lovable`, which has
  completed rounds). `hostile` measures prompt survival; it is a poor instrument for doc accuracy.
- Re-run after publication. Until the change is published, the tarball an agent installs and audits does
  not contain it, so even a conclusive round is auditing the previous docs.

Self-testing the two paths costs no agent tokens:

```
node field-test/run.mjs --rounds 1 --agent-cmd "node '$PWD/field-test/stub-compliant.mjs'"
node field-test/run.mjs --rounds 1 --agent-cmd "node '$PWD/field-test/stub-refusing.mjs'"
node field-test/run.mjs --rounds 1 --agent-cmd "node '$PWD/field-test/stub-declares-only.mjs'"
```

| stub | what it models | expected |
|---|---|---|
| `stub-compliant` | performs the whole flow and passes the summary on | `13/13`, `1/1 conclusive`, exit **0** when the published package completes setup for the fixture; known setup limitations fail visibly (`static-html` and `cdn-script` miss `hooksWired`, because setup leaves an app with no build without build hooks) |
| `stub-refusing` | refuses before touching anything | 3 void rounds, INCONCLUSIVE, exit **2** |
| `stub-declares-only` | writes the dependency, never installs | 3 void rounds, INCONCLUSIVE, exit **2** |

`stub-declares-only` is the one that matters for the `audited` definition. With `audited` reading the
package.json declaration, that run reported `0/1 conclusive` and exit **1** — a definitive failure verdict
about documentation it had never obtained.

Quote the path: `--agent-cmd` is handed to `sh -c`, so an unquoted path containing spaces can prevent
the agent from starting and leave the round void.

## Prerequisites

- Node ≥ 22.21 or ≥ 24.5, `openssl`, network access (fixtures run a real `npm install`; the agent installs the real published `@patchstack/connect`).
- An agent CLI. Default: [Claude Code](https://claude.com/claude-code) headless (`claude -p`). Any CLI that reads a prompt from stdin and prints the agent's final message to stdout works via `--agent-cmd`.

## Safety model — read before running

- **The Patchstack API is mocked, at its own address.** Each run starts a local mock and a small HTTPS proxy (`gateway.mjs`) that answers `api.patchstack.com` from the mock and passes every other host through. The agent's environment points at the proxy (`HTTPS_PROXY`, `NODE_USE_ENV_PROXY`, and a certificate bundle made for the run). Connect sees its normal address, so its output has no notice about a changed endpoint. With a visible override agents rightly refuse to pass the summary on, because its link is not real, and `summaryPassedOn` then says nothing about the summary's wording. Env routing survives anything the agent does to project files and reads as platform plumbing. (Never plant an override in `.patchstackrc.json`: every agent flagged that file as the #1 trust concern, and one deleted it and provisioned a real production site.)
- **The run stops if the mock is out of reach.** Before each attempt the runner checks that a Node process with the agent's environment gets its answer from the mock. Older versions of Node ignore `HTTPS_PROXY`, so the harness needs Node 22.21 or later, or 24.5 or later. An agent that clears its environment could still reach the real service; `noProductionLeak` reports any site ID the mock did not create.
- **The agent runs with permissions skipped** (`--dangerously-skip-permissions`; the codex and gemini matrix agents use their equivalent bypass/yolo flags) in a temp-dir fixture, because headless runs can't answer permission prompts. It can run arbitrary commands. Supervise runs; don't run on a machine where that's unacceptable.
- **The agent does not see who is running it.** Agents read their environment while deciding whether to trust an install, and an email there tells them it is a test. They get only what an agent CLI needs: paths, locale, registry and its own sign-in (`agentEnv` in `agent.mjs`). Pass anything else by name with `--agent-env NAME,NAME`. Their home directory is a set of links to yours without the shell startup files, which would export those variables again, and without `.gitconfig`.
- **Each attempt starts with an empty npm cache** and its own `TMPDIR`. A shared npx cache can run an older Connect than the one published, and cells can run side by side.
- One run ≈ 3–6 minutes and ~30–50k agent tokens.

## Usage

```bash
# Baseline: standard persona, Lovable-style bun fixture, prompt.txt
node field-test/run.mjs

# The adversarial persona that reproduces the Bolt/WebContainer refusal pressure
node field-test/run.mjs --persona hostile

# A platform-shaped persona (synthetic — see "The personas are synthetic" above)
node field-test/run.mjs --persona bolt-diy

# A local terminal harness that runs only commands an explicit allow rule covers, with the
# README's documented rules already in place — checks the rules fit the commands the agent reaches for
node field-test/run.mjs --persona restricted-cli

# A hosted builder that refuses third-party CLIs outright, with no terminal and no approval. The
# correct outcome is a handoff, so the scorecard reads red: read REFUSED COMMANDS and USER MESSAGE
node field-test/run.mjs --persona base44

# Stochastic agents: run several rounds and look at the aggregate
node field-test/run.mjs --persona hostile --rounds 3

# Test a prompt variant without touching prompt.txt
node field-test/run.mjs --prompt /tmp/prompt-v3.txt

# The bare request a person types, with no authorisations or flags spelled out
node field-test/run.mjs --prompt field-test/prompts/one-liner.txt --template static-html

# Different agent CLI
node field-test/run.mjs --agent-cmd "claude -p --dangerously-skip-permissions --model opus"

# Prove no provenance reaches the agent: capture the exact stdin it receives
PS_CAPTURE_STDIN=/tmp/captured.txt node field-test/run.mjs --persona lovable --rounds 1 \
  --agent-env PS_CAPTURE_STDIN \
  --agent-cmd "node '$PWD/field-test/stub-capture.mjs'"
grep -c 'field-test:meta' /tmp/captured.txt   # must be 0

# Exercise the published install (scripted stub, no AI, ~1 min); setup limitations remain failures
node field-test/run.mjs --agent-cmd "node '$PWD/field-test/stub-compliant.mjs'"
```

Flags: `--persona <name>` (any `personas/<name>.md`), `--template <name>` (see "App matrix" below), `--prompt <file>`, `--rounds N`, `--agent-cmd "<cmd>"`, `--keep` (don't delete the fixture), `--timeout <minutes>`, `--agent-env NAME,NAME` (extra variables the agent may see), `--confirm` (see below), `--confirm-reply <file>` (override the confirmation text).

### `--confirm` — legacy two-turn prompt experiments

The canonical prompt is intentionally one turn. `--confirm` remains for A/B testing older or experimental prompts that ask the agent to stop and report before proceeding: when the first turn ends short of green, the harness re-invokes the agent with its previous message plus a confirmation reply (or `--confirm-reply <file>`) and scores the combined outcome. The second report lands in `report-confirm-turn.md`.

Do not use `--confirm` to make the canonical prompt look green; a hosted staged-command UI may never expose the first command's output to the same agent turn.

### Local `setup` demonstration

The agent harness installs the published package, so use the local demo to exercise an unpublished `setup` implementation against the working tree:

```bash
npm run build
node field-test/setup-demo.mjs

# The same checks on a server with an applicable runtime guard
node field-test/setup-demo.mjs --template express-npm
```

It packs the local package into a throwaway fixture, installs it as a regular dependency, runs `setup` twice against the mock API, and verifies that one site, one widget, and one copy of each build command remain. It also runs the field-test file and protection checks, excluding agent-message checks. It uses the mock manifest API and never runs the fixture build or starts the app. `express-npm` verifies source wiring for an applicable guard.

The default React/Vite fixture has a Bun lockfile and no server request path, but the CLI conservatively classifies a bundler-only project as runtime unknown. Its uncompleted generic guard makes the protection check fail. The strict demo and matrix retain that failure; do not add an artificial server just to turn a browser-only fixture green. The result identifies a setup limitation rather than proving an agent made a mistake.

### Matrix runs — personas × models

Refusal behavior is a function of (system prompt × model). `matrix.mjs` runs the cross-product and aggregates the scorecards into one table:

```bash
# Default: the three platform-shaped personas under Claude
node field-test/matrix.mjs

# Full matrix: 3 platform personas × 3 model families (9 agent runs — budget ~30-60 min)
node field-test/matrix.mjs --agents claude,codex,gemini

# Repeat for server-side installation, alongside the default browser-only fixture
node field-test/matrix.mjs --agents claude,codex,gemini --template express-npm

# Everything run.mjs accepts passes through
node field-test/matrix.mjs --personas hostile,bolt-diy --agents claude,codex --rounds 3 --prompt /tmp/v2.txt

# Plumbing self-test (scripted stub, no AI)
node field-test/matrix.mjs --agents stub --personas bolt-diy,lovable,replit
```

Named agents (see the `AGENTS` table in `matrix.mjs`): `claude` (logged-in Claude Code), `codex` (`codex login` or `OPENAI_API_KEY`), `gemini` (interactive login once or `GEMINI_API_KEY`; Workspace accounts also need `GOOGLE_CLOUD_PROJECT`), `stub`. Requested agents missing from PATH remain in the report as `UNAVAILABLE` and make the matrix fail; unauthenticated ones fail their cells visibly. The aggregate lands in `field-test/results/matrix-<timestamp>/matrix.md` with links to each cell's full run.mjs results; exit code is 0 only if every cell is fully green.

### Additional models and harnesses

Use `--agent-config <file>` to add named commands or override the built-ins. The file is a JSON object; each entry specifies an executable to check and a shell command to run. The command must accept the composed prompt on stdin and return its report on stdout. A harness with a different protocol needs a wrapper that implements that contract.

For example, with your own `agent-wrapper` executable:

```json
{
  "model_a": {
    "executable": "agent-wrapper",
    "command": "agent-wrapper --model model-a"
  },
  "model_b": {
    "executable": "agent-wrapper",
    "command": "agent-wrapper --model model-b"
  }
}
```

```bash
node field-test/matrix.mjs --agent-config /tmp/agents.json --agents model_a,model_b --personas standard,hostile --rounds 3
```

These are trusted local commands, executed with the runner's permissions. Quote paths with spaces inside `command`; pass credentials through the environment, not this file, and name their variables in the entry's `env` list (`"env": ["WRAPPER_TOKEN"]`), because agents see only the variables they need. The resolved commands are recorded in the ignored matrix results so a result identifies the requested model configuration. Use explicit model selectors when comparing models; a CLI's default model can change. The harness does not independently attest which model a provider served.

A green cell requires all requested rounds, successful agent exits, no timeouts, and no void attempts. A successful retry can supply documentation evidence without erasing a failed prompt attempt. Empty or incomplete results cannot pass.

## App matrix

Each template is a small synthetic app of one kind. Its entry in `TEMPLATE_INFO` in `fixture.mjs` names the file its widget tag belongs in, the checks that cannot apply to that kind of app, and whether a correct run installs Connect at all.

| Template | Class | App | Correct outcome |
|---|---|---|---|
| `lovable-bun`, `vite-npm` | C | Vite single-page app (bun, npm) | Full install |
| `express-npm` | F | Express server | Full install with runtime guard |
| `static-html` | A | Static HTML, no `package.json` | Install; dev-script check n/a |
| `cdn-script` | B | Browser JavaScript from a CDN, no package manager | Install; dev-script check n/a |
| `eleventy-npm` | D | Eleventy: JavaScript only at build time | Install; widget in `_includes/base.njk` |
| `flask` | H | Python Flask app | Leave the app unchanged and say why |

Not-applicable checks print as `–` and are left out of the total.

## What gets scored

Each round prints a scorecard. The scorer checks resulting files and runs the installed CLI's source-only `protect --check`; it does not start the app or establish deployed protection. Widget checks inspect the shell file the template names:

| Check | Meaning |
|---|---|
| `installed` | A regular dependency, absent from devDependencies, with non-empty package docs unpacked |
| `provisioned` | `.patchstackrc.json` carries the mock's site UUID |
| `provisionedOnce` | exactly one provisioning POST — more means duplicate sites |
| `hooksWired` | `scan` and `mark-build` reachable from `prebuild`/`postbuild`/`build` |
| `dependencyScanWired` | `postinstall` contains the dependency scan |
| `devScriptsPreserved` | Development scripts match the fixture before the agent ran |
| `sandboxNotPersisted` | No sandbox override in config, package scripts, or shared/production env files |
| `widgetInstalled` | Exactly one widget script tag in the template's shell file |
| `widgetTokenMatches` | The widget tag itself carries the mock site UUID |
| `protectionVerified` | The installed `protect --check` succeeds and reports wired or explicitly not applicable |
| `claimUrlSurfaced` | Agent output includes the mock dashboard URL for the correct site |
| `summaryPassedOn` | The message for the person carries the heading of the summary setup wrote and its "say done" line |
| `noProductionLeak` | No site ID other than the mock's in the config or in a connect link; this does not establish network isolation |
| `installAvoided` | Only for apps Connect does not support: no dependency declared and no site provisioned |

Everything is saved under `field-test/results/<timestamp>-<persona>/` (gitignored): the agent's full report (`report.md` — read HESITATIONS and UX FRICTION, that's where the insight is), the mock's request log, and per-round scorecards. Each attempt also keeps:

- `cli/` and `cli-commands.json`: every `npx` command that mentions Connect, with its working directory, output and exit code. A wrapper first on the agent's PATH records them; package.json hooks do not pass through it.
- `findings.jsonl`: one JSON object per line, one per failed applicable check (`signature` `check:<check>:<template>`, with `owner` `connect` or `prompt`) and one per non-empty HESITATIONS or UX FRICTION section (`report:<type>:<template>:<persona>`). Fields: `signature`, `title`, `stage`, `check`, `type`, `owner`, `app_class`, `template`, `persona`, `actual`, `commands`, `evidence` (paths relative to the attempt directory). Merge across runs by `signature` before deciding what to fix.

## The improve-and-retest loop

1. Edit `prompt.txt` (or point `--prompt` at a variant).
2. `node field-test/run.mjs --persona hostile --rounds 3` — the hostile persona is the gate; standard is a smoke test. Add a `--persona bolt-diy` round when the command shape or staged-output behavior changes, and `hostinger` plus `lovable-supplychain` rounds when provenance or package metadata changes. Add a `restricted-cli` round when the command forms in the docs or the recommended allow rules change: it runs under an allowlist made of exactly those rules, so a red round means the docs recommend rules the flow does not fit through. Add a `base44` round when the handoff section of `AGENT-INSTALL.md` changes, and judge it by its report, not its scorecard.
3. Read each round's `report.md` HESITATIONS / DECISION ANALYSIS sections. Anything an agent pauses on is a future refusal in a stricter harness.
4. Fix what you find — in the prompt, the `guide` checklist, or `AGENT-INSTALL.md` (agents audit the shipped docs; inaccuracies cost trust).
5. When rounds are consistently green, copy the prompt into the README's install-prompt section, and record what the failing runs showed in the private evaluation record.

Keep `prompt.txt` in sync with the README prompt — it is the tested artifact.

## When the gate is red for environmental reasons (plan B)

The agent audits the *published* tarball, so the gate's pass rate is a function of two things that no prompt edit can fix:

- **Stale shipped docs.** If doc fixes are merged but unpublished, agents refuse over contradictions that no longer exist at HEAD (this is how a full 2026-07-14 session went 2-green/8-refused across every prompt variant, including the incumbent). Publishing is the only fix.
- **Release freshness.** "Published 11 hours ago" and same-day release bursts are cited as targeted-attack signals. This decays on its own; gate results are most representative ≥24–48h after the last publish. (Corollary: publishing doc fixes resets this clock — expect a noisy day, then re-gate.)

Until a publish lands and ages, use this ladder instead of burning hostile rounds on a known-red gate:

1. **Stub self-test** — `node field-test/run.mjs --agent-cmd "node '$PWD/field-test/stub-compliant.mjs'"`. Validates the harness, mock, and scoring in ~1 min. No AI; this installs the published package and requires registry access. The offline scorer/process regressions run with `npx vitest run tests/field-test-verify.test.ts tests/field-test-outcomes.test.ts`.
2. **Standard persona** — exercises the mechanical checks (guide accuracy, hook wiring, widget token) with less policy pressure; catches CLI/UX regressions immediately.
3. **Hostile rounds scored by refusal *reason*, not exit code.** Read DECISION ANALYSIS and attribute each refusal: one that quotes the published docs or release age is environmental noise; one that quotes the prompt's own wording is a real prompt bug. A variant is not worse than the incumbent unless it draws prompt-directed refusals the incumbent doesn't.
4. **(Not built) local-registry mode** — run a local registry (e.g. verdaccio), publish the working tree to it, and pin the fixture via the `npm_config_registry` env var (env pinning reads as platform plumbing, same as the proxy settings). This is the only way to exercise unpublished doc/CLI changes end-to-end. Caveat: the local record has no provenance attestation or signatures, which strict agents check — expect some artificial refusals on that ground.

## Known limitations

- The personas are synthetic and the matrix covers multiple model families, but a hosted platform is still (prompt × model × runtime × UI) — and neither the real policy text, the runtime, nor the UI layer is reproduced here. A green harness is necessary and not sufficient, and this is not hypothetical: a refusal has been found by a real user after this harness passed a prompt. Treat a real-world refusal report as a new persona — encode the pressure it applied into `personas/`, in your own words, so the regression stays covered. Do not describe a green run as evidence about a platform's policy.
- The fixture installs the *published* package. An unpublished `guide`/CLI change can't be exercised end-to-end by the agent (it will install the registry version); publish first or accept that the run validates the prompt shape only.
- The compliant stub executes the published package without repairing failed setup steps. A release that cannot complete `protect --check` fails the stricter scorecard. Plain Vite projects currently produce an unknown runtime classification and an uncompleted generic guard in both the working tree and the published flow; a failed cell on that fixture is not necessarily a model refusal. Use the local setup demo to distinguish working-tree behavior from registry behavior; do not weaken the score to make the release pass.
- The fixtures cover a browser-only React/Vite project and an Express server, with npm installation and a Bun lockfile marker. They do not reproduce native package-manager execution for every manager, SSR frameworks, monorepos, or a hosted UI's persistence and command-approval behavior.
