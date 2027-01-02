import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isNewer, update } from './version.ts';

const env = { ...process.env };
after(() => { process.env = env; });

test('neuer ist, was eine höhere Nummer hat; eine Testversion kommt vor ihrem Release', () => {
  for (const [release, running] of [['v0.4.1', 'v0.4.0'], ['v0.10.0', 'v0.9.9'], ['v1.0.0', 'v0.99.0'], ['v0.4.1', 'v0.4.1-rc.1']]) {
    assert.ok(isNewer(release, running), `${release} > ${running}`);
    assert.ok(!isNewer(running, release), `${running} < ${release}`);
  }
  for (const [release, running] of [['v0.4.1', 'v0.4.1'], ['v0.4.1', 'main'], ['v0.4.0', 'v0.4.1-rc.1'], ['quatsch', 'v0.4.0']]) assert.ok(!isNewer(release, running));
});

test('Hinweis auf eine neue Version: nur bei einem Release, main fragt gar nicht', async () => {
  Object.assign(process.env, { SHIPLI_BUILD: 'v0.4.0', SHIPLI_BUILD_REPO: 'wer/shipli' });
  assert.deepEqual(await update(async () => 'v0.4.1'), { tag: 'v0.4.1', url: 'https://github.com/wer/shipli/releases/tag/v0.4.1', small: true });
  for (const big of ['v0.5.0', 'v1.4.0']) assert.equal((await update(async () => big))?.small, false, big);
  assert.equal(await update(async () => 'v0.4.0'), undefined);
  assert.equal(await update(async () => undefined), undefined, 'GitHub antwortet nicht');
  for (const own of ['main', '']) {
    process.env.SHIPLI_BUILD = own;
    assert.equal(await update(async () => assert.fail('nicht fragen')), undefined);
  }
});

// die Action vergibt latest sonst für jeden Tag, auch für v1.2.3-rc.1
test('image.yml: eine Testversion wird nicht latest', () => {
  const yml = readFileSync('.github/workflows/image.yml', 'utf8');
  assert.match(yml, /flavor: latest=false/);
  assert.match(yml, /value=latest,enable=\$\{\{ startsWith\(github\.ref, 'refs\/tags\/v'\) && !contains\(github\.ref, '-'\) \}\}/);
});
