import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {ManualReviewError} from '../errors/manual-review.error.js';
import {createTestRepo, type TestRepo} from '../git/test-repo.mock.js';
import {readReviewNote, removeReviewNote, ReviewNote, writeReviewNote} from './review-notes.js';
import {setupReviewBranch, type SetupReviewBranchParams} from './setup-review-branch.js';

/**
 * An origin repo with `dev` and a PR branch `feature`, and a reviewer's clone of it. Each `origin`
 * call runs in the origin repo, as the PR author pushing.
 */
function createReviewRepos() {
    const origin = createTestRepo();
    origin.write({
        'src/a.ts': 'a1\na2\na3\n',
        'src/b.ts': 'b1\nb2\nb3\n',
    });
    origin.commitAll('base');
    origin.git.run([
        'checkout',
        '--quiet',
        '-b',
        'feature',
    ]);
    origin.write({
        'src/a.ts': 'a1\na2 changed\na3\n',
        'src/b.ts': 'b1\nb2 changed\nb3\n',
    });
    origin.commitAll('feature work');
    origin.git.run([
        'checkout',
        '--quiet',
        'dev',
    ]);

    const reviewer = createTestRepo();
    reviewer.git.run([
        'remote',
        'add',
        'origin',
        origin.dir,
    ]);
    reviewer.git.run([
        'fetch',
        '--quiet',
        'origin',
    ]);
    reviewer.git.run([
        'checkout',
        '--quiet',
        '-B',
        'dev',
        'origin/dev',
    ]);
    return {
        origin,
        reviewer,
    };
}

function onBranch(repo: TestRepo, branch: string, change: () => void) {
    repo.git.run([
        'checkout',
        '--quiet',
        branch,
    ]);
    change();
    repo.git.run([
        'checkout',
        '--quiet',
        'dev',
    ]);
}

function setup(reviewer: TestRepo, params: Partial<SetupReviewBranchParams> = {}) {
    return setupReviewBranch({
        git: reviewer.git,
        headBranch: 'feature',
        baseBranch: 'dev',
        reviewBranch: 'review__feature',
        isFresh: false,
        isWorkingTreeDisposable: false,
        ...params,
    });
}

/** Commits one file of the unread diff, the way a reviewer marks it read. */
function markRead(reviewer: TestRepo, path: string) {
    reviewer.git.run([
        'add',
        '--',
        path,
    ]);
    reviewer.git.run([
        'commit',
        '--quiet',
        '-m',
        `read ${path}`,
    ]);
}

