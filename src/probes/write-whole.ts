// Writing a file that other build processes may read or write at the same moment.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { threadId } from 'node:worker_threads';

/** A temporary name beside `file` for this process and thread, random, so it names no file already there. */
function temporaryName(file: string): string {
  return `${file}.${process.pid}.${threadId}.${randomBytes(4).toString('hex')}.tmp`;
}

/**
 * Write a file whole, through a temporary file of this process and thread renamed into place, so another
 * process never reads half of it. The temporary file is created new (`wx`): one already at that name is
 * not written through. Where the rename loses to another writer of the same content (Windows refuses to
 * replace a file in use), the file that is there is as good.
 */
export function writeWhole(file: string, text: string, mode?: number): void {
  mkdirSync(dirname(file), { recursive: true });
  const temp = temporaryName(file);
  writeFileSync(temp, text, { flag: 'wx', ...(mode === undefined ? {} : { mode }) });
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

/** `writeWhole`, without blocking; the folder must exist. */
export async function writeWholeAsync(file: string, text: string, mode?: number): Promise<void> {
  const temp = temporaryName(file);
  await writeFile(temp, text, { flag: 'wx', ...(mode === undefined ? {} : { mode }) });
  try {
    await rename(temp, file);
  } catch (error) {
    await unlink(temp).catch(() => {});
    if (!existsSync(file)) throw error;
  }
}
