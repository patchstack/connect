/**
 * The read-only rules credential a hosted builder's workspace ships in the guard's rules file
 * (`_patchstack.rules_reader`), or undefined. Accepted only in the exact form Patchstack issues it.
 */
export function bundledRulesReader(rules) {
  const reader = rules?._patchstack?.rules_reader;
  return typeof reader === 'string' && /^rr_[0-9a-f]{48}-\d+$/.test(reader) ? reader : undefined;
}
