import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runSetupCommand} from './run-setup-command.js';

describe(runSetupCommand.name, () => {
    it('reports success with output', async () => {
        assert.deepEquals(
            await runSetupCommand({
                command: 'echo installed',
                repoDir: tmpdir(),
            }),
            {
                command: 'echo installed',
                isSuccess: true,
                output: 'installed\n',
            },
        );
    });

    it('reports a failing command without rejecting', async () => {
        assert.deepEquals(
            await runSetupCommand({
                command: 'echo broken >&2; exit 3',
                repoDir: tmpdir(),
            }),
            {
                command: 'echo broken >&2; exit 3',
                isSuccess: false,
                output: 'broken\n',
            },
        );
    });

    it('reports a failure to start without rejecting', async () => {
        const repoDir = join(tmpdir(), 'manual-review-missing-setup-dir');
        const result = await runSetupCommand({
            command: 'echo never',
            repoDir,
        });

        assert.deepEquals(
            {
                isSuccess: result.isSuccess,
                hasMessage: result.output.includes('ENOENT'),
            },
            {
                isSuccess: false,
                hasMessage: true,
            },
        );
    });
});
