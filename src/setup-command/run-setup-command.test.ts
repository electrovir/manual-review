import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ManualReviewError} from '../errors/manual-review.error.js';
import {runSetupCommand} from './run-setup-command.js';

describe(runSetupCommand.name, () => {
    it('finishes the command in the repo before resolving', async () => {
        const repoDir = mkdtempSync(join(tmpdir(), 'manual-review-setup-'));
        try {
            await runSetupCommand({
                command: 'sleep 0.1 && echo installed > setup.txt',
                repoDir,
            });

            assert.strictEquals(readFileSync(join(repoDir, 'setup.txt'), 'utf8'), 'installed\n');
        } finally {
            rmSync(repoDir, {
                recursive: true,
                force: true,
            });
        }
    });

    it('rejects with the output of a failing command', async () => {
        await assert.throws(
            runSetupCommand({
                command: 'echo broken >&2; exit 3',
                repoDir: tmpdir(),
            }),
            {
                matchConstructor: ManualReviewError,
                matchMessage:
                    "Setup command 'echo broken >&2; exit 3' failed:\nbroken\nExit code 3.",
            },
        );
    });

    it('rejects when the command is stopped', async () => {
        await assert.throws(
            runSetupCommand({
                command: 'kill -TERM $$',
                repoDir: tmpdir(),
            }),
            {
                matchMessage: 'Stopped by SIGTERM.',
            },
        );
    });

    it('rejects when the command fails to start', async () => {
        await assert.throws(
            runSetupCommand({
                command: 'echo never',
                repoDir: join(tmpdir(), 'manual-review-missing-setup-dir'),
            }),
            {
                matchMessage: 'ENOENT',
            },
        );
    });
});