describe(setupReviewBranch.name, () => {
    it('leaves the whole PR unstaged on top of the merge base', async () => {
        const {origin, reviewer} = createReviewRepos();
        try {
            const result = await setup(reviewer);

            assert.deepEquals(
                {
                    isRefresh: result.isRefresh,
                    stashMessage: result.stashMessage,
                    branch: reviewer.git
                        .run([
                            'branch',
                            '--show-current',
                        ])
                        .trim(),
                    headSubject: reviewer.log()[0],
                    status: reviewer.statusShort(),
                    reviewedHeadNote: await readReviewNote({
                        git: reviewer.git,
                        note: ReviewNote.ReviewedHead,
                        headBranch: 'feature',
                    }),
                    reviewBaseNote: await readReviewNote({
                        git: reviewer.git,
                        note: ReviewNote.ReviewBase,
                        headBranch: 'feature',
                    }),
                },
                {
                    isRefresh: false,
                    stashMessage: undefined,
                    branch: 'review__feature',
                    headSubject: 'base',
                    status: [
                        ' M src/a.ts',
                        ' M src/b.ts',
                    ],
                    reviewedHeadNote: origin.git
                        .run([
                            'rev-parse',
                            'feature',
                        ])
                        .trim(),
                    reviewBaseNote: origin.git
                        .run([
                            'rev-parse',
                            'dev',
                        ])
                        .trim(),
                },
            );
        } finally {
            origin.cleanup();
            reviewer.cleanup();
        }
    });

    it("stashes a non-review branch's uncommitted work instead of discarding it", async () => {
        const {origin, reviewer} = createReviewRepos();
        try {
            reviewer.write({
                'src/a.ts': 'my own edit\n',
                'notes.txt': 'untracked\n',
            });
            const result = await setup(reviewer);

            assert.isDefined(result.stashMessage);
            assert.strictEquals(reviewer.stashCount(), 1);
            assert.deepEquals(
                reviewer.git.runNulSeparated([
                    'stash',
                    'show',
                    '--include-untracked',
                    '--name-only',
                    '-z',
                    'stash@{0}',
                ]),
                [
                    'notes.txt',
                    'src/a.ts',
                ],
            );
        } finally {
            origin.cleanup();
            reviewer.cleanup();
        }
    });

    it('discards a review branch working tree without stashing it', async () => {
        const {origin, reviewer} = createReviewRepos();
        try {
            await setup(reviewer);
            reviewer.write({
                'src/a.ts': 'scribble\n',
            });
            const result = await setup(reviewer, {
                isFresh: true,
            });

            assert.deepEquals(
                {
                    stashMessage: result.stashMessage,
                    stashCount: reviewer.stashCount(),
                    a: reviewer.read('src/a.ts'),
                },
                {
                    stashMessage: undefined,
                    stashCount: 0,
                    a: 'a1\na2 changed\na3\n',
                },
            );
        } finally {
            origin.cleanup();
            reviewer.cleanup();
        }
    });

    it('keeps reviewed commits and leaves only new PR changes unstaged on refresh', async () => {
        const {origin, reviewer} = createReviewRepos();
        try {
            await setup(reviewer);
            markRead(reviewer, 'src/a.ts');

            onBranch(origin, 'dev', () => {
                origin.write({
                    'src/c.ts': 'new on base\n',
                });
                origin.commitAll('base moves');
            });
            onBranch(origin, 'feature', () => {
                origin.git.run([
                    'merge',
                    '--quiet',
                    '--no-edit',
                    'dev',
                ]);
                origin.write({
                    'src/b.ts': 'b1\nb2 changed again\nb3\n',
                });
                origin.commitAll('more feature work');
            });

            const result = await setup(reviewer);

            assert.deepEquals(
                {
                    isRefresh: result.isRefresh,
                    log: reviewer.log(),
                    status: reviewer.statusShort(),
                    conflictedFiles: result.conflictedFiles,
                    isOnNewBase: reviewer.git.isSuccess([
                        'merge-base',
                        '--is-ancestor',
                        'origin/dev',
                        'HEAD',
                    ]),
                },
                {
                    isRefresh: true,
                    log: [
                        'read src/a.ts',
                        'base moves',
                        'base',
                    ],
                    status: [
                        ' M src/b.ts',
                    ],
                    conflictedFiles: [],
                    isOnNewBase: true,
                },
            );
        } finally {
            origin.cleanup();
            reviewer.cleanup();
        }
    });

    it('hands the whole PR back on refresh when everything was already read', async () => {
        const {origin, reviewer} = createReviewRepos();
        try {
            await setup(reviewer);
            markRead(reviewer, 'src/a.ts');
            markRead(reviewer, 'src/b.ts');

            onBranch(origin, 'dev', () => {
                origin.write({
                    'src/c.ts': 'new on base\n',
                });
                origin.commitAll('base moves');
            });
            onBranch(origin, 'feature', () => {
                origin.git.run([
                    'merge',
                    '--quiet',
                    '--no-edit',
                    'dev',
                ]);
            });

            await setup(reviewer);

            assert.deepEquals(
                {
                    log: reviewer.log(),
                    status: reviewer.statusShort(),
                },
                {
                    log: [
                        'base moves',
                        'base',
                    ],
                    status: [
                        ' M src/a.ts',
                        ' M src/b.ts',
                    ],
                },
            );
        } finally {
            origin.cleanup();
            reviewer.cleanup();
        }
    });

    it('rebases from the merge base when the review base was not recorded', async () => {
        await testMergeBaseFallback(async (reviewer) => {
            await removeReviewNote({
                git: reviewer.git,
                note: ReviewNote.ReviewBase,
                headBranch: 'feature',
            });
        });
    });

    it('rebases from the merge base when the recorded review base is not on the review branch', async () => {
        await testMergeBaseFallback(async (reviewer) => {
            await writeReviewNote({
                git: reviewer.git,
                note: ReviewNote.ReviewBase,
                headBranch: 'feature',
                value: reviewer.git.run([
                    'rev-parse',
                    'origin/feature',
                ]),
            });
        });
    });

    it('does not replay a stacked parent PR after it is squash-merged into the new base', async () => {
        const {origin, reviewer} = createReviewRepos();
        try {
            origin.git.run([
                'checkout',
                '--quiet',
                '-b',
                'parent',
            ]);
            origin.write({
                'migrations/old-name.sql': 'migration\n',
            });
            origin.commitAll('parent work');
            origin.git.run([
                'checkout',
                '--quiet',
                '-B',
                'feature',
            ]);
            origin.write({
                'src/a.ts': 'a1\na2 changed\na3\n',
            });
            origin.commitAll('feature work');
            origin.git.run([
                'checkout',
                '--quiet',
                'dev',
            ]);

            await setup(reviewer, {
                baseBranch: 'parent',
            });
            markRead(reviewer, 'src/a.ts');

            onBranch(origin, 'parent', () => {
                origin.git.run([
                    'mv',
                    'migrations/old-name.sql',
                    'migrations/new-name.sql',
                ]);
                origin.commitAll('rename the migration');
            });
            onBranch(origin, 'dev', () => {
                origin.git.run([
                    'merge',
                    '--quiet',
                    '--squash',
                    'parent',
                ]);
                origin.commitAll('squashed parent');
            });
            onBranch(origin, 'feature', () => {
                origin.git.run([
                    'rebase',
                    '--quiet',
                    '--onto',
                    'dev',
                    'parent',
                ]);
                origin.write({
                    'src/b.ts': 'b1\nb2 changed\nb3\n',
                });
                origin.commitAll('more feature work');
            });

            const result = await setup(reviewer);

            assert.deepEquals(
                {
                    log: reviewer.log(),
                    status: reviewer.statusShort(),
                    conflictedFiles: result.conflictedFiles,
                    reviewedFiles: reviewer.git.runNulSeparated([
                        'diff',
                        '--name-only',
                        '-z',
                        result.reviewBase,
                        'HEAD',
                    ]),
                },
                {
                    log: [
                        'read src/a.ts',
                        'squashed parent',
                        'base',
                    ],
                    status: [
                        ' M src/b.ts',
                    ],
                    conflictedFiles: [],
                    reviewedFiles: [
                        'src/a.ts',
                    ],
                },
            );
        } finally {
            origin.cleanup();
            reviewer.cleanup();
        }
    });

    it('restores a reviewed file a base conflict dropped when the PR has not changed it since', async () => {
        const {origin, reviewer} = createReviewRepos();
        try {
            await setup(reviewer);
            markRead(reviewer, 'src/a.ts');

            onBranch(origin, 'dev', () => {
                origin.write({
                    'src/a.ts': 'a1\na2 base edit\na3\n',
                });
                origin.commitAll('base edits a');
            });
            onBranch(origin, 'feature', () => {
                /** Resolving the merge keeps the PR's version, so the PR's a.ts is unchanged. */
                origin.git.isSuccess([
                    'merge',
                    '--quiet',
                    '--no-edit',
                    'dev',
                ]);
                origin.write({
                    'src/a.ts': 'a1\na2 changed\na3\n',
                });
                origin.commitAll('merge dev');
            });

            const result = await setup(reviewer);

            assert.deepEquals(
                {
                    restoredFiles: result.restoredFiles,
                    conflictedFiles: result.conflictedFiles,
                    status: reviewer.statusShort(),
                    log: reviewer.log(),
                },
                {
                    restoredFiles: [
                        'src/a.ts',
                    ],
                    conflictedFiles: [],
                    status: [
                        ' M src/b.ts',
                    ],
                    log: [
                        'Restore reviewed changes the rebase dropped',
                        'base edits a',
                        'base',
                    ],
                },
            );
        } finally {
            origin.cleanup();
            reviewer.cleanup();
        }
    });

    it('hands a conflicted file back when the PR changed it since it was read', async () => {
        const {origin, reviewer} = createReviewRepos();
        try {
            await setup(reviewer);
            markRead(reviewer, 'src/a.ts');

            onBranch(origin, 'dev', () => {
                origin.write({
                    'src/a.ts': 'a1\na2 base edit\na3\n',
                });
                origin.commitAll('base edits a');
            });
            onBranch(origin, 'feature', () => {
                origin.git.isSuccess([
                    'merge',
                    '--quiet',
                    '--no-edit',
                    'dev',
                ]);
                origin.write({
                    'src/a.ts': 'a1\na2 rewritten by author\na3\n',
                });
                origin.commitAll('merge dev and rewrite a');
            });

            const result = await setup(reviewer);

            assert.deepEquals(
                {
                    conflictedFiles: result.conflictedFiles,
                    status: reviewer.statusShort(),
                    log: reviewer.log(),
                },
                {
                    conflictedFiles: [
                        'src/a.ts',
                    ],
                    status: [
                        ' M src/a.ts',
                        ' M src/b.ts',
                    ],
                    log: [
                        'base edits a',
                        'base',
                    ],
                },
            );
        } finally {
            origin.cleanup();
            reviewer.cleanup();
        }
    });

    it('aborts a rebase a crashed run left behind before refreshing', async () => {
        const {origin, reviewer} = createReviewRepos();
        try {
            await setup(reviewer);
            markRead(reviewer, 'src/a.ts');
            reviewer.git.run([
                'reset',
                '--quiet',
                '--hard',
            ]);
            onBranch(origin, 'dev', () => {
                origin.write({
                    'src/a.ts': 'a1\na2 base edit\na3\n',
                });
                origin.commitAll('base edits a');
            });
            reviewer.git.run([
                'fetch',
                '--quiet',
                'origin',
            ]);
            /** A rebase stopped at a conflict, as a run killed mid-refresh leaves it. */
            reviewer.git.isSuccess([
                'rebase',
                'origin/dev',
            ]);
            assert.isTrue(reviewer.git.fileExists('.git/rebase-merge'));

            const result = await setup(reviewer);

            assert.deepEquals(
                {
                    isRefresh: result.isRefresh,
                    isRebaseLeft: reviewer.git.fileExists('.git/rebase-merge'),
                    branch: reviewer.git
                        .run([
                            'branch',
                            '--show-current',
                        ])
                        .trim(),
                },
                {
                    isRefresh: true,
                    isRebaseLeft: false,
                    branch: 'review__feature',
                },
            );
        } finally {
            origin.cleanup();
            reviewer.cleanup();
        }
    });

    it('checks the review branch out again when another branch is checked out', async () => {
        const {origin, reviewer} = createReviewRepos();
        try {
            await setup(reviewer);
            markRead(reviewer, 'src/a.ts');
            reviewer.git.run([
                'checkout',
                '--quiet',
                '--force',
                'dev',
            ]);

            const result = await setup(reviewer);

            assert.deepEquals(
                {
                    isRefresh: result.isRefresh,
                    branch: reviewer.git.currentBranch(),
                    log: reviewer.log(),
                },
                {
                    isRefresh: true,
                    branch: 'review__feature',
                    log: [
                        'read src/a.ts',
                        'base',
                    ],
                },
            );
        } finally {
            origin.cleanup();
            reviewer.cleanup();
        }
    });

    it('stashes uncommitted work from a detached head', async () => {
        const {origin, reviewer} = createReviewRepos();
        try {
            reviewer.git.run([
                'checkout',
                '--quiet',
                '--detach',
            ]);
            reviewer.write({
                'src/mine.ts': 'mine\n',
            });

            const result = await setup(reviewer);

            assert.deepEquals(
                {
                    stashMessage: result.stashMessage,
                    stashCount: reviewer.stashCount(),
                },
                {
                    stashMessage: 'manual-review: uncommitted changes from a detached HEAD',
                    stashCount: 1,
                },
            );
        } finally {
            origin.cleanup();
            reviewer.cleanup();
        }
    });

    it('takes the new base when it deleted a file a reviewed commit changed, then restores the PR file', async () => {
        const {origin, reviewer} = createReviewRepos();
        try {
            await setup(reviewer);
            markRead(reviewer, 'src/a.ts');

            onBranch(origin, 'dev', () => {
                origin.remove([
                    'src/a.ts',
                ]);
                origin.commitAll('base deletes a');
            });
            onBranch(origin, 'feature', () => {
                /** Keeps the PR's own version of the file the base deleted. */
                origin.git.isSuccess([
                    'merge',
                    '--quiet',
                    '--no-edit',
                    'dev',
                ]);
                origin.write({
                    'src/a.ts': 'a1\na2 changed\na3\n',
                });
                origin.commitAll('merge dev keeping a');
            });

            const result = await setup(reviewer);

            assert.deepEquals(
                {
                    restoredFiles: result.restoredFiles,
                    a: reviewer.read('src/a.ts'),
                    status: reviewer.statusShort(),
                },
                {
                    restoredFiles: [
                        'src/a.ts',
                    ],
                    a: 'a1\na2 changed\na3\n',
                    status: [
                        ' M src/b.ts',
                    ],
                },
            );
        } finally {
            origin.cleanup();
            reviewer.cleanup();
        }
    });

    it('hands the whole file back when the PR still changes a file the base deleted', async () => {
        const {origin, reviewer} = createReviewRepos();
        try {
            await setup(reviewer);
            markRead(reviewer, 'src/a.ts');

            onBranch(origin, 'dev', () => {
                origin.remove([
                    'src/a.ts',
                ]);
                origin.commitAll('base deletes a');
            });
            onBranch(origin, 'feature', () => {
                origin.git.isSuccess([
                    'merge',
                    '--quiet',
                    '--no-edit',
                    'dev',
                ]);
                origin.write({
                    'src/a.ts': 'a1\na2 changed\na3 more\n',
                });
                origin.commitAll('merge dev and edit a');
            });

            const result = await setup(reviewer);

            assert.deepEquals(
                {
                    restoredFiles: result.restoredFiles,
                    mergedFiles: result.mergedFiles,
                    conflictedFiles: result.conflictedFiles,
                },
                {
                    restoredFiles: [],
                    mergedFiles: [],
                    conflictedFiles: [
                        'src/a.ts',
                    ],
                },
            );
        } finally {
            origin.cleanup();
            reviewer.cleanup();
        }
    });

    it('removes a file the PR deleted and the reviewer read when the base changed it', async () => {
        const {origin, reviewer} = createReviewRepos();
        try {
            onBranch(origin, 'feature', () => {
                origin.remove([
                    'src/b.ts',
                ]);
                origin.commitAll('feature deletes b');
            });
            await setup(reviewer);
            markRead(reviewer, 'src/b.ts');

            onBranch(origin, 'dev', () => {
                origin.write({
                    'src/b.ts': 'b1\nb2 base edit\nb3\n',
                });
                origin.commitAll('base edits b');
            });
            onBranch(origin, 'feature', () => {
                origin.git.isSuccess([
                    'merge',
                    '--quiet',
                    '--no-edit',
                    'dev',
                ]);
                origin.remove([
                    'src/b.ts',
                ]);
                origin.commitAll('merge dev and delete b');
            });

            const result = await setup(reviewer);

            assert.deepEquals(
                {
                    restoredFiles: result.restoredFiles,
                    hasB: reviewer.git.fileExists('src/b.ts'),
                },
                {
                    restoredFiles: [
                        'src/b.ts',
                    ],
                    hasB: false,
                },
            );
        } finally {
            origin.cleanup();
            reviewer.cleanup();
        }
    });
});

