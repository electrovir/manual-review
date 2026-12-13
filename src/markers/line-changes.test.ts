import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {createTestRepo} from '../git/test-repo.mock.js';
import {readLineChanges, readWorkingTreeLines} from './line-changes.js';

describe(readLineChanges.name, () => {
    it('reports an untracked file as all added and leaves out an empty one', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'base.txt': 'base\n',
            });
            repo.commitAll('base');
            repo.write({
                'new.txt': 'one\ntwo\n',
                'empty.txt': '',
            });

            assert.deepEquals(
                [
                    ...readLineChanges({
                        git: repo.git,
                        ref: 'HEAD',
                    }).entries(),
                ],
                [
                    [
                        'new.txt',
                        {
                            addedLines: new Map([
                                [
                                    1,
                                    1,
                                ],
                                [
                                    2,
                                    1,
                                ],
                            ]),
                            removedRefLines: [],
                        },
                    ],
                ],
            );
        } finally {
            repo.cleanup();
        }
    });

    it('keeps changed files whose paths have a space or non-ASCII characters', () => {
        const repo = createTestRepo();
        repo.write({
            'my file.ts': 'one\n',
            'café.ts': 'one\n',
        });
        repo.commitAll('base');
        repo.write({
            'my file.ts': 'one\ntwo\n',
            'café.ts': 'one\ntwo\n',
        });

        try {
            assert.deepEquals(
                [
                    ...readLineChanges({
                        git: repo.git,
                        ref: 'HEAD',
                    }).keys(),
                ],
                [
                    'café.ts',
                    'my file.ts',
                ],
            );
        } finally {
            repo.cleanup();
        }
    });
});

describe(readWorkingTreeLines.name, () => {
    it('splits a file into lines and gives none for a missing file', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'a.txt': 'one\ntwo',
            });

            assert.deepEquals(
                [
                    readWorkingTreeLines(repo.git, 'a.txt'),
                    readWorkingTreeLines(repo.git, 'missing.txt'),
                ],
                [
                    [
                        'one',
                        'two',
                    ],
                    [],
                ],
            );
        } finally {
            repo.cleanup();
        }
    });
});
