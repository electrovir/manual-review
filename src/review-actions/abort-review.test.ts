import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {existsSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {readReviewNote, removeReviewNote, ReviewNote} from '../review-branch/review-notes.js';
import {ReviewStatus} from '../review-state/review-state.js';
import {abortReview} from './abort-review.js';
import {findCheckedOutReviewState} from './find-checked-out-review-state.js';
import {checkOutReviewBranch, createReviewSession} from './review-session.mock.js';
import {startReview, startReviewHere} from './start-review.js';

function hasBranch(review: ReturnType<typeof createReviewSession>, branch: string) {
    return review.work.git.isSuccess([
        'rev-parse',
        '--verify',
        '--quiet',
        `refs/heads/${branch}`,
    ]);
}

describe(abortReview.name, () => {
    it('checks the head branch out and deletes the review branch', async () => {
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
            const result = await abortReview({
                session: review.session,
            });

            assert.deepEquals(
                {
                    checkedOutBranch: result.checkedOutBranch,
                    currentBranch: review.work.git.currentBranch(),
                    hasReviewBranch: hasBranch(review, 'review__feature'),
                    discardedMarkers: result.unpostedMarkers.length,
                    lastStatus: review.reportedStates.at(-1)?.status,
                    state: await findCheckedOutReviewState({
                        session: review.session,
                    }),
                },
                {
                    checkedOutBranch: 'feature',
                    currentBranch: 'feature',
                    hasReviewBranch: false,
                    discardedMarkers: 1,
                    lastStatus: ReviewStatus.Aborted,
                    state: undefined,
                },
            );
        } finally {
            review.cleanup();
        }
    });

    it('detaches at the reviewed pull request head when the head branch is checked out elsewhere', async () => {
        const review = createReviewSession();
        const otherWorktree = mkdtempSync(join(tmpdir(), 'manual-review-other-'));
        try {
            checkOutReviewBranch(review);
            await startReview({
                session: review.session,
                pr: 7,
            });
            review.work.git.run([
                'worktree',
                'add',
                '--quiet',
                otherWorktree,
                'feature',
            ]);
            const result = await abortReview({
                session: review.session,
            });

            assert.deepEquals(
                {
                    checkedOutBranch: result.checkedOutBranch,
                    headSha: review.work.git.headSha(),
                },
                {
                    checkedOutBranch: undefined,
                    headSha: review.work.git
                        .run([
                            'rev-parse',
                            'origin/feature',
                        ])
                        .trim(),
                },
            );
        } finally {
            review.cleanup();
            rmSync(otherWorktree, {
                recursive: true,
                force: true,
            });
        }
    });

    it('still aborts when the pull request is gone and no pull request head was recorded', async () => {
        const review = createReviewSession();
        const otherWorktree = mkdtempSync(join(tmpdir(), 'manual-review-other-'));
        try {
            checkOutReviewBranch(review);
            await startReview({
                session: review.session,
                pr: 7,
            });
            await removeReviewNote({
                git: review.work.git,
                note: ReviewNote.ReviewedHead,
                headBranch: 'feature',
            });
            review.work.git.run([
                'worktree',
                'add',
                '--quiet',
                otherWorktree,
                'feature',
            ]);
            review.forge.pullRequests.length = 0;
            const reportedCount = review.reportedStates.length;
            const result = await abortReview({
                session: review.session,
            });

            assert.deepEquals(
                {
                    checkedOutBranch: result.checkedOutBranch,
                    hasReviewBranch: hasBranch(review, 'review__feature'),
                    reportedCount: review.reportedStates.length - reportedCount,
                    stateReportErrors: result.stateReportErrors,
                    note: await readReviewNote({
                        git: review.work.git,
                        note: ReviewNote.ReviewBase,
                        headBranch: 'feature',
                    }),
                },
                {
                    checkedOutBranch: undefined,
                    hasReviewBranch: false,
                    reportedCount: 0,
                    stateReportErrors: [],
                    note: undefined,
                },
            );
        } finally {
            review.cleanup();
            rmSync(otherWorktree, {
                recursive: true,
                force: true,
            });
        }
    });

    it("removes a review copy and leaves the repo's own checkout alone", async () => {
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
            const copyPath = started.copyPath;
            assert.isDefined(copyPath);
            const stateDuringReview = await findCheckedOutReviewState({
                session: review.session,
            });
            const result = await abortReview({
                session: review.session,
            });

            assert.deepEquals(
                {
                    copyPathDuringReview: stateDuringReview?.copyPath,
                    removedCopyPath: result.removedCopyPath,
                    isCopyGone: !existsSync(copyPath),
                    currentBranch: review.work.git.currentBranch(),
                    hasReviewBranch: hasBranch(review, 'review__feature'),
                },
                {
                    copyPathDuringReview: copyPath,
                    removedCopyPath: copyPath,
                    isCopyGone: true,
                    currentBranch: 'feature',
                    hasReviewBranch: false,
                },
            );
        } finally {
            review.cleanup();
        }
    });
});
