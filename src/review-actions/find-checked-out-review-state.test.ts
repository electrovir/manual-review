import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {RepoGit} from '../git/repo-git.js';
import {findCheckedOutReviewState} from './find-checked-out-review-state.js';
import {checkOutReviewBranch, createReviewSession} from './review-session.mock.js';
import {startReview, startReviewHere} from './start-review.js';

describe(findCheckedOutReviewState.name, () => {
    it('finds nothing on a branch that is not a review', async () => {
        const review = createReviewSession();
        try {
            assert.isUndefined(
                await findCheckedOutReviewState({
                    session: review.session,
                }),
            );
        } finally {
            review.cleanup();
        }
    });

    it('reads the checked-out review', async () => {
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
            const state = await findCheckedOutReviewState({
                session: review.session,
            });

            assert.deepEquals(
                {
                    pullRequestNumber: state?.pullRequest?.number,
                    unpostedMarkers: state?.unpostedMarkers.length,
                    reviewedHead: state?.reviewedHead,
                },
                {
                    pullRequestNumber: 7,
                    unpostedMarkers: 1,
                    reviewedHead: review.work.git
                        .run([
                            'rev-parse',
                            'origin/feature',
                        ])
                        .trim(),
                },
            );
        } finally {
            review.cleanup();
        }
    });

    it('reports no markers on a review branch that no review was started on', async () => {
        const review = createReviewSession();
        try {
            checkOutReviewBranch(review);
            review.work.write({
                'src/thing.ts': '// pr: rename this\nconst thing = 2;\n',
            });
            const state = await findCheckedOutReviewState({
                session: review.session,
            });

            assert.deepEquals(
                {
                    reviewBranch: state?.reviewBranch,
                    reviewedHead: state?.reviewedHead,
                    unpostedMarkers: state?.unpostedMarkers,
                },
                {
                    reviewBranch: 'review__feature',
                    reviewedHead: undefined,
                    unpostedMarkers: [],
                },
            );
        } finally {
            review.cleanup();
        }
    });

    it('reads the review from inside its review copy', async () => {
        const review = createReviewSession();
        try {
            review.work.git.run([
                'checkout',
                '--quiet',
                'feature',
            ]);
            const started = await startReviewHere({
                session: review.session,
            });
            const state = await findCheckedOutReviewState({
                session: {
                    ...review.session,
                    git: new RepoGit(started.copyPath || ''),
                },
            });

            assert.isDefined(started.copyPath);
            assert.strictEquals(state?.copyPath, started.copyPath);
        } finally {
            review.cleanup();
        }
    });

    it('skips code ownership when the head branch has no pull request', async () => {
        const review = createReviewSession();
        try {
            checkOutReviewBranch(review);
            await startReview({
                session: review.session,
                pr: 7,
            });
            review.forge.pullRequests.length = 0;
            const state = await findCheckedOutReviewState({
                session: review.session,
            });

            assert.deepEquals(
                {
                    pullRequest: state?.pullRequest,
                    codeOwnership: state?.codeOwnership,
                },
                {
                    pullRequest: undefined,
                    codeOwnership: undefined,
                },
            );
        } finally {
            review.cleanup();
        }
    });
});
