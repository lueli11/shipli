import { test } from 'node:test';
import assert from 'node:assert/strict';
import { announce, message, overdue } from './backup-check.ts';

const now = new Date('2026-12-20T14:20:00Z');
const ago = (h: number) => new Date(now.getTime() - h * 3600_000);

test('Backup-Wächter: ein ausgelassener Lauf ist noch gut, zwei sind es nicht', () => {
  const at = (last?: Date, created = ago(500)) => overdue([{ name: 'v', created, last }], now);
  assert.deepEqual(at(ago(0.3)), []);
  assert.deepEqual(at(ago(1.3)), []);
  assert.deepEqual(at(ago(2.3)), [{ name: 'v', hours: 2, never: false }]);
  // neu angelegt: erst nach 2 h ohne Backup ein Problem
  assert.deepEqual(at(undefined, ago(1)), []);
  assert.deepEqual(at(undefined, ago(5)), [{ name: 'v', hours: 5, never: true }]);
});

test('Backup-Wächter: beim ersten Mal melden, danach einmal am Tag', () => {
  const p = (hours: number) => [{ name: 'v', hours, never: false }];
  assert.equal(announce([], new Date('2026-12-20T07:20:00Z')), false);
  assert.equal(announce(p(2), now), true);
  assert.equal(announce(p(3), now), false);
  assert.equal(announce(p(17), new Date('2026-12-21T07:20:00Z')), true);
  // ein neuer Ausfall meldet sich auch, wenn ein alter schon gemeldet ist
  assert.equal(announce([...p(9), ...p(2)], now), true);
});

test('Backup-Wächter: Text nennt Name und Alter', () => {
  assert.equal(message([{ name: 'shipli-system/shipli-db-1', hours: 3, never: false }, { name: 'neu', hours: 4, never: true }]), 'shipli-system/shipli-db-1: last backup 3 h ago\nneu: no backup yet');
});
