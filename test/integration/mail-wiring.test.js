import test from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from '../../src/server/main.js';
import { onFreePort } from '../helpers/live.js';

const silent = { info() {}, warn() {}, error() {} };

test('the workbench gives the mail runner its own configuration and scores messages when its run writes them', async () => {
  const made = [];
  const createSync = (options) => {
    const stub = {
      start: () => new Promise(() => {}),
      stop: () => Promise.resolve(),
      state: () => ({ channel: options.channel, status: 'idle', lastRunAt: 0, lastOkAt: 0, lastError: '', progress: 0, detail: {} }),
    };
    made.push({ options, stub });
    return stub;
  };
  const { result: server, config } = await onFreePort('mail-wiring', (config) => startServer({ config, logger: silent, createSync }), (config) => {
    config.mail.enabled = true;
  });
  try {
    const call = made.find((one) => one.options.channel === 'mail');
    assert.ok(call !== undefined);
    assert.equal(call.options.mail, config.mail);
    assert.equal(call.options.pollMs, 300000);
    assert.deepEqual(server.channels, ['wecom', 'mail']);
    let scored = 0;
    server.engine.score = async () => { scored += 1; return 0; };
    call.options.onEnd({ status: 'ok', written: 1, conversations: [] });
    for (let index = 0; index < 50 && scored === 0; index += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(scored, 1);
  } finally {
    await server.stop();
  }
});
