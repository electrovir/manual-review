import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {createTestRepo} from '../../git/test-repo.mock.js';
import {loadTrackedFileStates} from '../../git/tracked-file-states.js';
import {commitStagedLines, createStagedLines, getIndent} from './staged-lines.js';

describe(commitStagedLines.name, () => {
    it('commits the rebuilt files and reports the paths whose diff could not be isolated', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/clean.ts': 'const a = 1;\n',
                'src/unclean.ts': 'const b = 1;\n',
            });
            repo.commitAll('base');
            repo.write({
                'src/clean.ts': 'const a = 2;\n',
                'src/unclean.ts': 'const b = 2;\n',
            });
            const staged = createStagedLines();
            staged.keepAdded.set('src/clean.ts', new Set([0]));
            staged.dropRemoved.set('src/clean.ts', new Set([0]));
            staged.keepAdded.set(
                'src/unclean.ts',
                new Set([
                    0,
                    7,
                ]),
            );

            const leftAlone = commitStagedLines({
                git: repo.git,
                states: loadTrackedFileStates({
                    git: repo.git,
                    paths: [
                        'src/clean.ts',
                        'src/unclean.ts',
                    ],
                }),
                staged,
                message: 'stage',
            });

            assert.deepEquals(
                {
                    leftAlone,
                    log: repo.log()[0],
                },
                {
                    leftAlone: ['src/unclean.ts'],
                    log: 'stage',
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('commits nothing when no file can be isolated', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/unclean.ts': 'const b = 1;\n',
            });
            repo.commitAll('base');
            repo.write({
                'src/unclean.ts': 'const b = 2;\n',
            });
            const staged = createStagedLines();
            staged.keepAdded.set('src/unclean.ts', new Set([7]));

            const leftAlone = commitStagedLines({
                git: repo.git,
                states: loadTrackedFileStates({
                    git: repo.git,
                    paths: ['src/unclean.ts'],
                }),
                staged,
                message: 'stage',
            });

            assert.deepEquals(
                {
                    leftAlone,
                    log: repo.log(),
                },
                {
                    leftAlone: ['src/unclean.ts'],
                    log: ['base'],
                },
            );
        } finally {
            repo.cleanup();
        }
    });
});

describe(getIndent.name, () => {
    it('reads leading whitespace and treats a missing line as unindented', () => {
        assert.deepEquals(
            [
                getIndent('    code'),
                getIndent(undefined),
            ],
            [
                '    ',
                '',
            ],
        );
    });
});
