// The oldest Node.js this package runs on, as `engines.node` in package.json declares it. npm only warns
// (EBADENGINE) when it installs on an older one, so the CLI says it itself.

export const MINIMUM_NODE = '22.12.0';

/** Whether `version` (as `process.versions.node` gives it) is at least `MINIMUM_NODE`. */
export function nodeSupported(version: string = process.versions.node): boolean {
  const have = version.split('.').map((part) => Number.parseInt(part, 10));
  const need = MINIMUM_NODE.split('.').map((part) => Number.parseInt(part, 10));
  for (let i = 0; i < need.length; i++) {
    const a = have[i] ?? 0;
    if (Number.isNaN(a)) return true; // a version this cannot read is not one to refuse
    if (a !== need[i]) return a > need[i]!;
  }
  return true;
}

export function unsupportedNodeMessage(version: string = process.versions.node): string {
  return `Patchstack Connect needs Node.js ${MINIMUM_NODE} or later, and this is Node.js ${version}. Upgrade Node.js, then run the command again.`;
}
