import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {stagePathspecs} from './stage-pathspecs.js';
import {createTestRepo} from './test-repo.mock.js';

describe(stagePathspecs.name, () => {
    it('stages nothing without pathspecs', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'a.txt': 'a\n',
            });
            repo.commitAll('base');
            repo.write({
                'a.txt': 'changed\n',
            });

            assert.deepEquals(
                stagePathspecs({
                    git: repo.git,
                    pathspecs: [],
                    excludePathspecs: [],
                }),
                [],
            );
            assert.deepEquals(repo.stagedFiles(), []);
        } finally {
            repo.cleanup();
        }
    });
});
