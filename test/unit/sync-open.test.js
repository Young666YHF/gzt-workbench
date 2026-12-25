import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { ArchiveSchemaError, checkArchiveSchema, openArchive } from '../../src/sync/open.js';
import { makeQmxArchive } from '../helpers/qmx-archive.js';
import { fixture } from '../helpers.js';

test('an archive is opened in the name of its channel, and that name is what its errors say', (t) => {
  const made = makeQmxArchive('named');
  t.after(() => made.db.close());
  assert.throws(() => openArchive(made.file), /in the name of its channel/);
  assert.throws(() => openArchive(made.file, { name: '' }), /in the name of its channel/);
  const nowhere = path.join(fixture('qmx-archive-named'), 'nowhere.db');
  assert.throws(() => openArchive(nowhere, { name: 'Mail' }), (err) => err.message === `the Mail archive is not at ${nowhere}`);
  const archive = openArchive(made.file, { name: 'Mail' });
  t.after(() => archive.close());
  assert.throws(
    () => checkArchiveSchema(archive, { name: 'Mail', tables: ['nope'], columns: [] }),
    (err) => err instanceof ArchiveSchemaError && err.message === 'the Mail archive has lost its nope table; this channel is off until the import is taught the new archive',
  );
  assert.throws(
    () => checkArchiveSchema(archive, { name: 'Mail', tables: ['people'], columns: [['people', ['user_id', 'phone']]] }),
    (err) => err.message === 'the Mail archive has lost the column phone of people; this channel is off until the import is taught the new archive',
  );
  // A busy wait that is not a number falls back to the fifteen seconds of the spec.
  const fallback = openArchive(made.file, { name: 'Mail', busyTimeoutMs: 'soon' });
  assert.equal(fallback.prepare('PRAGMA busy_timeout').get().timeout, 15000);
  fallback.close();
});

test('an archive is opened to read only, with the settings of a connection that writes nothing', (t) => {
  const made = makeQmxArchive('readonly');
  t.after(() => made.db.close());
  const archive = openArchive(made.file, { name: 'QMX', busyTimeoutMs: 250 });
  t.after(() => archive.close());
  assert.throws(() => archive.prepare("INSERT INTO people (user_id, name, updated_at) VALUES ('u-1', 'x', 'now')").run(), /readonly/i);
  assert.equal(archive.prepare('PRAGMA query_only').get().query_only, 1);
  assert.equal(archive.prepare('PRAGMA temp_store').get().temp_store, 2);
  assert.equal(archive.prepare('PRAGMA busy_timeout').get().timeout, 250);
});
