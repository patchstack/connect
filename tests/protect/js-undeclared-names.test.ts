import { describe, it, expect } from 'vitest';
import ts from 'typescript';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

// The runtime's JavaScript sources are not type-checked (no checkJs), and a name a refactor removed only
// fails when that line runs, which a `try` meant to fail open can then hide. This reads every JavaScript
// file under src with the type checker and fails on any name that is not declared.
const UNDECLARED = new Set([2304, 2552, 2662, 2663]);

function jsFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) jsFiles(path, out);
    else if (/\.m?js$/.test(name)) out.push(path);
  }
  return out;
}

describe('JavaScript sources', () => {
  it('use no undeclared names', () => {
    const files = jsFiles('src');
    const program = ts.createProgram(files, {
      allowJs: true,
      checkJs: true,
      noEmit: true,
      skipLibCheck: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      types: ['node'],
      lib: ['lib.es2023.d.ts', 'lib.dom.d.ts'],
    });
    const found = ts
      .getPreEmitDiagnostics(program)
      .filter((d) => UNDECLARED.has(d.code) && d.file && files.includes(d.file.fileName))
      .map((d) => `${d.file!.fileName}:${d.file!.getLineAndCharacterOfPosition(d.start!).line + 1} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`);
    expect(found).toEqual([]);
  }, 60_000);
});
