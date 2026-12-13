import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {listFilesChangedBetween} from './list-files-changed-between.js';
import {createTestRepo} from './test-repo.mock.js';

describe(listFilesChangedBetween.name, () => {
    it('lists added, modified, deleted, and renamed files', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'keep.txt': 'keep\n',
                'gone.txt': 'gone\n',
                'old name.txt': 'a long enough line to be found as a rename\n',
            });
            repo.commitAll('base');
            const base = repo.git.headSha();
            repo.remove([
                'gone.txt',
                'old name.txt',
            ]);
            repo.write({
                'keep.txt': 'kept\n',
                'new.txt': 'new\n',
                'dir/new name.txt': 'a long enough line to be found as a rename\n',
            });
            repo.commitAll('head');

            assert.deepEquals(
                listFilesChangedBetween({
                    git: repo.git,
                    from: base,
                    to: 'HEAD',
                }),
                [
                    {
                        path: 'dir/new name.txt',
                        previousPath: 'old name.txt',
                    },
                    {
                        path: 'gone.txt',
                        previousPath: undefined,
                    },
                    {
                        path: 'keep.txt',
                        previousPath: undefined,
                    },
                    {
                        path: 'new.txt',
                        previousPath: undefined,
                    },
                ],
            );
        } finally {
            repo.cleanup();
        }
    });
});
