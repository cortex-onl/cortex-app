import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { stopChild } from '../src/agents/proc.js';

function processGroup(t, platform, fault, { leaderExited = false, groupExited = false } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  // This number is outside the native PID range, including when run against the old helper.
  const child = Object.assign(new EventEmitter(), { pid: 0x7fffffff, cortexProcessGroup: true,
    exitCode: leaderExited ? 0 : null, signalCode: null });
  const denied = Object.assign(new Error('group permission denied'), { code: 'EPERM' });
  const calls = [];
  const inspections = [];
  let deniedOnce = false;
  let settled = false;
  const stop = Promise.resolve().then(() => stopChild(child, {
    platform,
    groupKill(pid, signal) {
      assert.equal(pid, -child.pid);
      calls.push(signal);
      if (signal === fault) deniedOnce = true;
      if (signal === fault || (signal === 0 && deniedOnce)) throw denied;
    },
    async groupExited(pid) {
      inspections.push(pid);
      return groupExited;
    },
  }));
  stop.then(() => { settled = true; }, () => { settled = true; });
  return {
    child, stop, denied, calls, inspections,
    get settled() { return settled; },
    deliverExit() { child.signalCode = 'SIGTERM'; child.emit('exit', null, 'SIGTERM'); },
  };
}

for (const fault of [0, 'SIGTERM', 'SIGKILL']) {
  const label = fault || 'probe';
  test(`stopChild refuses Linux ${label} EPERM even after the leader exits`, async (t) => {
    const group = processGroup(t, 'linux', fault, { leaderExited: true });
    await Promise.resolve();
    t.mock.timers.tick(5000);
    await assert.rejects(group.stop, (error) => error === group.denied);
    assert.ok(group.calls.includes(fault));
    assert.deepEqual(group.inspections, []);
    assert.equal(group.child.listenerCount('exit'), 0);
  });

  test(`stopChild rechecks Darwin ${label} EPERM after the pending exit is delivered`, async (t) => {
    const group = processGroup(t, 'darwin', fault, { groupExited: true });
    await Promise.resolve();
    t.mock.timers.tick(1500);
    await Promise.resolve();
    assert.ok(group.calls.includes(fault));
    assert.equal(group.settled, false, 'EPERM must wait for the leader exit notification');
    assert.deepEqual(group.inspections, []);
    const probes = group.calls.filter((signal) => signal === 0).length;
    group.deliverExit();
    await group.stop;
    assert.ok(group.calls.filter((signal) => signal === 0).length > probes);
    assert.deepEqual(group.inspections, [group.child.pid]);
    assert.equal(group.child.listenerCount('exit'), 0);
  });

  test(`stopChild refuses Darwin ${label} EPERM while the group cannot be confirmed stopped`, async (t) => {
    const group = processGroup(t, 'darwin', fault);
    await Promise.resolve();
    t.mock.timers.tick(1500);
    await Promise.resolve();
    assert.ok(group.calls.includes(fault));
    assert.equal(group.settled, false);
    assert.deepEqual(group.inspections, []);
    group.deliverExit();
    await Promise.resolve();
    assert.deepEqual(group.inspections, [group.child.pid]);
    assert.equal(group.settled, false);
    t.mock.timers.tick(3500);
    await assert.rejects(group.stop, (error) => error === group.denied);
    assert.equal(group.child.listenerCount('exit'), 0);
  });

  test(`stopChild refuses Darwin ${label} EPERM if the live leader never exits`, async (t) => {
    const group = processGroup(t, 'darwin', fault);
    await Promise.resolve();
    t.mock.timers.tick(5000);
    await assert.rejects(group.stop, (error) => error === group.denied);
    assert.ok(group.calls.includes(fault));
    assert.deepEqual(group.inspections, []);
    assert.equal(group.child.listenerCount('exit'), 0);
  });
}

test('stopChild does not signal the group number of an exited leader whose pid names another process', async () => {
  const child = Object.assign(new EventEmitter(), { pid: 4242, cortexProcessGroup: true, exitCode: 0, signalCode: null });
  const signals = [];
  for (const live of [() => {}, () => { throw Object.assign(new Error('not permitted'), { code: 'EPERM' }); }]) {
    await stopChild(child, {
      platform: 'linux',
      pidKill(pid, signal) { assert.deepEqual([pid, signal], [4242, 0]); live(); },
      groupKill(pid, signal) { signals.push([pid, signal]); },
    });
  }
  assert.deepEqual(signals, []);
});

test('an agent group that outlives the deadline fails with a stop code and fix', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const child = Object.assign(new EventEmitter(), { pid: 0x7fffffff, cortexProcessGroup: true, exitCode: 0, signalCode: null });
  const stop = stopChild(child, {
    platform: 'linux',
    pidKill() { throw Object.assign(new Error('no such process'), { code: 'ESRCH' }); },
    groupKill() {},
  });
  const failed = assert.rejects(stop, (error) => error.code === 'agent_stop_failed' && /still running/.test(error.fix));
  t.mock.timers.tick(5000);
  await failed;
});
