import {spawn} from 'node:child_process';
import {ManualReviewError, ManualReviewErrorReason} from '../errors/manual-review.error.js';

/**
 * Runs the init config's `setupCommand` through the shell in `repoDir`.
 *
 * @category Internal
 * @throws ManualReviewError with the command's output when it fails, or fails to start.
 */
export async function runSetupCommand({
    command,
    repoDir,
}: Readonly<{command: string; repoDir: string}>) {
    await new Promise<void>((resolve, reject) => {
        const chunks: string[] = [];

        function rejectWith(lastLine: string) {
            reject(
                new ManualReviewError({
                    message: [
                        `Setup command '${command}' failed:`,
                        chunks.join('').trim(),
                        lastLine,
                    ]
                        .filter(Boolean)
                        .join('\n'),
                    reason: ManualReviewErrorReason.SetupFailed,
                }),
            );
        }

        const child = spawn(command, {
            cwd: repoDir,
            shell: true,
            stdio: [
                'ignore',
                'pipe',
                'pipe',
            ],
        });
        child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk.toString()));
        child.stderr.on('data', (chunk: Buffer) => chunks.push(chunk.toString()));
        child.on('error', (error) => {
            rejectWith(error.message);
        });
        child.on('close', (exitCode, signal) => {
            if (exitCode === 0) {
                resolve();
            } else {
                rejectWith(signal ? `Stopped by ${signal}.` : `Exit code ${exitCode}.`);
            }
        });
    });
}
