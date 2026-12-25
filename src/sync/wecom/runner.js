import { Worker } from 'node:worker_threads';

import { codeStamp } from '../stamp.js';
import { createSync } from '../runner.js';
import { WECOM } from './map.js';
import { FILES, FOLDER } from './files.js';

/**
 * The WeCom channel's sync: what every channel's sync is (`../runner.js`),
 * with this channel's thread. The thread is the WeCom import (`worker.js`,
 * `sync.js`), told where the archive is beside what every thread is told; the
 * program files it loads are stamped when the sync is made (`files.js`).
 */

/** The heap of the importing thread, beside the 192 MB of the main one. */
const THREAD_HEAP_MB = 96;

/** Starts the thread of one run. @param {{ dbPath: string, archivePath: string, latePollMs: number, busyTimeoutMs?: number, codeStamp?: string }} data */
export function spawnWecomWorker(data) {
  return new Worker(new URL('./worker.js', import.meta.url), { workerData: data, resourceLimits: { maxOldGenerationSizeMb: THREAD_HEAP_MB } });
}

/**
 * @param {{ db: import('node:sqlite').DatabaseSync, dbPath: string, archivePath: string, latePollMs?: number, busyTimeoutMs?: number,
 *           logger?: { info: Function, warn: Function }, audit?: (action: string, detail: string) => void,
 *           onEnd?: (outcome: object) => void, now?: () => number, pollMs?: number, timeoutMs?: number,
 *           spawn?: (data: object) => import('node:worker_threads').Worker,
 *           setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout }} options
 */
export function createWecomSync({ archivePath, spawn = spawnWecomWorker, ...rest }) {
  return createSync({ ...rest, channel: WECOM, data: { archivePath }, stamp: codeStamp(FOLDER, FILES), spawn });
}
