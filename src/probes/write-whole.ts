// Writing a file that other build processes may read or write at the same moment.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { threadId } from 'node:worker_threads';

/**
 * Write a file whole, through a temporary file of this process and thread renamed into place, so another
 * process never reads half of it. Where the rename loses to another writer of the same content (Windows
 * refuses to replace a file in use), the file that is there is as good.
 */
export function writeWhole(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${threadId}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(temp, text);
  try {
    renameSync(temp, file);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // Already gone.
    }
    if (!existsSync(file)) throw error;
  }
}
