import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProbeBuildSession } from '../../src/probes/build.js';
import { NO_COMPILER, setCompilerLoader } from '../../src/probes/transform.js';

describe('a build with no usable TypeScript compiler', () => {
  afterEach(() => {
    setCompilerLoader(null);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('says once, as an error, that probes are off, and says nothing where probes are switched off', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    setCompilerLoader(() => ({ version: '7.0.2' }));
    vi.stubEnv('PATCHSTACK_PROBES', '0');
    new ProbeBuildSession({ cacheDir: false });
    expect(error).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
    new ProbeBuildSession({ cacheDir: false });
    new ProbeBuildSession({ cacheDir: false }, 'edge');
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]![0]).toBe(`[patchstack] ${NO_COMPILER}`);
    expect(NO_COMPILER).toMatch(/no usable TypeScript compiler.*npm install -D typescript/);
  });
});
