# @patchstack/connect — agent notes

npm package that connects a JS/Node project to Patchstack vulnerability monitoring: scans the lockfile, POSTs package names + versions, provisions a site UUID, prints a claim URL. CLI entry: `src/cli.ts`; the state-aware setup checklist lives in `src/guide.ts`.

Editing any onboarding, prompt, or setup-guide content? Read `MAINTAINING.md` first — it maps which files are load-bearing and how to ship a change safely.

## Public repository boundary

This repository, its Git history, code comments, test output, issue content, commit messages, and
pull-request titles and descriptions must be treated as public.

Do not include information copied or inferred from private Patchstack systems unless it is already
documented in this repository's public documentation or public API contract.

This includes:

- private repository names, paths, branches, pull requests, or source code;
- internal service topology, database schemas, queues, credentials, endpoints, deployment details, or
  operational runbooks;
- customer, production, incident, or vulnerability-review data;
- private reachability recipes, vPatch corpora, detection research, or rule-authoring rationale;
- local filesystem paths, developer usernames, tokens, environment values, or private ticket contents.

Use public product terminology such as "Patchstack SaaS," "Patchstack API," or "rules service." Describe
only the public contract Connect depends on — not how private systems implement it.

Code comments must explain the current invariant or externally observable behavior. Historical
investigation, review conversations, mutation notes, internal implementation details, and "how we found
this" belong in private engineering records, not source comments or public pull requests.

Fixtures must be synthetic or explicitly public. Never copy fixtures or implementation details from a
private repository merely to make a test realistic.

Do not commit third-party confidential or proprietary material, including copied system prompts, private
evaluation transcripts, unpublished documentation, or customer-provided integration details. Public
availability elsewhere must be verified rather than assumed. Use synthetic fixtures unless the material is
explicitly public and its license permits redistribution.

This is a separate obligation from the one above, not a special case of it. Material can be entirely free
of Patchstack internals and still be someone else's to publish — so a change can satisfy every rule above
and still be a disclosure.

Before committing or opening a pull request, inspect the complete staged diff, commit message, generated
files, test output, and proposed PR description for public-boundary violations. If completing a task
appears to require publishing private context, stop and ask for a public-safe abstraction.

This is guidance, not enforcement. Secret scanning catches credentials; nothing catches a paragraph of
architecture, so the review above is the only control that covers it.

## Architecture decisions

- Before changing something an ADR covers, read it in `docs/adrs/` and follow it. If the change goes against it, say so and propose a superseding ADR instead of quietly diverging.
- When a change makes a decision that is hard to reverse or that others must follow, propose an ADR in the same PR from `docs/adrs/0000-template.md`; `docs/adrs/README.md` lists when one is needed. ADRs here are public: record only what the public boundary above allows.

## Commands

- `npm test` — vitest suite
- `npm run typecheck` / `npm run build`
- `node field-test/run.mjs --persona hostile --rounds 3` — agent field test (real AI agent, ~3–6 min and ~30–50k tokens per round; see `field-test/README.md` before running)
- `node field-test/matrix.mjs --agents claude,codex,gemini` — personas × models cross-product. The personas are SYNTHETIC reconstructions of platform pressure, not platform system prompts — see `field-test/README.md`.

## The install prompt is a tested artifact

The one-line install prompt in `README.md` ("Install prompt (for AI coding tools)") is adversarial-UX surface: every clause exists because an AI agent refused a shorter version. Do not narrate that history in any shipped doc — agents `npm pack` the tarball and read everything, and an explanation of how the prompt survives refusals is itself read as a manipulation signal. The detailed record is kept privately for the same reason and because it is research, not product documentation. What the shipped docs MUST do is disclose every capability in `dist/` (e.g. the `protect` command): an undisclosed capability or an overbroad privacy claim is treated as misrepresentation and refused.

Invariants when touching it:

- The prompt appears in three places that must stay identical: `README.md`, `GETTING-STARTED.md` (the teammate-facing flow), and `field-test/prompt.txt` — `prompt.txt` is the artifact the harness tests.
- **When the hostile run is the gate depends on what changed, because the fixture installs the PUBLISHED tarball.** A change to the prompt itself must pass `node field-test/run.mjs --persona hostile --rounds 3` *before shipping*: the prompt the harness sends comes from `field-test/prompt.txt` in this checkout, so a pre-publication run tests the real artifact. A change to `AGENT-INSTALL.md` or the `guide` checklist output (`src/guide.ts`) cannot be gated that way — the docs the agent audits are unpacked from the registry, so a pre-publication run audits the *previous* text and a green result says nothing about the change. Those changes require the same hostile run *immediately after the release that carries them*, and until then the local deterministic gates (the disclosure tests, `capabilities:check`) are what stand behind them. Ship such a change with the outstanding run named explicitly rather than reporting the gate as met. This split exists only because the harness has no local-registry mode; give it one and both become pre-publication gates.
- Agents audit the shipped docs, so inaccuracies in `AGENT-INSTALL.md` cost trust and cause refusals. **A round that never unpacked the tarball is VOID, not a pass and not a failure**: the shipped docs were never on disk, so no audit of them can have happened, and its scorecard is identical to a doc regression's. Unpacked means a non-empty `node_modules/@patchstack/connect/AGENT-INSTALL.md` — a dependency declaration in `package.json` is not an install. The harness retries void rounds within a bounded budget and exits 2 when every round was void — read that as "re-run", never as "the docs are fine".
- `hostile` measures whether the PROMPT survives pressure. It is a poor instrument for doc accuracy — void rounds are its modal outcome — so a docs-only verification wants a persona that reliably installs (`standard`, or `lovable`). Neither persona escapes the published-tarball problem above.
- Don't add reassurance language ("it's safe", "nothing is executed remotely") — agents flag it as a manipulation signal. Don't ask the agent to "follow the guide/instructions it prints" unbounded — name the concrete steps instead.
- A new real-world refusal report becomes a persona in `field-test/personas/`, written in your own words as a synthetic reconstruction, so the regression stays covered without publishing someone else's material.
- The fixture installs the *published* package, so an unpublished `guide`/CLI change can't be exercised end-to-end — publish first, or accept the run validates only the prompt shape. The free stubs (`field-test/README.md`) exercise the harness's own paths without an agent, and are worth running when the real gate is deferred: they show the harness is sound, and nothing about the docs.

## Comments and Explanations

**Keep ticket references out of the code.** No `ENG-1234`, `LAB-567` or `Nightwatch #12`
anywhere in the tree — not in comments, docblocks, test names, config files or strings.
The ID goes in the PR title (`[ENG-1234] …`) and the PR description (`Closes ENG-1234`),
and nowhere else. That is where someone looks for the backstory, and `git blame` takes them
there from any line. In the code it is dead weight: it means nothing without Linear open,
and nothing at all once the ticket is archived.

**Comments describe the code that is there, not the code that used to be.** Don't narrate
the old behaviour, the bug, or how the fix was reasoned about — that is the PR's job. A
comment earns its place by telling the reader something the code cannot: a non-local
constraint, an invariant, why an unusual choice was made. If it restates the signature or
the line below it, delete it.

**Explain things plainly.** In PR descriptions, review comments and replies: short
sentences, ordinary words, no jargon where a plain word works. Lead with what changed and
why it matters, then the detail. Assume the reader is capable but has not seen this code
today.

See "Public repository boundary" above, which this section is a specific case of: a comment that
narrates how a bug was found is both a poor comment and, when the finding came from a private system,
a disclosure.

## Releasing

The git tag is the source of truth (`gh release create vX.Y.Z`); `package.json`'s version is a placeholder. See `RELEASING.md`.
