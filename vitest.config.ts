import { readFileSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // The package version the runtime names on its rules request; the builds define the same constant.
  define: {
    __PATCHSTACK_CONNECT_VERSION__: JSON.stringify(
      (JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string }).version,
    ),
  },
  // The probe self-test's canary, which the built runtime imports from the package's own export.
  resolve: {
    alias: [{ find: /^@patchstack\/connect\/probe-canary$/, replacement: new URL('./src/protect/probe-canary.cjs', import.meta.url).pathname }],
  },
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    setupFiles: ['tests/setup-env.ts'],
  },
});
