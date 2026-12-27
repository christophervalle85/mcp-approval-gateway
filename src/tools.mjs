import { openSync, writeFileSync, closeSync, constants } from 'node:fs';
import { basename } from 'node:path';
import { PublicError } from './monitor.mjs';
import { readWorkspaceFile, resolveWorkspaceFile } from './policy.mjs';

export function createDemoAdapters(workspaceRoot) {
  return {
    'file.read': async args => {
      const { canonical, text } = readWorkspaceFile(args.path, workspaceRoot);
      return { value: text, summary: `Read ${Buffer.byteLength(text)} bytes from ${basename(canonical)}`, simulated: false };
    },
    'file.write': async args => {
      // Re-evaluate at execution time and never overwrite an existing note.
      const check = resolveWorkspaceFile(args.path, workspaceRoot);
      if (!check.ok || !/^[a-z0-9][a-z0-9_-]{0,39}\.txt$/i.test(args.path)) {
        throw new Error('Note path no longer satisfies the security policy.');
      }
      const fd = openSync(check.candidate, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      // The file exists from here on, so a failure is not the same as nothing having happened.
      try {
        try { writeFileSync(fd, args.content, 'utf8'); }
        finally { closeSync(fd); }
      } catch (cause) {
        throw Object.assign(new PublicError('The note file was created, but writing it failed. It may be empty or incomplete; check it before trying again.', { cause }),
          { outcomeUnknown: true });
      }
      return { value: { filename: args.path, bytes: Buffer.byteLength(args.content, 'utf8') },
        summary: `Created a new note: ${basename(check.candidate)}`, simulated: false };
    },
    'network.fetch': async () => ({
      value: { status: 200, body: 'Simulated documentation response; no network connection was made.' },
      summary: 'Simulated GET / → 200; zero network traffic',
      simulated: true
    })
  };
}
