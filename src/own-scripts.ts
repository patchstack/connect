/**
 * The scan `setup` puts in npm's `dependencies` script. `setup` writes it, `guide` prints it, and the plain
 * HTML check has to recognise it as this package's own, so all three read it from here.
 *
 * It may not fail the npm command: npm also runs the script after removing Connect itself, when the binary is
 * already gone. The parentheses keep a preceding command's failure visible, and `exit 0` works in both sh and
 * cmd.
 */
export const PACKAGE_CHANGE_SCRIPT = '(patchstack-connect scan || exit 0)';

/** The steps `setup` adds to the project's lifecycle and build scripts, each as it writes it. */
export const SCAN_COMMAND = 'patchstack-connect scan';
export const MAP_COMMAND = 'patchstack-connect map --upload';
export const MARK_BUILD_COMMAND = 'patchstack-connect mark-build';
/** What `setup --dev` puts before the project's own dev command. */
export const DEV_WRAPPER = 'patchstack-connect dev -- ';
