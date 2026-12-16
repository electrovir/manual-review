import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {
    PullRequestInclude,
    pullRequestIncludeShapes,
    PullRequestState,
    ViewerReviewAction,
} from 'forge-adapter';
import {mkdtempSync, readdirSync, realpathSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ManualReviewError, ManualReviewErrorReason} from '../errors/manual-review.error.js';
import {RepoGit} from '../git/repo-git.js';
import {ReviewStatus} from '../review-state/review-state.js';
import {defaultGenericRules} from '../rules/generic/default-generic-rules.js';
import {RulePhase} from '../rules/rule-shapes.js';
import {PullRequestPick} from './pull-request-lookup.js';
import {checkOutReviewBranch, createReviewSession} from './review-session.mock.js';
import {resetReview, startNextReview, startReview, startReviewHere} from './start-review.js';

describe(startReview.name, () => {
    it('checks the pull request out in its own copy and commits its tests away', async () => {
        const review = createReviewSession({
            headFiles: {
                'src/thing.ts': 'const thing = 2;\n',
                'src/thing.test.ts': 'test thing\n',
            },
            repoConfig: {
                ruleSets: [
                    defaultGenericRules,
                ],
            },
        });
        try {
            const result = await startReview({
                session: review.session,
                pr: review.pullRequest.url,
            });
            assert.isDefined(result.copyPath);
            const copyGit = new RepoGit(result.copyPath);

            assert.deepEquals(
                {
                    pick: result.pick,
                    reviewBranch: result.reviewBranch,
                    copyPath: result.copyPath,
                    copyBranch: copyGit.currentBranch(),
                    workBranch: review.work.git.currentBranch(),
                    ruleNames: result.ruleCommits.map((ruleCommit) => ruleCommit.ruleName),
                    unreviewed: copyGit.run([
                        'diff',
                        '--name-only',
                        'HEAD',
                    ]),
                    statuses: review.reportedStates.map((state) => {
                        return [
                            state.status,
                            state.isPending,
                        ];
                    }),
                },
                {
                    pick: PullRequestPick.Given,
                    reviewBranch: 'review__feature',
                    copyPath: realpathSync(
                        join(
                            review.session.config.user.reviewCopiesDir,
                            review.forge.repo.owner,
                            review.forge.repo.name,
                            '7',
                        ),
                    ),
                    copyBranch: 'review__feature',
                    workBranch: 'review',
                    ruleNames: ['generic/test-files'],
                    unreviewed: 'src/thing.ts\n',
                    statuses: [
                        [
                            ReviewStatus.Started,
                            true,
                        ],
                        [
                            ReviewStatus.Started,
                            true,
                        ],
                        [
                            ReviewStatus.Started,
                            false,
                        ],
                    ],
                },
            );
        } finally {
            review.cleanup();
        }
    });

    it('refuses a closed pull request before making its copy', async () => {
        const review = createReviewSession();
        try {
            review.pullRequest.state = PullRequestState.Closed;
            const error = await startReview({
                session: review.session,
                pr: 7,
            }).catch((error: unknown) => error);

            assert.instanceOf(error, ManualReviewError);
            assert.deepEquals(
                {
                    reason: error.reason,
                    copies: readdirSync(review.session.config.user.reviewCopiesDir),
                    reportedStates: review.reportedStates,
                },
                {
                    reason: ManualReviewErrorReason.NoPullRequest,
                    copies: [],
                    reportedStates: [],
                },
            );
        } finally {
            review.cleanup();
        }
    });

    it('refuses to refresh a review that has unposted comments', async () => {
        const review = createReviewSession();
        try {
            const started = await startReview({
                session: review.session,
                pr: 7,
            });
            assert.isDefined(started.copyPath);
            new RepoGit(started.copyPath).writeFile({
                path: 'src/thing.ts',
                contents: '// pr: rename this\nconst thing = 2;\n',
            });
            const error = await startReview({
                session: review.session,
                pr: 7,
            }).catch((error: unknown) => error);

            assert.instanceOf(error, ManualReviewError);
            assert.strictEquals(error.reason, ManualReviewErrorReason.UnpostedMarkers);
        } finally {
            review.cleanup();
        }
    });

    it('runs the setup command and filters to the files the reviewer owns, unless asked for all', async () => {
        const review = createReviewSession({
            baseFiles: {
                'src/mine.ts': 'const mine = 1;\n',
                'src/theirs.ts': 'const theirs = 1;\n',
            },
            headFiles: {
                'src/mine.ts': 'const mine = 2;\n',
                'src/theirs.ts': 'const theirs = 2;\n',
            },
            repoConfig: {
                setupCommand: 'echo setup-ran',
                loadCodeOwners() {
                    return {
                        'reviewer-person': ['src/mine.ts'],
                    };
                },
            },
        });
        try {
            const owned = await startReview({
                session: review.session,
                pr: 7,
            });
            const all = await startReview({
                session: review.session,
                pr: 7,
                includeAllFiles: true,
            });

            assert.deepEquals(
                {
                    ownedSetup: owned.setupCommand?.output.trim(),
                    ownership: owned.codeOwnership,
                    allOwnership: all.codeOwnership,
                },
                {
                    ownedSetup: 'setup-ran',
                    ownership: {
                        ownedFiles: ['src/mine.ts'],
                        hiddenFileCount: 1,
                    },
                    allOwnership: undefined,
                },
            );
        } finally {
            review.cleanup();
        }
    });

    it('reports a failed start when a rule throws', async () => {
        const review = createReviewSession({
            baseFiles: {
                'src/thing.ts': 'const thing = 1;\n',
            },
            headFiles: {
                'src/thing.ts': 'const thing = 2;\n',
            },
            repoConfig: {
                ruleSets: [
                    {
                        name: 'test-set',
                        rules: [
                            {
                                name: 'broken',
                                phase: RulePhase.Cleanup,
                                run() {
                                    throw new Error('oops');
                                },
                            },
                        ],
                    },
                ],
            },
        });
        try {
            await assert.throws(
                startReview({
                    session: review.session,
                    pr: 7,
                }),
                {
                    matchConstructor: ManualReviewError,
                    matchMessage: "Rule 'broken' from rule set 'test-set' failed: oops",
                },
            );

            assert.deepEquals(
                {
                    lastStatus: review.reportedStates.at(-1)?.status,
                    lastHeadSha: review.reportedStates.at(-1)?.headSha,
                },
                {
                    lastStatus: ReviewStatus.StartFailed,
                    lastHeadSha: review.headSha,
                },
            );
        } finally {
            review.cleanup();
        }
    });

    it("refuses a pull request that is being reviewed in another checkout's worktree", async () => {
        const review = createReviewSession();
        const otherWorktree = join(mkdtempSync(join(tmpdir(), 'manual-review-other-')), 'worktree');
        try {
            review.work.git.run([
                'worktree',
                'add',
                '--quiet',
                '-b',
                'review__feature',
                otherWorktree,
            ]);
            await assert.throws(
                startReview({
                    session: review.session,
                    pr: 7,
                }),
                {
                    matchConstructor: ManualReviewError,
                    matchMessage: 'Pull request #7 is already being reviewed in',
                },
            );
        } finally {
            review.cleanup();
            rmSync(join(otherWorktree, '..'), {
                recursive: true,
                force: true,
            });
        }
    });

    it('picks the next pull request in the queue, and refuses when it is empty', async () => {
        const review = createReviewSession();
        try {
            await assert.throws(
                startNextReview({
                    session: review.session,
                }),
                {
                    matchConstructor: ManualReviewError,
                    matchMessage: 'No pull request is waiting on your review.',
                },
            );
            review.forge.searchResults.push({
                ...review.pullRequest,
                ...pullRequestIncludeShapes[PullRequestInclude.Reviews].default,
                ...pullRequestIncludeShapes[PullRequestInclude.ReadyAt].default,
                viewerReviewStatus: {
                    ...pullRequestIncludeShapes[PullRequestInclude.Reviews].default
                        .viewerReviewStatus,
                    action: ViewerReviewAction.ReviewRequested,
                },
            });
            const result = await startNextReview({
                session: review.session,
            });

            assert.deepEquals(
                {
                    pick: result.pick,
                    number: result.pullRequest.number,
                },
                {
                    pick: PullRequestPick.NextInQueue,
                    number: 7,
                },
            );
        } finally {
            review.cleanup();
        }
    });

    it('starts another pull request in its own copy from inside a review copy', async () => {
        const review = createReviewSession();
        try {
            const started = await startReview({
                session: review.session,
                pr: 7,
            });
            assert.isDefined(started.copyPath);
            const copySession = {
                ...review.session,
                git: new RepoGit(started.copyPath),
            };
            review.work.git.run([
                'push',
                '--quiet',
                'origin',
                'origin/feature:refs/heads/other',
            ]);
            review.forge.pullRequests.push({
                ...review.pullRequest,
                number: 8,
                url: review.forge.links.pullRequest(8),
                headBranch: 'other',
            });
            const other = await startReview({
                session: copySession,
                pr: 8,
            });
            const sameCopy = await startReview({
                session: copySession,
                pr: 7,
            });
            assert.isDefined(other.copyPath);

            assert.deepEquals(
                {
                    otherCopyBranch: new RepoGit(other.copyPath).currentBranch(),
                    startedCopyBranch: copySession.git.currentBranch(),
                    sameCopyPath: sameCopy.copyPath,
                },
                {
                    otherCopyBranch: 'review__other',
                    startedCopyBranch: 'review__feature',
                    sameCopyPath: started.copyPath,
                },
            );
        } finally {
            review.cleanup();
        }
    });

    it('keeps the review in a checkout that is already on its review branch', async () => {
        const review = createReviewSession();
        try {
            checkOutReviewBranch(review);
            const result = await startReview({
                session: review.session,
                pr: 7,
            });

            assert.deepEquals(
                {
                    copyPath: result.copyPath,
                    copies: readdirSync(review.session.config.user.reviewCopiesDir),
                    unreviewed: review.work.git.run([
                        'diff',
                        '--name-only',
                        'HEAD',
                    ]),
                },
                {
                    copyPath: undefined,
                    copies: [],
                    unreviewed: 'src/thing.ts\n',
                },
            );
        } finally {
            review.cleanup();
        }
    });
});