describe(
    setupReviewBranch.name + ' with a base change that hits one file of a reviewed commit',
    () => {
        it('keeps the commit with its other file and hands the conflicted file back', async () => {
            const {origin, reviewer} = createReviewRepos();
            try {
                await setup(reviewer);
                reviewer.git.run([
                    'add',
                    '--',
                    'src/a.ts',
                    'src/b.ts',
                ]);
                reviewer.git.run([
                    'commit',
                    '--quiet',
                    '-m',
                    'read both',
                ]);
                onBranch(origin, 'dev', () => {
                    origin.write({
                        'src/a.ts': 'a1\na2 base edit\na3\n',
                    });
                    origin.commitAll('base edits a');
                });
                onBranch(origin, 'feature', () => {
                    origin.git.isSuccess([
                        'merge',
                        '--quiet',
                        '--no-edit',
                        'dev',
                    ]);
                    origin.write({
                        'src/a.ts': 'a1\na2 rewritten by author\na3\n',
                    });
                    origin.commitAll('merge dev and rewrite a');
                });

                const result = await setup(reviewer);

                assert.deepEquals(
                    {
                        conflictedFiles: result.conflictedFiles,
                        keptInCommit: reviewer.commitLines('HEAD', 'src/b.ts').added,
                        status: reviewer.statusShort(),
                    },
                    {
                        conflictedFiles: [
                            'src/a.ts',
                        ],
                        keptInCommit: [
                            'b2 changed',
                        ],
                        status: [
                            ' M src/a.ts',
                        ],
                    },
                );
            } finally {
                origin.cleanup();
                reviewer.cleanup();
            }
        });
    },
);

