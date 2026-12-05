import { parseArgs } from 'node:util';
import { ForgeError, HOST_IDS, type HostId } from '../contracts.ts';
import { evaluatePreToolHook } from '../security/hook-guard.ts';

export async function runHookCommand(root: string, argv: string[]) {
  const [event, ...args] = argv;
  if (!['pre-tool','post-tool'].includes(event)) throw new ForgeError('INVALID_ARGUMENT',2,'Use hook pre-tool or post-tool');
  const {values} = parseArgs({args, options:{host:{type:'string'}}, strict:true, allowPositionals:false});
  const host = values.host === 'claude' ? 'claude-code' : values.host;
  if (!HOST_IDS.includes(host as HostId)) throw new ForgeError('INVALID_ARGUMENT',2,'Supply a supported --host');
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > 1 << 20) return evaluatePreToolHook('', {cwd:root,forceHost:host as HostId});
    chunks.push(buffer);
  }
  return evaluatePreToolHook(Buffer.concat(chunks).toString('utf8'), {cwd:root,forceHost:host as HostId});
}
