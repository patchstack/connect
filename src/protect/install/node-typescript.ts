import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Options that put a loader in front of Node (tsx, ts-node), which resolves `.js` to `.ts` and reads JSON
// without an import attribute, as a compiler does.
const LOADER_FLAG = /^(?:--import|--loader|--experimental-loader|--require|-r)(?:=|$)/;
// Options whose value may follow as the next word, so that word is not the script.
const VALUE_FLAG = /^(?:--env-file|--env-file-if-exists|--conditions|-C|--input-type|--watch-path|--title|--stack-size|--max-old-space-size|--inspect-port)$/;

/**
 * Does one of the package's scripts run a TypeScript file with Node itself (`node server.ts`, `node --watch
 * src/main.ts`)? Node then strips the types and loads the file as it is: an import has to name the file it
 * means, `.ts` included, and a JSON import needs `with { type: "json" }`. tsx, ts-node and a compiler each
 * accept either form; Node alone does not.
 */
export function nodeRunsTypeScript(cwd: string): boolean {
  let scripts: unknown;
  try {
    scripts = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')).scripts;
  } catch {
    return false;
  }
  if (!scripts || typeof scripts !== 'object') return false;
  return Object.values(scripts).some((script) => typeof script === 'string' && runsTypeScript(script));
}

function runsTypeScript(script: string): boolean {
  return script.split(/&&|\|\||[;|&]/).some((command) => {
    const words = command.trim().split(/\s+/);
    // Past any `NAME=value` settings and an `env` or `cross-env` in front.
    let index = 0;
    while (index < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index]!) || /^(?:env|cross-env)$/.test(words[index]!))) index++;
    if (words[index] !== 'node') return false;
    for (let at = index + 1; at < words.length; at++) {
      const word = words[at]!;
      if (LOADER_FLAG.test(word)) return false;
      if (word.startsWith('-')) {
        if (VALUE_FLAG.test(word)) at++;
        continue;
      }
      return /\.(?:ts|mts)$/.test(word);
    }
    return false;
  });
}
