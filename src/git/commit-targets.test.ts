import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {commitTargets} from './commit-targets.js';
import {loadFileState} from './file-state.js';
import {createTestRepo} from './test-repo.mock.js';

describe(commitTargets.name, () => {
    it('commits an untracked file and leaves the working tree as it was', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'base.txt': 'base\n',
            });
            repo.commitAll('base');
            repo.write({
                'new.txt': 'new\n',
            });
            const state = loadFileState(repo.git, 'new.txt');
            assert.isDefined(state);

            const result = commitTargets({
                git: repo.git,
                targets: [
                    {
                        state,
                        target: [
                            'new\n',
                        ],
                    },
                ],
                message: 'add new',
            });

            assert.deepEquals(
                {
                    isCommitted: result.commitSha === repo.git.headSha(),
                    unparseablePaths: result.unparseablePaths,
                    log: repo.log(),
                    files: repo.snapshotWorkingTree(),
                    stashCount: repo.stashCount(),
                },
                {
                    isCommitted: true,
                    unparseablePaths: [],
                    log: [
                        'add new',
                        'base',
                    ],
                    files: {
                        'base.txt': 'base\n',
                        'new.txt': 'new\n',
                    },
                    stashCount: 0,
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('skips a TypeScript target that no longer parses and commits nothing', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'a.ts': 'export const a = 1;\n',
            });
            repo.commitAll('base');
            repo.write({
                'a.ts': 'export const a = 2;\n',
            });
            const state = loadFileState(repo.git, 'a.ts');
            assert.isDefined(state);

            assert.deepEquals(
                commitTargets({
                    git: repo.git,
                    targets: [
                        {
                            state,
                            target: [
                                'export const a = (;\n',
                            ],
                        },
                    ],
                    message: 'broken',
                }),
                {
                    commitSha: undefined,
                    unparseablePaths: [
                        'a.ts',
                    ],
                },
            );
            assert.deepEquals(repo.log(), [
                'base',
            ]);
        } finally {
            repo.cleanup();
        }
    });
});
