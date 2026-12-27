import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export function barrier() {
  let resume!: () => void;
  const held = new Promise<void>(resolve => { resume = resolve; });
  let reached!: (event: string) => void;
  const started = new Promise<string>(resolve => { reached = resolve; });
  return { started, resume, hold(event: string) { reached(event); return held; } };
}

// Only delay delivery of the first real read of this fixture to its caller.
// The bytes and all other file operations are left untouched.
export function pauseFileReceipt(file: string, port: number) {
  const receipt = file + '.' + randomUUID() + '.released';
  const observer = `
    import { writeFileSync } from 'node:fs';
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const read = fs.readFile;
    fs.readFile = async function (...args) {
      if (args[0] !== ${JSON.stringify(file)}) return read.apply(this, args);
      fs.readFile = read;
      syncBuiltinESMExports();
      const content = await read.apply(this, args);
      const response = await fetch('http://127.0.0.1:${port}/fixture/read-complete', {
        redirect: 'error', signal: AbortSignal.timeout(20000),
      });
      if (response.status !== 204) throw new Error('File read barrier refused release');
      writeFileSync(${JSON.stringify(receipt)}, 'released', { flag: 'wx' });
      return content;
    };
    syncBuiltinESMExports();
  `;
  return {
    preload: ['--import', 'data:text/javascript;base64,' + Buffer.from(observer).toString('base64')],
    // A failed fetch can also produce an MCP error. Require independent evidence
    // from this child that the original bytes were actually released to the caller.
    async verifyRelease() {
      if (await readFile(receipt, 'utf8') !== 'released') throw new Error('Missing file read release receipt');
    },
  };
}
