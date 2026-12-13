import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {createTestRepo} from './test-repo.mock.js';
import {listFilesMentioning, wordExistsAt} from './word-search.js';

describe(wordExistsAt.name, () => {
    it('finds a whole word at a ref and is false without paths', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'a.txt': 'hello needle there\n',
            });
            repo.commitAll('base');

            assert.deepEquals(
                [
                    wordExistsAt({
                        git: repo.git,
                        ref: 'HEAD',
                        word: 'needle',
                    }),
                    wordExistsAt({
                        git: repo.git,
                        ref: 'HEAD',
                        word: 'need',
                    }),
                    wordExistsAt({
                        git: repo.git,
                        ref: 'HEAD',
                        word: 'needle',
                        paths: [],
                    }),
                ],
                [
                    true,
                    false,
                    false,
                ],
            );
        } finally {
            repo.cleanup();
        }
    });
});

describe(listFilesMentioning.name, () => {
    it('lists tracked and untracked files, and nothing when there is no match', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'a.txt': 'needle\n',
            });
            repo.commitAll('base');
            repo.write({
                'b.txt': 'needle\n',
                'c.txt': 'other\n',
            });

            assert.deepEquals(
                [
                    listFilesMentioning(repo.git, 'needle').toSorted(),
                    listFilesMentioning(repo.git, 'absent'),
                ],
                [
                    [
                        'a.txt',
                        'b.txt',
                    ],
                    [],
                ],
            );
        } finally {
            repo.cleanup();
        }
    });
});
