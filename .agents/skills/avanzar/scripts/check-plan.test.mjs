import assert from 'node:assert/strict';
import test from 'node:test';
import { checkPlan } from './check-plan.mjs';

test('delegates to Sarin without relaxing source checks or swallowing failures', () => {
  for (const status of [0, 1, null]) {
    const code = checkPlan(['--next'], (node, argv, options) => {
      assert.equal(node, process.execPath);
      assert.equal(options.cwd, 'E:/Proyectos/Sarin Bot');
      assert.deepEqual(argv, ['.agents/skills/avanzar/scripts/check-plan.mjs', '--next', '--check-both']);
      return { status };
    });
    assert.equal(code, status ?? 1);
  }
});

test('rejects unknown flags and unavailable coordinator', () => {
  assert.throws(() => checkPlan(['--other'], () => assert.fail()), /Uso/);
  assert.throws(() => checkPlan([], () => ({ error: new Error('missing') })), /missing/);
});