describe(resetReview.name, () => {
    it('discards reviewed commits and unposted comments', async () => {
        const review = createReviewSession();
        try {
            checkOutReviewBranch(review);
            await startReview({
                session: review.session,
                pr: 7,
            });
            review.work.write({
                'src/thing.ts': '// pr: rename this\nconst thing = 2;\n',
            });
            const result = await resetReview({
                session: review.session,
            });

            assert.deepEquals(
                {
                    discardedMarkers: result.discarded.unpostedMarkers.map((marker) => marker.path),
                    thing: review.work.read('src/thing.ts'),
                },
                {
                    discardedMarkers: ['src/thing.ts'],
                    thing: 'const thing = 2;\n',
                },
            );
        } finally {
            review.cleanup();
        }
    });
});

describe(startReviewHere.name, () => {
    it('reviews the checked-out branch in a copy and leaves this checkout on it', async () => {
        const review = createReviewSession();
        try {
            review.work.git.run([
                'checkout',
                '--quiet',
                'feature',
            ]);
            const result = await startReviewHere({
                session: review.session,
            });
            assert.isDefined(result.copyPath);
            const copyGit = new RepoGit(result.copyPath);

            assert.deepEquals(
                {
                    pullRequestNumber: result.pullRequest.number,
                    workBranch: review.work.git.currentBranch(),
                    copyBranch: copyGit.currentBranch(),
                },
                {
                    pullRequestNumber: 7,
                    workBranch: 'feature',
                    copyBranch: 'review__feature',
                },
            );
        } finally {
            review.cleanup();
        }
    });

    it('refuses a review branch and a detached head', async () => {
        const review = createReviewSession();
        try {
            checkOutReviewBranch(review);
            await assert.throws(
                startReviewHere({
                    session: review.session,
                }),
                {
                    matchConstructor: ManualReviewError,
                    matchMessage: 'Use reset to start it over.',
                },
            );
            review.work.git.run([
                'checkout',
                '--quiet',
                '--detach',
            ]);
            await assert.throws(
                startReviewHere({
                    session: review.session,
                }),
                {
                    matchConstructor: ManualReviewError,
                    matchMessage: 'No branch is checked out',
                },
            );
        } finally {
            review.cleanup();
        }
    });
});