describe(setupReviewBranch.name + ' refreshes that cannot keep what was read', () => {
    it('hands everything back when the recorded pull request head is not a commit', async () => {
        const {origin, reviewer} = createReviewRepos();
        try {
            await setup(reviewer);
            markRead(reviewer, 'src/a.ts');
            await writeReviewNote({
                git: reviewer.git,
                note: ReviewNote.ReviewedHead,
                headBranch: 'feature',
                value: 'not-a-commit',
            });
            onBranch(origin, 'dev', () => {
                origin.write({
                    'src/a.ts': 'a1\na2 base edit\na3\n',
                });
                origin.commitAll('base edits a');
            });
            onBranch(origin, 'feature', () => {
                origin.git.isSuccess([
                    'merge',
                    '--quiet',
                    '--no-edit',
                    'dev',
                ]);
                origin.write({
                    'src/a.ts': 'a1\na2 changed\na3\n',
                });
                origin.commitAll('merge dev');
            });

            const result = await setup(reviewer);

            assert.deepEquals(
                {
                    restoredFiles: result.restoredFiles,
                    conflictedFiles: result.conflictedFiles,
                },
                {
                    restoredFiles: [],
                    conflictedFiles: [
                        'src/a.ts',
                    ],
                },
            );
        } finally {
            origin.cleanup();
            reviewer.cleanup();
        }
    });

    it('leaves a file the PR added since the last pass unread', async () => {
        const {origin, reviewer} = createReviewRepos();
        try {
            await setup(reviewer);
            markRead(reviewer, 'src/a.ts');
            onBranch(origin, 'dev', () => {
                origin.write({
                    'src/c.ts': 'new on base\n',
                });
                origin.commitAll('base moves');
            });
            onBranch(origin, 'feature', () => {
                origin.git.run([
                    'merge',
                    '--quiet',
                    '--no-edit',
                    'dev',
                ]);
                origin.write({
                    'src/e.ts': 'added since\n',
                });
                origin.commitAll('add e');
            });

            const result = await setup(reviewer);

            assert.deepEquals(
                {
                    mergedFiles: result.mergedFiles,
                    status: reviewer.statusShort(),
                },
                {
                    mergedFiles: [],
                    status: [
                        ' M src/b.ts',
                        '?? src/e.ts',
                    ],
                },
            );
        } finally {
            origin.cleanup();
            reviewer.cleanup();
        }
    });

    it('refuses to stage when git could not move the review branch onto the new base', async () => {
        const {origin, reviewer} = createReviewRepos();
        try {
            await setup(reviewer);
            markRead(reviewer, 'src/a.ts');
            markRead(reviewer, 'src/b.ts');
            onBranch(origin, 'dev', () => {
                origin.write({
                    'src/c.ts': 'new on base\n',
                });
                origin.commitAll('base moves');
            });
            onBranch(origin, 'feature', () => {
                origin.git.run([
                    'merge',
                    '--quiet',
                    '--no-edit',
                    'dev',
                ]);
            });
            /** Git refuses to rebase while the index is locked. */
            reviewer.git.writeFile({
                path: '.git/index.lock',
                contents: '',
            });

            await assert.throws(setup(reviewer), {
                matchConstructor: ManualReviewError,
                matchMessage: 'did not move it onto base',
            });
        } finally {
            origin.cleanup();
            reviewer.cleanup();
        }
    });
});

