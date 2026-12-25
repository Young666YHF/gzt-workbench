import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiError, NotAuthenticatedError } from '../../web/src/lib/api.ts';
import { sessionEnded, describeFailure, failureNotice } from '../../web/src/lib/failure.ts';

const DOWN = {
  kind: 'network',
  title: '连不上工作台',
  detail: '工作台进程可能没有在运行。登录电脑后它会自己启动，也可以过几分钟再试。',
};

test('only a request that got no answer at all says the workbench may not be running', () => {
  assert.deepEqual(describeFailure(new TypeError('Failed to fetch')), DOWN);
  // (A call given up on purpose ends in an AbortError, and is no failure of the workbench: the page that gave it up keeps quiet. It is not described here.)
  assert.equal(failureNotice(new TypeError('Failed to fetch')), '没能连上工作台，请稍后再试。');
});

test('a refusal is a refusal, whatever code came with it, and not a workbench that is down', () => {
  const page = {
    kind: 'refused',
    title: '工作台拒绝了这次请求',
    detail: '刷新页面再试一次；还是这样，关掉这个标签页，重新打开工作台。',
  };
  for (const code of ['remote access disabled', 'access denied', '']) {
    assert.deepEqual(describeFailure(new ApiError(403, code)), page, code);
    // A notice stands alone, so it says what happened as well as what to do.
    assert.equal(failureNotice(new ApiError(403, code)), '工作台拒绝了这次请求，请刷新页面后再试。', code);
  }
});

test('a throttle says how long to wait: the seconds the server names, or a minute', () => {
  assert.deepEqual(describeFailure(new ApiError(429, 'rate limited', 42)), {
    kind: 'throttled',
    title: '请求太频繁',
    detail: '短时间内请求次数太多，42 秒后再试。',
  });
  assert.deepEqual(describeFailure(new ApiError(429, 'Too Many Requests')), {
    kind: 'throttled',
    title: '请求太频繁',
    detail: '短时间内请求次数太多，一分钟后再试。',
  });
  assert.equal(failureNotice(new ApiError(429, 'rate limited', 42)), '短时间内请求次数太多，42 秒后再试。');
});

test('a thing that is not there is said so, and is not laid at a workbench that is at fault', () => {
  assert.deepEqual(describeFailure(new ApiError(404, 'not found')), {
    kind: 'missing',
    title: '没有找到',
    detail: '它可能已经不在了，或者地址不对。',
  });
  assert.equal(failureNotice(new ApiError(404, 'not found')), '没有找到它，可能已经不在了。');
});

test('an answer that is an error, or one the page did not expect, is not laid at a stopped process', () => {
  for (const err of [new ApiError(500, 'internal error'), new ApiError(503, ''), new ApiError(400, 'bad request target'), new NotAuthenticatedError('unauthenticated')]) {
    const failure = describeFailure(err);
    assert.equal(failure.kind, 'broken', String(err));
    assert.notEqual(failure.title, DOWN.title, String(err));
  }
  // The heading says what happened; the paragraph only says what to do, and fits on a line.
  assert.deepEqual(describeFailure(new ApiError(500, 'internal error')), {
    kind: 'broken',
    title: '工作台出了问题',
    detail: '过一会儿再试。一直这样，看 logs\\app.log。',
  });
  assert.equal(failureNotice(new ApiError(500, 'internal error')), '工作台出了问题，请稍后再试。');
});

test('a session that ended is told apart from a fault of the workbench: a page that asked for something keeps quiet about it', () => {
  assert.equal(sessionEnded(new NotAuthenticatedError('unauthenticated')), true);
  for (const err of [new ApiError(403, 'access denied'), new ApiError(404, 'not found'), new ApiError(429, 'rate limited', 5), new ApiError(500, 'internal error'), new TypeError('Failed to fetch')]) {
    assert.equal(sessionEnded(err), false, String(err));
  }
});
