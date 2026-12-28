import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createConnection, createServer, Socket } from 'node:net';
import { join } from 'node:path';
import test from 'node:test';
import { assertSocketPeerUid, ensurePeerCredentialBinaries } from '../../src/daemon/peer-credentials.ts';
import { harness, tempRepo } from './fixtures.ts';

test('connected UNIX sockets authenticate both ends and destroy unauthenticated sockets', {skip:process.platform === 'win32'}, async t => {
  ensurePeerCredentialBinaries();
  const file = join(tempRepo(t), 'peer.sock');
  const server = createServer();
  server.listen(file);
  await once(server, 'listening');
  t.after(() => server.close());
  const accepted = once(server, 'connection');
  const client = createConnection(file);
  t.after(() => client.destroy());
  await once(client, 'connect');
  const [peer] = await accepted;
  t.after(() => peer.destroy());
  assertSocketPeerUid(peer);
  assertSocketPeerUid(client);

  const invalid = new Socket();
  assert.throws(() => assertSocketPeerUid(invalid), {code:'DAEMON_SOCKET_UNTRUSTED'});
  assert.ok(invalid.destroyed);
  const expected = process.getuid!() + 1;
  t.mock.method(process as NodeJS.Process & {getuid():number}, 'getuid', () => expected);
  assert.throws(() => assertSocketPeerUid(client), {code:'DAEMON_SOCKET_UNTRUSTED'});
  assert.ok(client.destroyed);
});

test('Node permission sandbox authenticates a real connected descriptor without loading an addon', {skip:process.platform === 'win32'}, async t => {
  ensurePeerCredentialBinaries();
  const file = join(tempRepo(t), 'peer.sock');
  const server = createServer(socket => {
    assertSocketPeerUid(socket);
    socket.end('verified');
  });
  server.listen(file);
  await once(server,'listening');
  t.after(() => server.close());
  const source = [
    "import {once} from 'node:events';",
    "import {createConnection} from 'node:net';",
    "import assert from 'node:assert/strict';",
    "import {assertSocketPeerUid} from " + JSON.stringify(join(harness,'src/daemon/peer-credentials.ts')) + ";",
    "assert.ok(process.permission && !process.permission.has('addons'));",
    "const socket = createConnection(process.argv[1]);",
    "await once(socket,'connect'); assertSocketPeerUid(socket);",
    "assert.equal(String((await once(socket,'data'))[0]), 'verified');",
  ].join('\n');
  const child = spawn(process.execPath, ['--permission','--allow-fs-read=*','--allow-child-process',
    ...(process.allowedNodeEnvironmentFlags.has('--allow-net') ? ['--allow-net'] : []),
    '--input-type=module','-e',source,file], {stdio:['ignore','ignore','pipe'],timeout:5000});
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk; });
  assert.deepEqual(await once(child, 'close'), [0,null],errors);
});
