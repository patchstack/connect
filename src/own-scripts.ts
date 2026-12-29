/**
 * The scan `setup` puts in npm's `dependencies` script. `setup` writes it, `guide` prints it, and the plain
 * HTML check has to recognise it as this package's own, so all three read it from here.
 *
 * It may not fail the npm command: npm also runs the script after removing Connect itself, when the binary is
 * already gone. The parentheses keep a preceding command's failure visible, and `exit 0` works in both sh and
 * cmd.
 */
export const PACKAGE_CHANGE_SCRIPT = '(patchstack-connect scan || exit 0)';
