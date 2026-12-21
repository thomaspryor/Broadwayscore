import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { findMatrixPushes } = require('./matrix-push-audit.js');

test('reports direct push helper calls inside matrix jobs only', () => {
  const input = `jobs:
  parallel:
    strategy:
      matrix:
        shard: [a, b]
    steps:
      - name: Save
        run: |
          git commit -m save
          bash scripts/lib/push-with-retry.sh 5 main
  serial:
    steps:
      - run: bash scripts/lib/push-with-retry.sh
  unrelated:
    strategy:
      matrix:
        shard: [a, b]
    steps:
      - run: echo scripts/lib/push-with-retry.sh
`;
  assert.deepEqual(findMatrixPushes(input), [{ job: 'parallel', steps: ['Save'] }]);
});
