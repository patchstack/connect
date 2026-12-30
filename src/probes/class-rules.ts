// Generic class rules: one check for a class of input (prototype pollution keys, shell metacharacters,
// `..` segments in a written path) applied at the calls of many packages where that input does harm,
// whatever advisory a version has. A catalogue lists each class's sinks: a package function and the
// argument the check reads. The package ships no catalogue: the caller (or rule delivery, which sends
// class rules as ordinary probe rules) supplies one. `classProbeRules(catalogue)` expands it into ordinary
// probe rules, each carrying `class`, so they are delivered, switched and reported like any other; they
// start in monitor mode.

/** A call a class rule watches: the package's function, and where in the call the input is. */
export interface ClassRuleSink {
  package: string;
  /** The function, by its probe name; or by `fingerprint` where its name is positional. */
  function?: string;
  /** The function's fingerprint: one rule then covers each build of the package that carries it. */
  fingerprint?: string;
  /** Versions the sink was checked against. */
  versions: string;
  /** The check target: `arg:1`, `arg:0.url`. */
  on: string;
  /** The form of the input there: an object walked for keys, a property path, a command or a file path. */
  form: 'object' | 'path' | 'command' | 'file';
}

export interface ProbeClass {
  id: string;
  title: string;
  sinks: readonly ClassRuleSink[];
}

// `__proto__` reaches Object.prototype directly; `prototype` under `constructor` reaches it from any
// instance. `constructor` or `prototype` alone is an ordinary field name in application data.
const POLLUTION_KEYS = ['__proto__', 'constructor.prototype'];
const POLLUTION_PATH = '/(?:^|[.\\[\\]\'"])(?:__proto__|constructor[.\\[\\]\'"]+prototype)(?:[.\\[\\]\'"]|$)/';
// Characters a shell reads as syntax: separators, pipes, substitution, redirection, newlines.
const SHELL_SYNTAX = '/[;&|`$<>\\n\\r]/';
// A `..` segment, with either separator.
const PARENT_SEGMENT = '/(?:^|[\\\\/])\\.\\.(?:[\\\\/]|$)/';

/** The check a class rule makes at a sink. */
export function classCheck(sink: ClassRuleSink): Record<string, unknown> {
  switch (sink.form) {
    case 'object':
      return { on: sink.on, type: 'deniedKeys', value: POLLUTION_KEYS };
    case 'path':
      // A dotted path, or a path given as a list of keys.
      return {
        any: [
          { on: sink.on, type: 'regex', value: POLLUTION_PATH },
          { on: `${sink.on}.*`, type: 'in', value: ['__proto__'] },
          { on: sink.on, type: 'deniedKeys', value: ['constructor.prototype'] },
        ],
      };
    case 'command':
      // An application's own command may pipe or redirect: only a request input that carries shell syntax
      // and reached the command counts.
      return { on: sink.on, type: 'fromRequest', where: { on: 'item', type: 'regex', value: SHELL_SYNTAX } };
    case 'file':
      return { on: sink.on, type: 'fromRequest', where: { on: 'item', type: 'regex', value: PARENT_SEGMENT } };
  }
}

export interface ClassProbeRuleOptions {
  /** Only these classes (by id); all of them when not given. */
  classes?: readonly string[];
  /** `monitor` (the default) reports; `block` stops the call. */
  mode?: 'monitor' | 'block';
}

/** The probe rules of a catalogue's classes: one per sink, with `class` set to the class's id. */
export function classProbeRules(catalogue: readonly ProbeClass[], options: ClassProbeRuleOptions = {}): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const cls of catalogue) {
    if (options.classes && !options.classes.includes(cls.id)) continue;
    for (const sink of cls.sinks) {
      out.push({
        id: `class-${cls.id}-${sink.package}-${sink.function ?? sink.fingerprint}`.slice(0, 128),
        kind: 'probe',
        class: cls.id,
        title: cls.title,
        probe: {
          package: sink.package,
          ...(sink.function !== undefined ? { function: sink.function } : {}),
          ...(sink.fingerprint !== undefined ? { fingerprint: sink.fingerprint } : {}),
          versions: sink.versions,
        },
        check: classCheck(sink),
        action: 'block',
        mode: options.mode ?? 'monitor',
      });
    }
  }
  return out;
}
