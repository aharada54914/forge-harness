import assert from 'node:assert/strict';
import test from 'node:test';
import { tokenize } from '../../src/packs/support.ts';

test.skip('Windows checks preserve drive paths, UNC paths, empty arguments and embedded quotes', () => {
  const command = String.raw`"C:\Program Files\nodejs\node.exe" C:\src\a.js "\\server\share\a b" "" "say \"hi\"" "C:\dir\\"`;
  assert.deepEqual(tokenize(command, 'win32'), [
    String.raw`C:\Program Files\nodejs\node.exe`, String.raw`C:\src\a.js`, String.raw`\\server\share\a b`,
    '', 'say "hi"', 'C:\\dir\\',
  ]);
  assert.throws(() => tokenize('node app.js && next', 'win32'), /shell operator/);
  assert.deepEqual(tokenize('node dir\\ with\\ spaces/a.js', 'linux'), ['node', 'dir with spaces/a.js']);
});
