import { existsSync, mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';

import { sanitizeError } from '../../logging/log.js';

const IN_PROGRESS_NAME = 'gzt-backup.inprogress';
/** The heap of the thread a backup is made in. The copy is made by SQLite, not by JavaScript: little is needed. */
const THREAD_HEAP_MB = 48;

const slotFile = (backupDir, slot) => path.join(backupDir, `gzt-backup-${slot}.db`);

/** Starts the thread of one backup. @param {{ dbPath: string, backupDir: string, slots: number, slotIndex: number }} data */
export function spawnBackupWorker(data) {
  return new Worker(new URL('./backup-worker.js', import.meta.url), { workerData: data, resourceLimits: { maxOldGenerationSizeMb: THREAD_HEAP_MB } });
}

/**
 * Makes a backup in a thread of its own.
 *
 * On the main thread the copy holds back everything for its whole length: about
 * five seconds at 150 MB, which is what the watchdog gives its health check
 * before it takes the workbench for hung. In a thread the pages and the health
 * check are answered meanwhile.
 *
 * @param {{ dbPath: string, backupDir: string, slots: number, slotIndex: number }} options
 * @param {{ spawn?: (data: object) => import('node:worker_threads').Worker }} [deps]
 * @returns {{ done: Promise<{ file: string, bytes: number, slot: number }>, stop(): Promise<number> }}
 *   `done` resolves with what `runBackup` gives, or rejects with the reason the copy could not be made;
 *   when the stop ended the thread, the reason has `byStop` set, and is no failure of the backup;
 *   `stop` ends the thread (a leftover in-progress file is dealt with by the next backup)
 */
export function startBackup(options, { spawn = spawnBackupWorker } = {}) {
  let worker = null;
  let settled = false;
  /** Set when the stop is asked for: a thread that goes from then on without a word was ended by it. */
  let stopping = false;
  const done = new Promise((resolve, reject) => {
    const fail = (err) => {
      settled = true;
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    try {
      worker = spawn(options);
    } catch (err) {
      fail(err);
      return;
    }
    worker.on('message', (message) => {
      if (settled) return;
      if (message?.type === 'done') {
        settled = true;
        resolve({ file: message.file, bytes: message.bytes, slot: message.slot });
      } else if (message?.type === 'failed') {
        fail(new Error(String(message.error || 'the backup failed')));
      }
    });
    // A thread that ends without saying it is done, as one that is stopped does, has not made the backup.
    worker.on('error', fail);
    worker.on('exit', (code) => fail(Object.assign(new Error(`the thread of the backup ended with code ${code} before it was done`), stopping ? { byStop: true } : {})));
  });
  return {
    done,
    stop: () => {
      if (worker === null) return Promise.resolve(0);
      stopping = true;
      return worker.terminate();
    },
  };
}

/**
 * Copies the database into one fixed slot with `VACUUM INTO`.
 *
 * Nothing is deleted, ever. The copy is first written to a fixed in-progress
 * name and then renamed onto the slot's file, which replaces the backup that
 * was there before.
 *
 * A leftover in-progress file (a run that crashed halfway) is emptied where it
 * lies. It is never moved onto a slot: a slot holds either the backup it held
 * before or a complete new one, so a copy that fails costs no backup. SQLite
 * takes an existing target for VACUUM INTO only when it is empty.
 *
 * @param {{ dbPath: string, backupDir: string, slots: number, slotIndex: number }} options
 * @returns {{ file: string, bytes: number, slot: number }}
 */
export function runBackup({ dbPath, backupDir, slots, slotIndex }) {
  mkdirSync(backupDir, { recursive: true });
  const slot = ((slotIndex % slots) + slots) % slots;
  const target = slotFile(backupDir, slot);
  const inProgress = path.join(backupDir, IN_PROGRESS_NAME);
  if (existsSync(inProgress)) writeFileSync(inProgress, '');

  const source = new DatabaseSync(dbPath, { readOnly: true });
  try {
    // A file that is locked for a moment is waited for, as on every other
    // connection, instead of the backup failing at once.
    source.exec('pragma busy_timeout = 15000');
    source.prepare('VACUUM INTO ?').run(inProgress);
  } finally {
    source.close();
  }
  renameSync(inProgress, target);
  return { file: target, bytes: statSync(target).size, slot };
}