/**
 * A reviewed commit that changed the first and last lines of `src/d.ts`, after which the base
 * changed the last line and the author merged it, kept their own last line, and changed another.
 */
async function createHunkRepos(firstLine: string) {
    const {origin, reviewer} = createReviewRepos();
    const lines = [
        'l1',
        'l2',
        'l3',
        'l4',
        'l5',
        'l6',
        'l7',
        'l8',
        'l9',
        'l10',
    ];
    onBranch(origin, 'dev', () => {
        origin.write({
            'src/d.ts': `${lines.join('\n')}\n`,
        });
        origin.commitAll('add d');
    });
    onBranch(origin, 'feature', () => {
        origin.git.run([
            'merge',
            '--quiet',
            '--no-edit',
            'dev',
        ]);
        origin.write({
            'src/d.ts': `${lines.toSpliced(0, 1, firstLine).toSpliced(9, 1, 'l10 feature').join('\n')}\n`,
        });
        origin.commitAll('edit d');
    });
    await setup(reviewer);
    markRead(reviewer, 'src/d.ts');

    onBranch(origin, 'dev', () => {
        origin.write({
            'src/d.ts': `${lines.toSpliced(9, 1, 'l10 base').join('\n')}\n`,
        });
        origin.commitAll('base edits d');
    });
    onBranch(origin, 'feature', () => {
        origin.git.isSuccess([
            'merge',
            '--quiet',
            '--no-edit',
            'dev',
        ]);
        origin.write({
            'src/d.ts': `${lines.toSpliced(0, 1, firstLine).toSpliced(4, 1, 'l5 feature').toSpliced(9, 1, 'l10 feature').join('\n')}\n`,
        });
        origin.commitAll('merge dev and tweak d');
    });
    return {
        origin,
        reviewer,
    };
}

