// Edge-case correctness driver. `./activate.mjs` runs before the package loads; with every probe switched
// on there (checks that never block), the rules resolve as the package registers its probes.
import { probeStatus } from './runtime.mjs';
import './activate.mjs';
import R from 'edgecases';
import * as S from 'edgecases/strict.mjs';

(async () => {
  R.asyncP = await R.asyncP;
  R.asyncGen = await R.asyncGen;
  // Function source text and stack columns change by design; source maps restore the columns.
  delete R.toStr;
  delete R.fnCtorStack;
  console.log(JSON.stringify({ ...R, strict: S.R, strictThis: S.t(), active: probeStatus().stats.hits > 0, patched: probeStatus().stats.patched > 0 }));
})();
