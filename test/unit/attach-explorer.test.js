import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { openInExplorer } from '../../src/server/attach/explorer.js';

/** A starter of processes that keeps what it was asked and gives a process that is never really there. */
function fakeSpawn(fail) {
  const asked = [];
  const spawn = (command, args, options) => {
    asked.push({ command, args, options });
    const child = new EventEmitter();
    child.unref = () => asked.push('unref');
    if (fail) setImmediate(() => child.emit('error', new Error('no Explorer today')));
    return child;
  };
  return { asked, spawn };
}

test('the Explorer is asked to show the folder of the file with the file chosen, as one argument, and is not waited for', () => {
  const { asked, spawn } = fakeSpawn(false);
  const file = 'D:\\WXWork\\some folder\\Cache\\File\\报表 终版.xlsx';
  assert.equal(openInExplorer(file, { spawn }), true);
  assert.deepEqual(asked, [
    {
      // "/select," and then the path by itself: so that a path with spaces in it is not cut in two.
      command: 'explorer.exe',
      args: ['/select,', file],
      options: { detached: true, stdio: 'ignore', windowsHide: true },
    },
    'unref',
  ]);
});

test('an Explorer that cannot be started is no crash: the error comes later, from the event loop', async () => {
  const { spawn } = fakeSpawn(true);
  openInExplorer('D:\\a.png', { spawn });
  // Without a listener on it, an error event would be an uncaught exception and the process would die.
  await new Promise((resolve) => setImmediate(resolve));
});
