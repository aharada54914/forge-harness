import { parseArgs } from 'node:util';
import { ForgeError, HOST_IDS, type HostId } from '../contracts.ts';
import { evaluatePostToolHook, evaluateStopHook } from '../security/plankton-hook.ts';
import { evaluatePreToolHook } from '../security/hook-guard.ts';

export async function runHookCommand(root: string, argv: string[], harnessRoot: string) {
  const [event, ...args] = argv;
  const evaluate = event === 'stop' ? evaluateStopHook : ['post','post-tool'].includes(event) ? evaluatePostToolHook :
    ['pre','pre-tool'].includes(event) ? evaluatePreToolHook : undefined;
  if (!evaluate) throw new ForgeError('INVALID_ARGUMENT',2,'Use hook pre, post or stop');
  const {values} = parseArgs({args, options:{host:{type:'string'}}, strict:true, allowPositionals:false});
  const host = values.host === 'claude' ? 'claude-code' : values.host;
  if (host !== undefined && !HOST_IDS.includes(host as HostId)) throw new ForgeError('INVALID_ARGUMENT',2,'Supply a supported --host');
  const opts = {record:true, cwd: root, harnessRoot, forceHost: host as HostId | undefined};
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > 1 << 20) return evaluate('', opts);
    chunks.push(buffer);
  }
  return evaluate(Buffer.concat(chunks).toString('utf8'), opts);
}
