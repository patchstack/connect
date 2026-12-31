// Stack-adapter contract for `patchstack-connect protect`.
//
// Each adapter knows one builder/framework shape: whether it applies (`detect`) and how to
// scaffold + wire the guard into it (`wire`). The orchestrator (index.ts) picks the first
// matching adapter; if none matches it escalates (never silently skips) so the wiring can be
// handed to the builder's own agent instead of a human.

export interface WireOptions {
  /** Seed the broad demo sample rule set instead of the high-precision starter. */
  demo?: boolean;
  /** Also add dormant probes to the app's build. The CLI turns this on unless `--no-probes`; off when unset. */
  probes?: boolean;
  /** Set by the check of a build (`repair.ts`): what works, if in an earlier version's shape, is left to `protect`. */
  repair?: boolean;
}

export interface WireResult {
  ok: boolean;
  /** Repo-relative files scaffolded or patched. */
  changed: string[];
}

export interface VerifyCheck {
  label: string;
  ok: boolean;
  /**
   * Which question this line answers.
   *
   * `wiring` is whether the guard screens requests, and it decides the exit status. `reporting` is
   * whether the platform hears about what it screened — worth knowing, and never a reason to fail the
   * command, since an app deliberately reporting nothing is correctly configured. Absent means wiring.
   */
  group?: 'wiring' | 'reporting' | 'probes';
  /** A `probes` line whose failure means a deploy starts the app without dormant probes: `--check --strict` fails on it. */
  deploy?: true;
  /** How to fix it, shown when `ok` is false. */
  hint?: string;
  /**
   * This check could not be answered from here, and `ok` is not a verdict on it.
   *
   * A deployment's environment variables are the case it exists for: the CLI runs on a developer's machine
   * or in CI, and cannot see what the hosting platform holds. Reporting such a thing as passing would claim
   * something nobody established; reporting it as failing would fail a correctly configured app and teach
   * people to ignore the output. So it is neither, it is stated, and it does not decide `wired`.
   */
  unverifiable?: boolean;
  /**
   * Extra coverage beyond the guard itself. Shown either way, with its fix when missing, and it does not
   * decide `wired`: the guard screens requests without it.
   */
  optional?: boolean;
  /**
   * Neither passing nor failing: a note about something the project has not chosen, shown with its hint.
   * Its `ok` is true, so it never fails the command.
   */
  info?: boolean;
  /**
   * What an install or build does where this fails (see repair.ts). Absent: the guard is not connected, and
   * is put back. `add`: running the installer again adds what is missing. `warn`: the guard is connected and
   * something is beside it, which only a person can change. `leave`: a person's own wiring, or a known limit.
   */
  repair?: 'add' | 'warn' | 'leave';
  /** What the build says of a failed `warn` check, in place of the start of its hint. */
  warning?: string;
}

export interface VerifyResult {
  wired: boolean;
  checks: VerifyCheck[];
  /** The verdict line `protect --check` prints in place of "guard is wired", where that would say more than is so. */
  verdict?: string;
}

export interface Adapter {
  /** Stable id, e.g. "tanstack-supabase". */
  name: string;
  /** Human label for messages, e.g. "TanStack Start + Supabase". */
  label: string;
  /** Does this adapter handle the app in `cwd`? */
  detect(cwd: string): boolean;
  /** Scaffold + wire the guard. Only called when `detect()` returned true. */
  wire(cwd: string, opts: WireOptions): WireResult;
  /** Inspect the app and report whether the guard is correctly wired (for `protect --check`). */
  verify(cwd: string): VerifyResult;
}

export type ProtectResult =
  /** `manual`: dormant-probe wiring left to the hand (a config the installer could not edit). */
  | { status: 'wired'; adapter: string; changed: string[]; manual?: string[] }
  | { status: 'scaffolded'; adapter: string; changed: string[]; plan: string; manual?: string[] }
  /**
   * Nothing here receives a request, so no guard was installed and none is missing. `leftovers` names
   * generic-scaffold files an earlier run left behind, for a caller to offer removing — never deleted
   * here, since by then they may have been edited or committed. `separate` names the function
   * directories that do receive requests, deployed apart from the build on a runtime of their own.
   */
  | {
      status: 'not-applicable';
      reason: string;
      evidence: string[];
      leftovers: string[];
      separate?: string[];
    }
  /** A stack no adapter supports, where a generic guard would not be in the request path either: nothing was added. */
  | { status: 'unsupported'; supported: string[]; reason?: string };

export interface VerifyReport extends VerifyResult {
  /** Which adapter/stack the verification ran against (or "generic"). */
  stack: string;
  /**
   * Whether a runtime guard is a thing this project can have at all.
   *
   * False for a project with no request path, where `wired: false` is not a finding: there is nothing to
   * wire. Kept apart from `wired` so a caller cannot render "not installed" and "cannot be installed" as
   * the same red cross — one is a step the user still owes, the other is a step that does not exist.
   */
  applicable: boolean;
}
