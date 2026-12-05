// Register only the pilot's generated hook in a disposable, credential-free Codex profile.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { verifyHookRegistration } from '../../src/hostgen/sync.ts';

export async function registerPilotHook(root: string, profile: string, env: NodeJS.ProcessEnv) {
  verifyHookRegistration(root, 'codex');
  const file = join(root, '.codex', 'hooks.json');
  const [group] = JSON.parse(readFileSync(file, 'utf8')).hooks.PreToolUse;
  const command = process.platform === 'win32' ? group.hooks[0].commandWindows : group.hooks[0].command;
  const config = join(profile, 'config.toml');
  writeFileSync(config, `[features]\nhooks = true\n[projects.${JSON.stringify(root)}]\ntrust_level = "trusted"\n`, { flag: 'wx', mode: 0o600 });
  const child = spawn('codex', ['app-server', '--stdio'], { cwd: root, env, stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = createInterface({ input: child.stdout });
  const expire = setTimeout(() => child.kill('SIGKILL'), 10000);
  const send = (message: unknown) => child.stdin.write(JSON.stringify(message) + '\n');
  let launchError: Error | undefined;
  child.on('error', error => { launchError = error; lines.close(); });
  child.stdin.on('error', error => { launchError = error; lines.close(); });
  try {
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'forge-pilot', version: '1' }, capabilities: { experimentalApi: true } } });
    for await (const line of lines) {
      const reply = JSON.parse(line);
      if (reply.error) throw new Error(reply.error.message);
      if (reply.id === 1) {
        send({ method: 'initialized' });
        send({ method: 'hooks/list', id: 2, params: { cwds: [root] } });
      } else if (reply.id === 2) {
        const project = reply.result.data.find((entry: { cwd: string }) => entry.cwd === root);
        assert.deepEqual(project?.errors, []);
        const hook = project.hooks.find((entry: { key: string }) => entry.key === file + ':pre_tool_use:0:0');
        assert.ok(hook, 'Codex did not discover the generated project hook');
        assert.equal(hook.sourcePath, file);
        assert.equal(hook.command, command);
        assert.equal(hook.matcher, group.matcher);
        assert.equal(hook.async, false);
        assert.match(hook.currentHash, /^sha256:[a-f0-9]{64}$/);
        appendFileSync(config, `\n[hooks.state.${JSON.stringify(hook.key)}]\ntrusted_hash = ${JSON.stringify(hook.currentHash)}\n`);
        return hook.currentHash as string;
      }
    }
    throw launchError ?? new Error('Codex closed before reporting the registration');
  } finally {
    clearTimeout(expire);
    lines.close();
    child.kill();
  }
}
