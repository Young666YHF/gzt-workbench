import { createServer } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../../src/server/config.js';
import { fixture, freshDbFile } from '../helpers.js';

/**
 * A workbench on a real port, as a browser would reach it: a page cannot be
 * shown a stream of events through `app.inject`, and stopping while a stream
 * is open can only be seen on a real connection.
 */

/** A port that was free a moment ago. */
export async function freePort() {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

/** An address from elsewhere, other than the loopback one, for the tests that show where a page has to go. */
const ELSEWHERE = 'https://workbench.example';

/** The configuration of a workbench that answers on `port`, with a database of its own under the fixture `name`. */
export function configFor(name, port) {
  const root = fixture(name);
  mkdirSync(path.join(root, 'config'), { recursive: true });
  // Every channel is off by default: the WeCom one is switched on here (its sync is what these tests watch), the QMX
  // channel is left out unless the test names it, and the address from elsewhere is another than the loopback one.
  writeFileSync(path.join(root, 'config', 'app.json'), JSON.stringify({ port, publicUrl: ELSEWHERE, wecom: { enabled: true }, qmx: { enabled: false }, mail: { enabled: false } }));
  const config = loadConfig(root);
  config.db.path = freshDbFile(path.join(root, 'gzt.db'));
  // No test reads the owner's archives: a channel whose archive a test does not make itself finds none, and says so.
  for (const channel of ['wecom', 'qmx']) config[channel].archivePath = path.join(root, 'no-archive', `${channel}.db`);
  return config;
}

/**
 * What the tests that run the process body write as its config/app.json: the
 * settings of the test, the port, and both channels' archives under the
 * fixture, so that no test reads the owner's archives (a test that names an
 * archive gets it). The QMX channel is left out unless the test names it; the WeCom one is switched on unless the
 * test switches it off.
 * @param {string} root
 * @param {object} settings what config/app.json holds beside the port and the archives
 * @param {number} port
 */
export function writeProcessConfig(root, settings, port) {
  mkdirSync(path.join(root, 'config'), { recursive: true });
  const nowhere = (channel) => path.join(root, 'no-archive', `${channel}.db`);
  writeFileSync(
    path.join(root, 'config', 'app.json'),
    JSON.stringify({
      publicUrl: ELSEWHERE,
      ...settings,
      port,
      qmx: { archivePath: nowhere('qmx'), enabled: false, ...settings.qmx },
      wecom: { archivePath: nowhere('wecom'), enabled: true, ...settings.wecom },
      mail: { enabled: false, ...settings.mail },
    }),
  );
}

/**
 * `work` on a configuration whose port was free a moment ago. The files of a
 * suite run side by side, and another may take the port in between: rarely,
 * and then the work is begun once more on another port.
 * @template T
 * @param {string} name
 * @param {(config: object) => Promise<T>} work
 * @param {(config: object) => void} [prepare] what must be in place before the work begins
 * @returns {Promise<{ result: T, config: object, port: number }>}
 */
export async function onFreePort(name, work, prepare = () => {}) {
  for (let attempt = 0; ; attempt += 1) {
    const config = configFor(name, await freePort());
    prepare(config);
    try {
      return { result: await work(config), config, port: config.port };
    } catch (err) {
      // The port was taken in between, and the workbench could not listen.
      if (attempt >= 2 || err.code !== 'EADDRINUSE') throw err;
    }
  }
}
