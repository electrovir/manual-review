// cspell:words onlyy valueonly

import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {createTestRepo, type TestRepo} from '../../git/test-repo.mock.js';
import {runSingleRule} from '../generic/run-single-rule.mock.js';
import {createWholeFileRule} from './create-whole-file-rule.js';

function listCommittedFiles(repo: TestRepo, ref = 'HEAD') {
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

const testFilesRule = createWholeFileRule({
    name: 'test-set/test-files',
    commitMessage: 'Commit all tests',
    pathspecs: [
        '*.test.ts',
        '*.test.e2e.ts',
    ],
});

describe(createWholeFileRule.name, () => {
    it('commits changed and new test files at any depth, with the reviewed trailer', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/app.ts': 'export const app = 1;\n',
                'src/app.test.ts': 'test 1\n',
                'packages/a/e2e/page.test.e2e.ts': 'e2e 1\n',
                'src/helper.test.js': 'js test\n',
            });
            const reviewBase = repo.commitAll('base');
            repo.write({
                'src/app.ts': 'export const app = 2;\n',
                'src/app.test.ts': 'test 2\n',
                'packages/a/e2e/page.test.e2e.ts': 'e2e 2\n',
                'packages/b/deep/new.test.ts': 'new test\n',
                'src/helper.test.js': 'js test 2\n',
            });

            await runSingleRule({
                repo,
                reviewBase,
                rule: testFilesRule,
            });

            assert.deepEquals(
                {
                    log: repo.log(),
                    committedFiles: listCommittedFiles(repo),
                    trailer: repo.git
                        .run([
                            'log',
                            '-1',
                            '--format=%(trailers:key=Reviewed,valueonly)',
                        ])
                        .trim(),
                    status: repo.statusShort(),
                },
                {
                    log: [
                        'Commit all tests',
                        'base',
                    ],
                    committedFiles: [
                        'packages/a/e2e/page.test.e2e.ts',
                        'packages/b/deep/new.test.ts',
                        'src/app.test.ts',
                    ],
                    trailer: 'true',
                    status: [
                        ' M src/app.ts',
                        ' M src/helper.test.js',
                    ],
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('commits book files and the all-book-pages registry', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/ui/card.book.ts': 'book 1\n',
                'src/ui/card.element.ts': 'element 1\n',
            });
            const reviewBase = repo.commitAll('base');
            repo.write({
                'src/ui/card.book.ts': 'book 2\n',
                'src/ui/card.element.ts': 'element 2\n',
                'src/ui/all-book-pages.ts': 'pages\n',
                'src/ui/new.book.ts': 'new book\n',
            });

            await runSingleRule({
                repo,
                reviewBase,
                rule: createWholeFileRule({
                    name: 'test-set/books',
                    commitMessage: 'Commit all book files',
                    pathspecs: [
                        '*.book.ts',
                        '*all-book-pages.ts',
                    ],
                }),
            });

            assert.deepEquals(
                {
                    log: repo.log(),
                    committedFiles: listCommittedFiles(repo),
                },
                {
                    log: [
                        'Commit all book files',
                        'base',
                    ],
                    committedFiles: [
                        'src/ui/all-book-pages.ts',
                        'src/ui/card.book.ts',
                        'src/ui/new.book.ts',
                    ],
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('skips alwaysReview files even when a pathspec matches them', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'db/schema.prisma': 'model A {}\n',
                'db/other.prisma': 'model B {}\n',
            });
            const reviewBase = repo.commitAll('base');
            repo.write({
                'db/schema.prisma': 'model A { id Int }\n',
                'db/other.prisma': 'model B { id Int }\n',
            });

            await runSingleRule({
                repo,
                reviewBase,
                rule: createWholeFileRule({
                    name: 'test-set/prisma',
                    commitMessage: 'Commit prisma files',
                    pathspecs: [
                        '*.prisma',
                    ],
                }),
                alwaysReview: [
                    '*schema.prisma',
                ],
            });

            assert.deepEquals(listCommittedFiles(repo), [
                'db/other.prisma',
            ]);
        } finally {
            repo.cleanup();
        }
    });

    it('leaves brand-new files for review when isTrackedOnly is set', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'shots/a.png.txt': 'one\n',
            });
            const reviewBase = repo.commitAll('base');
            repo.write({
                'shots/a.png.txt': 'two\n',
                'shots/b.png.txt': 'new\n',
            });

            await runSingleRule({
                repo,
                reviewBase,
                rule: createWholeFileRule({
                    name: 'test-set/screenshots',
                    commitMessage: 'Commit screenshots',
                    pathspecs: [
                        'shots/*',
                    ],
                    isTrackedOnly: true,
                }),
            });

            assert.deepEquals(
                {
                    log: repo.log(),
                    committedFiles: listCommittedFiles(repo, 'HEAD~1'),
                },
                {
                    log: [
                        'Create new files empty',
                        'Commit screenshots',
                        'base',
                    ],
                    committedFiles: [
                        'shots/a.png.txt',
                    ],
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('rejects params with unknown keys', () => {
        assert.throws(() => {
            return createWholeFileRule({
                name: 'test-set/typo',
                commitMessage: 'Commit',
                pathspecs: [
                    '*.ts',
                ],
                isTrackedOnlyy: true,
            } as never);
        });
    });
});
