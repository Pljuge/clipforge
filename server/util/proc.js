import { spawn } from 'node:child_process';

/**
 * Spawn a binary and resolve when it exits cleanly.
 * Streams are surfaced through callbacks so callers can report progress live.
 */
export function run(bin, args, { cwd, onStdout, onStderr, label = 'process' } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, windowsHide: true });
    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      stdout += text;
      if (onStdout) onStdout(text);
    });

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      // keep only the tail; ffmpeg is extremely chatty
      stderr = (stderr + text).slice(-8000);
      if (onStderr) onStderr(text);
    });

    child.on('error', (err) => {
      reject(new Error(`Could not start ${label}: ${err.message}`));
    });

    child.on('close', (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        const tail = stderr.trim().split('\n').slice(-12).join('\n');
        reject(new Error(`${label} failed (exit ${code})\n${tail}`));
      }
    });
  });
}
