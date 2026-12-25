import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { readCollectorStatus, STALE_AFTER_MS, STATUS_FILE } from '../../src/server/read/collectorStatus.js';
import { fixture } from '../helpers.js';

// A quarter past three in the afternoon on the third of December, local time.
const NOW = new Date(2026, 11, 3, 15, 17, 1).getTime();
const MINUTE = 60000;
const REASON = '企业微信 5.0.16.6016 暂不支持，没有找到密钥';

/** A root with the collector's note beside where the archive would be, written anew on every run. */
function rootWith(name, content) {
  const dir = fixture(`collector-status-${name}`);
  mkdirSync(dir, { recursive: true });
  const archivePath = path.join(dir, 'wxwork_chat_archive.db');
  if (content !== undefined) writeFileSync(path.join(dir, STATUS_FILE), content);
  return archivePath;
}

const note = (state, reason = REASON, at = new Date(NOW - MINUTE).toISOString()) => JSON.stringify({ schema: 1, channel: 'wecom', state, reason, clientVersion: '5.0.16.6016', at });

test('nothing is said where the collector wrote no note, or where it says all is well', () => {
  assert.equal(readCollectorStatus(rootWith('none'), { nowMs: () => NOW }), null);
  assert.equal(readCollectorStatus(rootWith('ok', note('ok', '')), { nowMs: () => NOW }), null);
});

test('a note that is not ok is said with its own sentence', () => {
  assert.deepEqual(readCollectorStatus(rootWith('key', note('key_not_found')), { nowMs: () => NOW }), { state: 'key_not_found', reason: REASON });
  // Room around the sentence is not part of it.
  assert.equal(readCollectorStatus(rootWith('room', note('waiting_client', `  ${REASON}  `)), { nowMs: () => NOW }).reason, REASON);
  // A byte-order mark before the JSON is forgiven.
  assert.equal(readCollectorStatus(rootWith('bom', `\uFEFF${note('paused', '采集已暂停。')}`), { nowMs: () => NOW }).reason, '采集已暂停。');
});

test('a note without a sentence is said in the words of its state, and a state unknown here without one', () => {
  const said = (status) => readCollectorStatus(rootWith('word', JSON.stringify({ schema: 1, channel: 'wecom', state: status, at: new Date(NOW - MINUTE).toISOString() })), { nowMs: () => NOW });
  assert.equal(said('waiting_client').reason, '客户端没有运行。');
  assert.equal(said('not_managed').reason, '客户端不是经采集器启动的。');
  assert.equal(said('degraded').reason, '部分会话收不到正文。');
  assert.deepEqual(said('something-new'), { state: 'something-new', reason: '' });
});

test('a note that stood too long says the collector is not running, each channel by its own clock', () => {
  const justNow = new Date(NOW - STALE_AFTER_MS.wecom + MINUTE).toISOString();
  const tooOld = new Date(NOW - STALE_AFTER_MS.wecom - MINUTE).toISOString();
  assert.equal(readCollectorStatus(rootWith('fresh', note('key_not_found', REASON, justNow)), { nowMs: () => NOW }).reason, REASON);
  assert.deepEqual(readCollectorStatus(rootWith('old', note('key_not_found', REASON, tooOld)), { nowMs: () => NOW }), { state: 'key_not_found', reason: '采集器没有在运行。' });
  // Of Quantum Secret Message a note is believed for ten minutes only.
  const ten = new Date(NOW - STALE_AFTER_MS.qmx - MINUTE).toISOString();
  assert.equal(readCollectorStatus(rootWith('qmx', note('waiting_login', '', ten)), { nowMs: () => NOW, staleAfterMs: STALE_AFTER_MS.qmx }).reason, '采集器没有在运行。');
  // A time that does not read as one cannot vouch for the note.
  assert.equal(readCollectorStatus(rootWith('time', note('error', '', 'yesterday')), { nowMs: () => NOW }).reason, '采集器没有在运行。');
  assert.equal(readCollectorStatus(rootWith('no-time', JSON.stringify({ schema: 1, state: 'error', reason: REASON })), { nowMs: () => NOW }).reason, '采集器没有在运行。');
});

test('a file that is empty, half written, or of another shape is nothing', () => {
  for (const [index, content] of ['', '{', '[]', '"made up"', '{"state":4}', '{"state":""}', 'null', '{}'].entries()) {
    assert.equal(readCollectorStatus(rootWith(`shape-${index}`, content), { nowMs: () => NOW }), null, JSON.stringify(content));
  }
  // A directory without the note at all.
  assert.equal(readCollectorStatus(path.join(fixture('collector-status-dir-only'), 'a.db'), { nowMs: () => NOW }), null);
});