describe(setupReviewBranch.name + ' with a partly dropped reviewed file', () => {
    it('puts back the reviewed hunks the base conflict did not touch', async () => {
        const {origin, reviewer} = await createHunkRepos('l1 feature');

        try {
            const result = await setup(reviewer);

            assert.deepEquals(
                {
                    mergedFiles: result.mergedFiles,
                    conflictedFiles: result.conflictedFiles,
                    restoredAdded: reviewer.commitLines('HEAD', 'src/d.ts').added,
                },
                {
                    mergedFiles: [
                        'src/d.ts',
                    ],
                    conflictedFiles: [],
                    restoredAdded: [
                        'l1 feature',
                    ],
                },
            );
        } finally {
            origin.cleanup();
            reviewer.cleanup();
        }
    });

    it('leaves a file whose reviewed content looks like a conflict marker for a full re-read', async () => {
        const {origin, reviewer} = await createHunkRepos('<<<<<<< not a conflict');

        try {
            const result = await setup(reviewer);

            assert.deepEquals(
                {
                    mergedFiles: result.mergedFiles,
                    conflictedFiles: result.conflictedFiles,
                },
                {
                    mergedFiles: [],
                    conflictedFiles: [
                        'src/d.ts',
                    ],
                },
            );
        } finally {
            origin.cleanup();
            reviewer.cleanup();
        }
    });
});

