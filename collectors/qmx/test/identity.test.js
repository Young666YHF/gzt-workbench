import test from 'node:test';
import assert from 'node:assert/strict';
import { loadAgent, TOKEN } from './agent-harness.js';

const SELF = '10000101';
const OTHER = '10000102';

/** A pinia stand-in holding only the given stores. */
function pinia(stores) {
  return { _s: new Map(Object.entries(stores)) };
}
function withPinia(app) {
  return { document: { title: 't', querySelector: () => ({ __vue_app__: { config: { globalProperties: { $pinia: app } } } }) } };
}

test('resolveOwnId takes the id from the login config, else from the account store, else nothing', async (t) => {
  const { api } = loadAgent();
  assert.equal(typeof api.resolveOwnId, 'function');

  await t.test('login config as an object, or as the JSON string the client stores', () => {
    assert.equal(api.resolveOwnId({ loginConfig: { id: SELF } }), SELF);
    assert.equal(api.resolveOwnId({ loginConfig: { userId: SELF } }), SELF);
    assert.equal(api.resolveOwnId({ loginConfig: '{"id":"' + SELF + '"}' }), SELF);
  });
  await t.test('the login config wins when the two sources disagree', () => {
    assert.equal(api.resolveOwnId({ loginConfig: { id: SELF }, accountStore: { loginUserInfo: { userId: OTHER } } }), SELF);
  });
  await t.test('the account store: loginUserInfo, userInfo or user', () => {
    assert.equal(api.resolveOwnId({ accountStore: { loginUserInfo: { userId: OTHER } } }), OTHER);
    assert.equal(api.resolveOwnId({ accountStore: { userInfo: { id: OTHER } } }), OTHER);
    assert.equal(api.resolveOwnId({ accountStore: { user: { user: { id: OTHER } } } }), OTHER);
    assert.equal(api.resolveOwnId({ loginConfig: null, accountStore: { loginUserInfo: { userId: OTHER } } }), OTHER);
  });
  await t.test('values that are not an id do not count', () => {
    for (const loginConfig of [{}, { id: '' }, { id: '   ' }, { id: true }, { id: {} }, { id: 'undefined' }, { id: 'null' }, '{broken', '[]', '"x"', 0]) {
      assert.equal(api.resolveOwnId({ loginConfig }), null, 'login config ' + JSON.stringify(loginConfig) + ' produced an id');
      assert.equal(api.resolveOwnId({ loginConfig, accountStore: { loginUserInfo: { userId: OTHER } } }), OTHER);
    }
  });
  await t.test('nothing is returned when neither source answers', () => {
    assert.equal(api.resolveOwnId({}), null);
    assert.equal(api.resolveOwnId(), null);
    assert.equal(api.resolveOwnId({ loginConfig: undefined, accountStore: null }), null);
    assert.equal(api.resolveOwnId({ loginConfig: {}, accountStore: { chatStore: { current: OTHER } } }), null);
    assert.equal(api.resolveOwnId({ accountStore: { contactStore: { users: [OTHER] } } }), null);
  });
});

test('discoverMyUserId asks only the two reliable sources', async () => {
  const asked = [];
  const loginConfig = { id: SELF };
  const globals = withPinia(pinia({ 'account-store': { $state: { loginUserInfo: { userId: OTHER } } }, 'chat-store': { $state: { current: OTHER } } }));
  Object.assign(globals, {
    configCtx: { async get(key) { asked.push('configCtx.get ' + key); return loginConfig; } },
    userCtx: { async list() { asked.push('userCtx.list'); return [{ userId: OTHER }]; }, async get() { asked.push('userCtx.get'); return {}; } },
    localStorage: {
      length: 1,
      key: () => 'fixture-user',
      getItem: () => '{"id":"' + OTHER + '"}',
    },
  });
  const { api } = loadAgent(globals);
  assert.equal(await api.discoverMyUserId(), SELF);
  assert.deepEqual(asked, ['configCtx.get __LZ_SDK_.user.user']);
  assert.equal(api.AGENT.myUserId, SELF);
});

test('the guesses the old code made are not sources any more', async () => {
  const asked = [];
  const globals = withPinia(pinia({ 'contact-store': { $state: {} }, 'chat-store': { $state: { current: OTHER } } }));
  Object.assign(globals, {
    userCtx: { async list() { asked.push('list'); return [{ userId: OTHER }]; } },
    localStorage: { length: 2, key: (i) => ['fixture-user', 'fixture-account'][i], getItem: () => '{"userId":"' + OTHER + '"}' },
  });
  const { api } = loadAgent(globals);
  assert.equal(await api.discoverMyUserId(), null);
  assert.equal(api.AGENT.myUserId, null);
  assert.deepEqual(asked, [], 'the local user table was read');
});

test('the id is reported in hello without the page title, the page address or the credential', async () => {
  const { api, posted, socket } = loadAgent({ configCtx: { async get() { return '{"id":"' + SELF + '"}'; } }, appApi: { async getAppVersion() { return '3.17.2'; } } });
  api.AGENT.ws = socket;
  await api.hello();
  assert.equal(posted.length, 1);
  const hello = posted[0];
  assert.equal(hello.type, 'hello');
  assert.equal(hello.myUserId, SELF);
  assert.deepEqual(hello.versions, { app: '3.17.2', electron: '31.7.6' });
  assert.equal(Object.prototype.hasOwnProperty.call(hello, 'title'), false);
  const text = JSON.stringify(hello);
  assert.equal(text.includes('fixture page title'), false);
  assert.equal(text.includes(TOKEN), false);
  const again = loadAgent();
  assert.equal(await again.api.discoverMyUserId(), null);
});
