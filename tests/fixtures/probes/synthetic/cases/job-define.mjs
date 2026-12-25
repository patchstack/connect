// A bundled module build in a folder with its own package.json: words that turn on a script.
import queue from 'cmd-queue';

export default {
  id: 'synthetic-job-define',
  package: 'cmd-queue',
  rule: {
    probe: { package: 'cmd-queue', versions: '< 4.8.7', function: 'JobPipeline.finalize' },
    check: {
      all: [
        { on: 'arg:2.*', type: 'equals', value: '--define' },
        { on: 'arg:2.*', type: 'regex', value: '/^\\s*script\\.[a-z-]*run/i' },
      ],
    },
  },
  run: (words) => queue().submit(words),
  shows: (observed) => observed.result?.argv?.some((word) => /script\./i.test(word)) === true,
  benign: [['assemble'], ['--define', 'color=auto', 'test'], ['test', '--filter', 'script.pre-run']],
  unsafe: [['--define', 'script.pre-run=./setup.sh', 'assemble'], ['--define', ' SCRIPT.post-run=1']],
};
