import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addPart, startLiveLogPolling, type LiveLogState, type LogPart } from './live-log-poll.ts';
import { showLog, summarizeLog, viewOf } from './log-view.ts';

const building = { status: 'building', log: 'still building', url: null };
const ready = { ...building, status: 'ready' };

test('backs off after rejected or failed log requests and resets after success', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let count = 0;
  const lost: boolean[] = [];
  const updates: LogPart[] = [];
  const stop = startLiveLogPolling(async () => {
    count++;
    if (count === 1) throw new TypeError('offline');
    if (count <= 5) return new Response(null, { status: 503 });
    return new Response(JSON.stringify(count === 6 ? building : ready));
  }, (value) => updates.push(value), (value) => lost.push(value));
  t.after(stop);

  const advance = async (ms: number) => {
    t.mock.timers.tick(ms);
    // Let fetch, response parsing, and the poll continuation settle.
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  for (const [index, delay] of [1500, 3000, 6000, 12000, 15000, 15000, 1500].entries()) {
    await advance(delay - 1);
    assert.equal(count, index);
    await advance(1);
    assert.equal(count, index + 1);
  }
  await advance(60_000);
  assert.equal(count, 7);
  assert.deepEqual(lost, [true, true, true, true, true, false, false]);
  assert.deepEqual(updates, [building, ready]);
});

for (const status of [401, 404]) {
  test(`stops after HTTP ${status}`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let count = 0;
    const stop = startLiveLogPolling(async () => {
      count++;
      return new Response(null, { status });
    }, () => assert.fail('unexpected update'), () => {});
    t.after(stop);
    t.mock.timers.tick(1500);
    await new Promise<void>((resolve) => setImmediate(resolve));
    t.mock.timers.tick(60_000);
    assert.equal(count, 1);
  });
}

test('cleanup cancels the next timer and aborts an in-flight request', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stopBeforeStart = startLiveLogPolling(
    async () => assert.fail('request after cleanup'),
    () => assert.fail('update after cleanup'), () => assert.fail('status after cleanup'),
  );
  stopBeforeStart();
  t.mock.timers.tick(1500);
  let finish: (res: Response) => void = () => assert.fail('request did not start');
  let signal: AbortSignal | undefined;
  const stop = startLiveLogPolling(
    (requestSignal) => {
      signal = requestSignal;
      return new Promise<Response>((resolve) => { finish = resolve; });
    },
    () => assert.fail('update after cleanup'), () => assert.fail('status after cleanup'),
  );
  t.mock.timers.tick(1500);
  stop();
  assert.equal(signal?.aborted, true);
  finish(new Response(JSON.stringify(building)));
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(60_000);
});

test('the first request can go out at once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let count = 0;
  const stop = startLiveLogPolling(async () => { count++; return new Response(JSON.stringify(ready)); }, () => {}, () => {}, 0);
  t.after(stop);
  t.mock.timers.tick(0);
  assert.equal(count, 1);
});

test('parts add up to the same log, also when an old replica answers in between', () => {
  const log = '▸ Zürich\nnoise ✖\n✖ kaputt\nend';
  const all = Buffer.from(log);
  const [a, b] = [Buffer.byteLength('▸ Zür'), Buffer.byteLength('▸ Zürich\nnoise ✖\n✖ ka')];
  const part = (from: number, to: number): LogPart => ({ status: 'building', url: null, from, bytes: to, mark: 'm', log: all.subarray(from, to).toString() });
  const start: LiveLogState = { status: 'building', url: null, view: viewOf('▸ Zür'), bytes: a, mark: 'm' };

  const next = addPart(start, part(a, b));
  assert.equal(next.raw, undefined, 'the page has not loaded the start of the log, so it cannot show all of it');
  const done = addPart(next, part(b, all.length));
  assert.deepEqual(showLog(done.view), summarizeLog(log));

  // knows neither after nor from: sends everything, and the next request has to start over
  const old = addPart(next, { status: 'building', url: null, log: all.subarray(0, b).toString() });
  assert.deepEqual([old.bytes, old.mark], [0, '']);
  const again = addPart(addPart(old, part(0, b)), part(b, all.length));
  assert.equal(again.raw, log);
  assert.deepEqual(showLog(again.view), summarizeLog(log));

  assert.equal(addPart(again, part(0, 0)).raw, '', 'emptied');
});
