import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

globalThis.window = globalThis;
const { encryptLedgerJson, decryptLedgerJson, pushLedgerToGist, pullLedgerFromGist } = await import('../../cloud-sync.js');

const passphrase = 'example-passphrase';
const gistId = 'a'.repeat(32);
const FILE = 'longview-ledger.enc.json';
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

// 假的 GitHub：记下请求，返回指定的备份。
function github(gist) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', body: init.body });
    return new Response(JSON.stringify(init.method ? { id: gistId, updated_at: 'T2' } : gist));
  };
  return calls;
}

test('加密后看不到原文，口令正确才能还原', async () => {
  const plain = JSON.stringify({ note: '虚构账本', symbol: 'DEMO' });
  const box = await encryptLedgerJson(plain, passphrase);
  assert.doesNotMatch(box, /DEMO|虚构/);
  assert.equal(await decryptLedgerJson(box, passphrase), plain);
  await assert.rejects(decryptLedgerJson(box, 'wrong-passphrase'), /解密失败/);
});

test('拒绝过短的口令和无法识别的文件', async () => {
  await assert.rejects(encryptLedgerJson('{}', 'short'), /12 个字符/);
  await assert.rejects(decryptLedgerJson('不是 JSON', passphrase), /JSON/);
  await assert.rejects(decryptLedgerJson('{}', passphrase), /格式不匹配/);
});

test('首次上传创建非公开备份，请求里没有明文和口令', async () => {
  const calls = github();
  await pushLedgerToGist({ symbol: 'DEMO' }, { token: 'fake', gistId: '', passphrase });
  assert.equal(calls.length, 1);
  assert.equal(JSON.parse(calls[0].body).public, false);
  assert.doesNotMatch(calls[0].body, /DEMO|example-passphrase/);
});

test('云端已有别的版本或备份是公开的，都不会覆盖', async () => {
  const push = () => pushLedgerToGist({}, { token: 'fake', gistId, passphrase, lastSyncedAt: 'T1' });
  let calls = github({ public: false, updated_at: 'T9', files: { [FILE]: {} } });
  await assert.rejects(push(), /其他版本/);
  assert.deepEqual(calls.map(c => c.method), ['GET']);
  calls = github({ public: true, updated_at: 'T1', files: { [FILE]: {} } });
  await assert.rejects(push(), /公开/);
  assert.deepEqual(calls.map(c => c.method), ['GET']);
});

test('下载后还原出同一份账本', async () => {
  const content = await encryptLedgerJson('{"symbol":"DEMO"}', passphrase);
  github({ public: false, updated_at: 'T1', files: { [FILE]: { content } } });
  const res = await pullLedgerFromGist({ token: 'fake', gistId, passphrase });
  assert.equal(res.plainJson, '{"symbol":"DEMO"}');
});
