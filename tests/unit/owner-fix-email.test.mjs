import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { readerFromDiagnosis } = require('../../scripts/lib/owner-fix-email.js');

test('readerFromDiagnosis maps DIAGNOSIS_JSON fields and blanks', () => {
  assert.deepEqual(
    readerFromDiagnosis({ submitterName: ' Jo ', submitterEmail: 'jo@x.com', submitterShow: 'Wicked', originalMessage: 'Wrong date' }),
    { name: 'Jo', email: 'jo@x.com', show: 'Wicked', message: 'Wrong date' },
  );
  assert.deepEqual(
    readerFromDiagnosis({ submitterName: 'Anonymous', submitterEmail: '', submitterShow: null }),
    { name: null, email: null, show: null, message: null },
  );
  assert.deepEqual(readerFromDiagnosis(null), { name: null, email: null, show: null, message: null });
});
