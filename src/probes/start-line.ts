// The start line for a server that is itself an installed package (a CMS, a proxy, a tool server started
// from its bin), with Connect's preload and probes: `node --import @patchstack/connect/register <script>`.
//
// A start line rather than a wrapper that starts the server: no process sits between the platform and the
// server, so signals, exit codes and stdin reach the server as they did, and no NODE_OPTIONS carries the
// preload into the processes the server starts itself.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';

export type StartLine = { line: string; script: string } | { problem: string };

const BIN_NAME = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i;

/** Quote an argument for a package.json script (sh, and cmd for plain words). */
function quote(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `"${arg.replace(/(["\\$`])/g, '\\$1')}"`;
}

/**
 * The start line for `bin` (a name in `node_modules/.bin`) run from `dir`, with `args`: the script the bin
 * links to, run by Node with the preload. A bin that is not a Node script (a shell script, a native binary)
 * cannot take the preload and has no start line.
 */
export function serverStartLine(dir: string, bin: string, args: readonly string[] = []): StartLine {
  if (!BIN_NAME.test(bin)) return { problem: `"${bin.slice(0, 64)}" is not the name of an installed command` };
  const link = join(dir, 'node_modules', '.bin', bin);
  if (!existsSync(link)) return { problem: `no ${bin} in node_modules/.bin: install the package that provides it first` };
  let script: string;
  try {
    script = realpathSync(link);
  } catch {
    return { problem: `${bin} could not be resolved` };
  }
  let head = '';
  try {
    head = readFileSync(script, 'utf8').slice(0, 256);
  } catch {
    return { problem: `${bin} could not be read` };
  }
  let isNode = /\.[cm]?js$/.test(script) || /^#!.*\bnode\b/.test(head);
  if (!isNode) {
    // pnpm (and cmd-shim) write a shell script that runs Node on the package's script.
    let text = '';
    try {
      text = readFileSync(script, 'utf8').slice(0, 4096);
    } catch {
      // Read above; nothing more to learn.
    }
    const shim = /exec\s+node\s+"\$basedir\/([^"]+)"\s+"\$@"/.exec(text);
    if (shim?.[1]) {
      try {
        script = realpathSync(join(dirname(link), shim[1]));
        isNode = true;
      } catch {
        return { problem: `${bin} runs a script that could not be found` };
      }
    }
  }
  if (!isNode) return { problem: `${bin} is not a Node script, so it cannot take the preload` };
  let base = dir;
  try {
    base = realpathSync(dir);
  } catch {
    // The folder as given.
  }
  const rel = relative(base, script);
  const shown = isAbsolute(rel) || rel.startsWith('..') ? script : `.${sep}${rel}`.split(sep).join('/');
  return { line: ['node', '--import', '@patchstack/connect/register', shown, ...args].map(quote).join(' '), script };
}
