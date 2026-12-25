// Runs the page script inside a stand-in for the client window. Nothing here talks to a real
// client: the bridge, the WebSocket, the stores and the module loader are all fixtures.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const AGENT_PATH = path.resolve(import.meta.dirname, '..', 'collector', 'agent.js');
const TOKEN = 'T'.repeat(43);
const WS_URL = 'ws://127.0.0.1:1/agent';

function loadAgent(globals = {}, options = {}) {
  const source = fs.readFileSync(AGENT_PATH, 'utf8')
    .split('__GZT_QMX_AGENT_WS_URL__').join(JSON.stringify(WS_URL))
    .split('__GZT_QMX_AGENT_TOKEN__').join(JSON.stringify(TOKEN));

  const posted = [];
  const sockets = [];
  const timers = [];
  const bridgeHandlers = new Map();
  const bridgeCalls = [];
  const socket = { readyState: 1, close() {}, send: (text) => posted.push(JSON.parse(text)) };
  const bridge = {
    on(channel, handler) {
      if (!bridgeHandlers.has(channel)) bridgeHandlers.set(channel, []);
      bridgeHandlers.get(channel).push(handler);
    },
    send(...args) {
      bridgeCalls.push(args);
      return options.bridgeAnswer ? options.bridgeAnswer(args) : undefined;
    },
  };
  const fire = (channel, ...args) => {
    for (const handler of bridgeHandlers.get(channel) || []) handler(...args);
  };

  const context = {
    console,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    navigator: { userAgent: 'Mozilla/5.0 Chrome/126.0.0.0 Electron/31.7.6 Safari/537.36' },
    document: { title: 'fixture page title', querySelector: () => null },
    localStorage: { length: 0, key: () => null, getItem: () => null },
    WebSocket: function FixtureSocket(url, protocols) {
      sockets.push({ url, protocols });
      return socket;
    },
    __GZT_QMX_AGENT_WS_URL__: WS_URL,
    __GZT_QMX_AGENT_TOKEN__: TOKEN,
    ...globals,
  };
  context.window = context;
  if (!options.noBridge) {
    // A fixture may bring its own bridge object (for example one without the on method)
    context.__ContextBridge__ = Object.prototype.hasOwnProperty.call(globals, '__ContextBridge__') ? globals.__ContextBridge__ : bridge;
  }

  let api = null;
  if (!options.startup) context.__GZT_QMX_AGENT_TEST_HOOK__ = (exposed) => { api = exposed; };
  vm.createContext(context);
  vm.runInContext(source, context, { filename: 'agent-fixture.js' });
  return { api, context, posted, sockets, socket, timers, bridge, fire, bridgeCalls };
}

/** A stand-in for the webpack runtime of the client: the chunk array and the module table. */
function webpackFixture(moduleForKnown) {
  const required = [];
  const tableTouches = [];
  const table = {};
  for (let i = 0; i < 3000; i++) table['0x' + i.toString(16)] = () => ({});
  Object.defineProperty(table, 'size', { get() { tableTouches.push('size'); return 3000; } });
  const wr = (id) => {
    required.push(id);
    if (id === 0x77c12) return moduleForKnown;
    throw new Error('fixture: module ' + id + ' was executed');
  };
  Object.defineProperty(wr, 'm', { get() { tableTouches.push('m'); return table; } });
  const chunkArray = {
    push(chunk) {
      const callback = chunk && chunk[2];
      if (typeof callback === 'function') callback(wr);
      return 0;
    },
  };
  return { chunkArray, required, tableTouches, wr };
}

export { loadAgent, webpackFixture, TOKEN, WS_URL };
