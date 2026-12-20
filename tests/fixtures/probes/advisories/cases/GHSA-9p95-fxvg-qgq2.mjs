// simple-git: clone arguments or instance config can pass `-c protocol.ext.allow=always` to git.
import simpleGit from 'simple-git';

export default {
  ghsa: 'GHSA-9p95-fxvg-qgq2',
  cve: 'CVE-2022-25912',
  package: 'simple-git',
  version: '3.14.1',
  affected: '< 3.15.0',
  class: 'Command injection',
  target: 'dist/cjs/index.js and dist/esm/index.js GitExecutorChain.gitResponse(task, command, args, outputHandler, logger)',
  // The fix throws on a -c switch whose value turns on a protocol (protocol.*.allow).
  // No file: the package ships the same function in its CommonJS and ES module builds.
  rule: {
    probe: { package: 'simple-git', versions: '< 3.15.0', function: 'GitExecutorChain.gitResponse' },
    check: {
      all: [
        { on: 'arg:2.*', type: 'equals', value: '-c' },
        { on: 'arg:2.*', type: 'regex', value: '/^\\s*protocol\\.[a-z.]*allow/i' },
      ],
    },
  },
  run: (input) => simpleGit({ config: input.config ?? [] }).clone(input.repo, input.dir, input.options),
  shows: (observed) => {
    const args = observed.result?.args;
    return Array.isArray(args) && args.some((a, i) => a === '-c' && args[i + 1] === 'protocol.ext.allow=always');
  },
  benign: [
    { repo: 'https://example.com/repo.git', dir: './repo', options: ['--depth', '1'] },
    { config: ['core.autocrlf=false'], repo: 'https://example.com/repo.git', dir: './repo', options: { '--branch': 'main' } },
  ],
  unsafe: [
    { repo: 'https://example.com/repo.git', dir: './repo', options: ['-c', 'protocol.ext.allow=always'] },
    { config: ['protocol.ext.allow=always'], repo: 'https://example.com/repo.git', dir: './repo' },
  ],
};
