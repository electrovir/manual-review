import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {loadFileState} from './file-state.js';
import {stageRebuiltFile} from './stage-rebuilt-file.js';
import {createTestRepo} from './test-repo.mock.js';

describe(stageRebuiltFile.name, () => {
    it('stages the rebuilt version', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'a.txt': 'a\n',
            });
            repo.commitAll('base');
            repo.write({
                'a.txt': 'changed\n',
            });
            const state = loadFileState(repo.git, 'a.txt');
            assert.isDefined(state);

            assert.isTrue(
                stageRebuiltFile({
                    git: repo.git,
                    state,
                    target: [
                        'rebuilt\n',
                    ],
                }),
            );
            assert.deepEquals(repo.stagedFiles(), [
                'a.txt',
            ]);
        } finally {
            repo.cleanup();
        }
    });

    it('does nothing when the index entry changed since the state was read', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'a.txt': 'a\n',
            });
            repo.commitAll('base');
            repo.write({
                'a.txt': 'changed\n',
            });
            const state = loadFileState(repo.git, 'a.txt');
            assert.isDefined(state);
            repo.git.run([
                'add',
                'a.txt',
            ]);

            assert.isFalse(
                stageRebuiltFile({
                    git: repo.git,
                    state,
                    target: [
                        'rebuilt\n',
                    ],
                }),
            );
        } finally {
            repo.cleanup();
        }
    });
});
