# Architecture Decision Records

An ADR records one decision about `@patchstack/connect` that is hard to reverse or that others must follow, with the reason for it. It is a short Markdown file, about one page, written when the decision is made.

**This repository is public, and so is every ADR in it.** Record only decisions about the package itself whose reasons can be stated from public facts: this repository, its public documentation and the public API contract it depends on. Follow "Public repository boundary" in [`AGENTS.md`](../../AGENTS.md). A decision whose reasoning depends on how private systems work, or on rule-authoring or detection research, belongs in private engineering records instead.

## When to write one

Write an ADR when a decision:

- changes a contract with users or with the Patchstack API: a CLI command or flag, a config file, an environment variable, or the rule contract;
- changes how the package authenticates, or what it sends or stores;
- picks a dependency, runtime, bundler or supported platform;
- sets a pattern contributors must follow, anything you would put in `CLAUDE.md` or `CONTRIBUTING.md`;
- changes how the package is built, packaged or released;
- is something someone will ask "why did we do it this way?" about in six months.

Skip it for choices inside one module that a PR can undo, and for bug fixes.

## How to write one

1. Copy [`0000-template.md`](0000-template.md) to `NNNN-kebab-case-title.md`, using the next unused number.
2. Set the status to `Proposed` and open a PR. Add a row to the index below in the same PR.
3. Change the status to `Accepted` or `Rejected` once reviewers agree, and merge.

To reverse a decision, write a new ADR that supersedes it, and set the old one to `Superseded by ADR-NNNN`. To record what was actually built, amend the ADR in place and date the amendment.

## Index

| ADR | Decision | Status |
|-----|----------|--------|

No ADRs yet. The two packaging decisions in [`CONTRIBUTING.md`](../../CONTRIBUTING.md#two-packaging-decisions-and-why-they-are-what-they-are) predate this folder.