describe(setupReviewBranch.name + ' with a binary file', () => {
    it('hands a read binary file the author changed again back for a full re-read', async () => {
        const {origin, reviewer} = createReviewRepos();
        try {
            onBranch(origin, 'feature', () => {
                origin.write({
                    'img.bin': 'one\0binary',
                });
                origin.commitAll('add image');
            });
            await setup(reviewer);
            markRead(reviewer, 'img.bin');

            onBranch(origin, 'dev', () => {
                origin.write({
                    'src/c.ts': 'c1\n',
                });
                origin.commitAll('base moves');
            });
            onBranch(origin, 'feature', () => {
                origin.git.run([
                    'rebase',
                    '--quiet',
                    'dev',
                ]);
                origin.write({
                    'img.bin': 'two\0binary',
                });
                origin.commitAll('change image');
            });

            const result = await setup(reviewer);

            assert.deepEquals(result.mergedFiles, []);
        } finally {
            origin.cleanup();
            reviewer.cleanup();
        }
    });
});

async function testMergeBaseFallback(breakReviewBase: (reviewer: TestRepo) => Promise<void>) {
    const {origin, reviewer} = createReviewRepos();
    try {
        await setup(reviewer);
        markRead(reviewer, 'src/a.ts');
        await breakReviewBase(reviewer);
        onBranch(origin, 'dev', () => {
            origin.write({
                'src/c.ts': 'new on base\n',
            });
            origin.commitAll('base moves');
        });
        onBranch(origin, 'feature', () => {
            origin.git.run([
                'merge',
                '--quiet',
                '--no-edit',
                'dev',
            ]);
        });

        await setup(reviewer);

        assert.deepEquals(
            {
                log: reviewer.log(),
                status: reviewer.statusShort(),
            },
            {
                log: [
                    'read src/a.ts',
                    'base moves',
                    'base',
                ],
                status: [
                    ' M src/b.ts',
                ],
            },
        );
    } finally {
        origin.cleanup();
        reviewer.cleanup();
    }
}
