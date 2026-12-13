// cspell:words valueonly

import {assert} from '@augment-vir/assert';
import {createArray} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {createTestRepo, type TestRepo} from '../../git/test-repo.mock.js';
import {runSingleRule} from '../generic/run-single-rule.mock.js';
import {createSmallFileRule} from './create-small-file-rule.js';

const smallMocksRule = createSmallFileRule({
    name: 'test-set/small-mocks',
    commitMessage: 'Commit small mock changes',
    pathspecs: [
        '*.mock.ts',
    ],
    maxChangedLines: 9,
});

function toLines(count: number, prefix: string) {
    return `${createArray(count, (index) => {
        return [
            prefix,
            index,
        ].join('');
    }).join('\n')}\n`;
}

function listCommittedFiles(repo: TestRepo, ref: string) {
    return repo.git
        .runNulSeparated([
            'show',
            '--name-only',
            '--format=',
            '-z',
            ref,
        ])
        .toSorted();
}

describe(createSmallFileRule.name, () => {
    it('commits mocks changing at most the limit and leaves larger ones, counting a new file by its length', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/small.mock.ts': toLines(20, 'a'),
                'src/limit.mock.ts': toLines(20, 'a'),
                'src/over.mock.ts': toLines(20, 'a'),
                'src/other.ts': toLines(20, 'a'),
            });
            const reviewBase = repo.commitAll('base');
            repo.write({
                /** 1 removed and 1 added. */
                'src/small.mock.ts': toLines(20, 'a').replace('a3\n', 'b3\n'),
                /** 4 removed and 5 added. */
                'src/limit.mock.ts': `${toLines(20, 'a').split('\n').slice(4).join('\n')}${toLines(5, 'n')}`,
                /** 5 removed and 5 added. */
                'src/over.mock.ts': `${toLines(15, 'a')}${toLines(5, 'n')}`,
                'src/other.ts': toLines(20, 'b'),
                'src/new-small.mock.ts': toLines(9, 'x'),
                'src/new-big.mock.ts': toLines(10, 'x'),
            });

            await runSingleRule({
                repo,
                reviewBase,
                rule: smallMocksRule,
            });

            assert.deepEquals(
                {
                    log: repo.log(),
                    committedFiles: listCommittedFiles(repo, 'HEAD~1'),
                    trailer: repo.git
                        .run([
                            'log',
                            '-1',
                            '--skip=1',
                            '--format=%(trailers:key=Reviewed,valueonly)',
                        ])
                        .trim(),
                },
                {
                    log: [
                        'Create new files empty',
                        'Commit small mock changes',
                        'base',
                    ],
                    committedFiles: [
                        'src/limit.mock.ts',
                        'src/new-small.mock.ts',
                        'src/small.mock.ts',
                    ],
                    trailer: 'true',
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('never commits a binary file or an alwaysReview file', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/data.mock.ts': 'a\0b\n',
                'src/secret.mock.ts': 'one\n',
                'src/plain.mock.ts': 'one\n',
            });
            const reviewBase = repo.commitAll('base');
            repo.write({
                'src/data.mock.ts': 'a\0c\n',
                'src/secret.mock.ts': 'two\n',
                'src/plain.mock.ts': 'two\n',
                'src/new-binary.mock.ts': 'a\0b\n',
            });

            await runSingleRule({
                repo,
                reviewBase,
                rule: smallMocksRule,
                alwaysReview: [
                    '*secret.mock.ts',
                ],
            });

            assert.deepEquals(listCommittedFiles(repo, 'HEAD'), [
                'src/plain.mock.ts',
            ]);
        } finally {
            repo.cleanup();
        }
    });

    it('commits nothing when there are no pathspecs', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/small.mock.ts': 'one\n',
            });
            const reviewBase = repo.commitAll('base');
            repo.write({
                'src/small.mock.ts': 'two\n',
                'src/new.mock.ts': 'one\n',
            });

            await runSingleRule({
                repo,
                reviewBase,
                rule: createSmallFileRule({
                    name: 'test-set/no-pathspecs',
                    commitMessage: 'Commit',
                    pathspecs: [],
                    maxChangedLines: 5,
                }),
            });

            assert.deepEquals(repo.log(), [
                'Create new files empty',
                'base',
            ]);
        } finally {
            repo.cleanup();
        }
    });

    it('rejects params with unknown keys', () => {
        assert.throws(() => {
            return createSmallFileRule({
                name: 'test-set/typo',
                commitMessage: 'Commit',
                pathspecs: [
                    '*.ts',
                ],
                maxChangedLines: 1,
                maxChangedLine: 2,
            } as never);
        });
    });
});
