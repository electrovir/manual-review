import {spawn} from 'node:child_process';

/**
 * What the repo's `setupCommand` did.
 *
 * @category Internal
 */
export type SetupCommandResult = {
    command: string;
    isSuccess: boolean;
    /** Its stdout and stderr, interleaved as written. */
    output: string;
};

/**
 * Runs the repo config's `setupCommand` through the shell in `repoDir`. Never rejects: a failure,
 * including one to start the shell, is in the result, since a failed setup doesn't undo a review.
 *
 * @category Internal
 */
export async function runSetupCommand({
    command,
    repoDir,
}: Readonly<{command: string; repoDir: string}>): Promise<SetupCommandResult> {
    return await new Promise((resolve) => {
        const chunks: string[] = [];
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
            resolve({
                command,
                isSuccess: false,
                output: [
                    ...chunks,
                    error.message,
                ].join(''),
            });
        });
        child.on('close', (exitCode) => {
            resolve({
                command,
                isSuccess: exitCode === 0,
                output: chunks.join(''),
            });
        });
    });
}
