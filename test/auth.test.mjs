/**
 * hook 写入入口 token 鉴权测试
 *
 * 覆盖：未配置 token 放行、Bearer / X-AW-Token / ?token= 三种方式、
 * 错误 token 拒绝、配置 token 时空值（?token= / 空 header）不得绕过。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isAuthorized, appendToken, createRequireHookToken } from '../src/auth.js';

const TOKEN = 's3cret-token';

test('未配置 token 时一律放行（向后兼容）', () => {
  assert.equal(isAuthorized({}, '/api/hooks/claude-code', ''), true);
  assert.equal(isAuthorized({ authorization: 'Bearer wrong' }, '/api/hooks/x?token=bad', ''), true);
  assert.equal(isAuthorized({}, '', undefined), true);
  assert.equal(isAuthorized(null, null, '   '), true); // trim 后为空
});

test('Authorization: Bearer <token>（scheme/header 大小写不敏感）', () => {
  assert.equal(isAuthorized({ Authorization: `Bearer ${TOKEN}` }, '/api/hooks/codex', TOKEN), true);
  assert.equal(isAuthorized({ authorization: `bearer ${TOKEN}` }, '/api/hooks/codex', TOKEN), true);
  assert.equal(isAuthorized({ authorization: `Bearer   ${TOKEN}  ` }, '/api/hooks/codex', TOKEN), true);
});

test('X-AW-Token: <token>', () => {
  assert.equal(isAuthorized({ 'x-aw-token': TOKEN }, '/api/hooks/zcode', TOKEN), true);
  assert.equal(isAuthorized({ 'X-AW-Token': TOKEN }, '/api/hooks/zcode', TOKEN), true);
});

test('查询参数 ?token= 支持 URL 编码与其它参数', () => {
  assert.equal(isAuthorized({}, `/api/hooks/codex?token=${TOKEN}`, TOKEN), true);
  assert.equal(isAuthorized({}, `/api/hooks/codex?foo=1&token=${TOKEN}&bar=2`, TOKEN), true);
  const weird = 'a b/c+d=';
  assert.equal(
    isAuthorized({}, `/api/hooks/codex?token=${encodeURIComponent(weird)}`, weird),
    true,
  );
});

test('错误 token 全部拒绝', () => {
  assert.equal(isAuthorized({ authorization: 'Bearer nope' }, '/api/hooks/codex', TOKEN), false);
  assert.equal(isAuthorized({ 'x-aw-token': 'nope' }, '/api/hooks/codex', TOKEN), false);
  assert.equal(isAuthorized({}, `/api/hooks/codex?token=nope`, TOKEN), false);
  assert.equal(isAuthorized({ authorization: `Basic ${TOKEN}` }, '/api/hooks/codex', TOKEN), false);
});

test('配置 token 时空值攻击不得通过', () => {
  assert.equal(isAuthorized({}, '/api/hooks/codex', TOKEN), false);
  assert.equal(isAuthorized({ authorization: 'Bearer ' }, '/api/hooks/codex', TOKEN), false);
  assert.equal(isAuthorized({ authorization: 'Bearer' }, '/api/hooks/codex', TOKEN), false);
  assert.equal(isAuthorized({ 'x-aw-token': '' }, '/api/hooks/codex', TOKEN), false);
  assert.equal(isAuthorized({}, '/api/hooks/codex?token=', TOKEN), false);
  assert.equal(isAuthorized({}, '/api/hooks/codex?token', TOKEN), false);
});

test('appendToken：空 token 原样返回，非空追加并编码', () => {
  assert.equal(appendToken('http://127.0.0.1:8799/api/hooks/codex', ''), 'http://127.0.0.1:8799/api/hooks/codex');
  assert.equal(
    appendToken('http://127.0.0.1:8799/api/hooks/codex', 'a b/c+d='),
    'http://127.0.0.1:8799/api/hooks/codex?token=a%20b%2Fc%2Bd%3D',
  );
  assert.equal(appendToken('http://x/h?foo=1', 't'), 'http://x/h?foo=1&token=t');
});

function invoke(middleware, req) {
  const res = {
    statusCode: 200,
    body: null,
    headers: {},
    set(name, value) {
      this.headers[name] = value;
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
  let nextCalled = false;
  middleware(req, res, () => {
    nextCalled = true;
  });
  return { res, nextCalled };
}

test('中间件：未配置 token 直接 next，不改变旧行为', () => {
  const mw = createRequireHookToken('');
  const { res, nextCalled } = invoke(mw, { headers: {}, originalUrl: '/api/hooks/codex', url: '/hooks/codex' });
  assert.equal(nextCalled, true);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body, null);
});

test('中间件：query / Bearer 通过；错误或缺失 401', () => {
  const mw = createRequireHookToken(TOKEN);

  const q = invoke(mw, { headers: {}, originalUrl: `/api/hooks/codex?token=${TOKEN}`, url: `/hooks/codex?token=${TOKEN}` });
  assert.equal(q.nextCalled, true);

  const b = invoke(mw, { headers: { authorization: `Bearer ${TOKEN}` }, originalUrl: '/api/hooks/codex' });
  assert.equal(b.nextCalled, true);

  const bad = invoke(mw, { headers: {}, originalUrl: '/api/hooks/codex?token=nope' });
  assert.equal(bad.nextCalled, false);
  assert.equal(bad.res.statusCode, 401);
  assert.deepEqual(bad.res.body, { ok: false, error: 'unauthorized' });
  assert.ok(bad.res.headers['WWW-Authenticate']);
});
