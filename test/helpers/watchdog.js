// Helpers of the watchdog's rehearsal. The script is taken as it is written, with another port and another root
// (so that its log and its note land in a fixture, and the workbench it would start is nothing), and its two
// questions to the system - who listens on the port, and what that process is - are answered from a file. Asking
// the real system took ten seconds and more per run on a machine that was short of memory, and a rehearsal
// of them was cancelled at the minute a file is given. What is rehearsed is what the watchdog does with the
// answers: it asks its question over a real connection to a real stand-in, and it really stops it. The script as
// it is, with the real questions, was also rehearsed by hand before it was put to use.
//
// Each rehearsal starts PowerShell once or twice, and a start took seven seconds and a run twenty on a machine that
// was short of memory; so each test says how long it may take instead of standing at the suite's minute.

import { readFileSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { connect } from 'node:net';
import path from 'node:path';
import assert from 'node:assert/strict';

/** Put first in the copy, where a function goes before a cmdlet of the same name. */
const SYSTEM_QUESTIONS = `
# Rehearsal only: the two questions the watchdog asks the system are answered from a file, not from the system.
function Get-NetTCPConnection {
    param($LocalPort, $State, $ErrorAction)
    $book = Get-Content -LiteralPath $env:GZT_WATCHDOG_SYSTEM -Raw | ConvertFrom-Json
    foreach ($owner in $book.owners) { [pscustomobject]@{ OwningProcess = [int]$owner } }
}
function Get-CimInstance {
    # No $ErrorAction of its own: a function with [Parameter()] has the common one already.
    param([Parameter(Position = 0)][string]$ClassName, [string]$Filter)
    $book = Get-Content -LiteralPath $env:GZT_WATCHDOG_SYSTEM -Raw | ConvertFrom-Json
    $processId = [int]($Filter -replace '\\D', '')
    $known = $book.processes.$processId
    if ($null -eq $known) { return }
    [pscustomobject]@{ ProcessId = $processId; Name = [string]$known.name; CommandLine = [string]$known.commandLine }
}

`;

/**
 * The watchdog as it is written, with only what a rehearsal needs changed. The question keeps its real five seconds
 * and the pause between two asks is nil; the numbers are pinned in launch.test.js.
 * @param {number} port
 * @param {string} root
 * @returns {string} the copy
 */
export function watchdogFor(port, root) {
  let source = readFileSync('scripts/ensure.ps1', 'utf8');
  const swap = (from, to) => {
    assert.equal(source.split(from).length - 1, 1, `expected "${from}" once in the watchdog`);
    source = source.replace(from, () => to);
  };
  swap('$port = 17800', `$port = ${port}`);
  swap('$root = Split-Path -Parent $PSScriptRoot', `$root = '${root.replace(/\\/g, '\\')}'`);
  swap('$healthPauseSeconds = 3', '$healthPauseSeconds = 0');
  const file = path.join(root, 'watchdog.ps1');
  writeFileSync(file, SYSTEM_QUESTIONS.replace(/\n/g, '\r\n') + source);
  // The copy looks for node.exe through the helper beside it, as the original does; the helper is copied beside the copy.
  writeFileSync(path.join(root, 'node-path.ps1'), readFileSync('scripts/node-path.ps1'));
  return file;
}

/**
 * A stand-in for the workbench: node listening on the port. It answers the health question with the right words,
 * or - `unfit` - with others at once, which is the same road for the watchdog as a workbench that takes the
 * connection and never answers, walked without a time-out per ask; or - `late` - wrongly `late` times and then
 * rightly, like a workbench on a machine that is short of memory.
 * @param {number} port
 * @param {boolean} unfit
 * @param {number} [late]
 * @returns {import('node:child_process').ChildProcess}
 */
export function standIn(port, unfit, late = 0) {
  const code = `(() => { let asked = 0; require('node:http').createServer((request, response) => { asked += 1; const right = ${unfit ? 'false' : `asked > ${late}`}; response.end(right ? '{"ok":true}' : '{}'); }).listen(Number(process.argv[1]), '127.0.0.1'); })()`;
  return spawn(process.execPath, ['--eval', code, String(port)], { windowsHide: true, stdio: 'ignore' });
}

/** Resolves when something answers on the port, or rejects when the stand-in could not listen (`EADDRINUSE`, for `onFreePort`). */
export async function listening(child, port) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw Object.assign(new Error('the stand-in exited before it listened'), { code: 'EADDRINUSE' });
    const open = await new Promise((resolve) => {
      const socket = connect(port, '127.0.0.1');
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', () => resolve(false));
    });
    if (open) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('the stand-in did not listen');
}

/**
 * What the system will answer the watchdog: the processes that listen on the port, and what each of them is. A
 * workbench of this project is a node.exe whose command line names the root's src\boot.js.
 * @param {string} root
 * @param {number} pid
 * @param {{ name?: string }} [what]
 * @returns {{ owners: number[], processes: Record<string, { name: string, commandLine: string }> }}
 */
export function systemBook(root, pid, what = {}) {
  return { owners: [pid], processes: { [pid]: { name: what.name ?? 'node.exe', commandLine: what.name === undefined ? `"node.exe" "${path.join(root, 'src', 'boot.js')}"` : 'something else' } } };
}

/**
 * Runs the copy once with the system answering from `book`.
 * @param {string} file
 * @param {ReturnType<typeof systemBook>} book
 * @param {string} root
 * @returns {{ status: number | null, output: string }}
 */
export function runWatchdog(file, book, root) {
  const bookFile = path.join(root, 'system.json');
  writeFileSync(bookFile, JSON.stringify(book));
  const run = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8', timeout: 60000, windowsHide: true, env: { ...process.env, GZT_WATCHDOG_SYSTEM: bookFile } });
  return { status: run.status, output: `${run.stdout ?? ''}${run.stderr ?? ''}` };
}

/** The workbench written down in the watchdog's note; undefined when none is. */
export function notedPid(state) {
  return JSON.parse(readFileSync(state, 'utf8').replace(/^﻿/, '')).unansweredPid;
}
