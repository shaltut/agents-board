import { execFile } from 'node:child_process';

// The loaded Windows CIM provider took 13-29 s for one query (#5230). Allow a minute, while yielding so callers'
// beats and cancellation checks keep running. The output contains command lines: callers must never log it.
export const PROCESS_INSPECT_MS = 60_000;

export const processOutput = (file: string, args: string[], timeout: number): Promise<string> => new Promise((ok, no) => {
  execFile(file, args, { windowsHide: true, encoding: 'utf8', timeout }, (error, stdout) => error ? no(error) : ok(stdout));
});
