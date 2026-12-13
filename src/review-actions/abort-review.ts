import {getEnumValues} from '@augment-vir/common';
import {RepoGit} from '../git/repo-git.js';
import {readReviewNote, removeReviewNote, ReviewNote} from '../review-branch/review-notes.js';
import {getMainCheckoutDir, removeReviewCopy} from '../review-copies/review-copies.js';
import {createReviewStateReporter, ReviewStatus} from '../review-state/review-state.js';
import {type ManualReviewForgeSession} from '../session/load-session.js';
import {requireCheckedOutReview, type CheckedOutReview} from './find-checked-out-review.js';
import {readReviewProgress} from './review-progress.js';

/**
 * Throws away the review branch in the repo's own checkout and checks the PR's head branch out, or
 * detaches HEAD at the PR head that was being reviewed when git can't check the branch out. Returns
 * the branch checked out, if any.
 */
async function leaveReviewBranch({git, headBranch, reviewBranch}: Readonly<CheckedOutReview>) {
    const reviewedHead = await readReviewNote({
        git,
        note: ReviewNote.ReviewedHead,
        headBranch,
    });
    git.run([
        'reset',
        '--quiet',
        '--hard',
    ]);
    /** Without `-x`, so ignored files such as installed dependencies stay. */
    git.run([
        'clean',
        '--quiet',
        '-d',
        '--force',
    ]);
    /** Git creates a local branch tracking `origin` when there's none yet. */
    const isOnHeadBranch = git.isSuccess([
        'checkout',
        '--quiet',
        headBranch,
    ]);
    if (!isOnHeadBranch) {
        /** Never at the review branch's tip, which holds the review's own commits. */
        git.run([
            'checkout',
            '--quiet',
            '--detach',
            ...(reviewedHead
                ? [
                      reviewedHead,
                  ]
                : []),
        ]);
    }
    git.run([
        'branch',
        '--quiet',
        '-D',
        reviewBranch,
    ]);
    await Promise.all(
        getEnumValues(ReviewNote).map(async (note) => {
            await removeReviewNote({
                git,
                note,
                headBranch,
            });
        }),
    );
    return isOnHeadBranch ? headBranch : undefined;
}

/**
 * Walks away from the checked-out review: removes its review copy, or in the repo's own checkout
 * discards the review branch and checks the PR's head branch out. Nothing is posted.
 *
 * @category Internal
 */
export async function abortReview({
    session,
}: Readonly<{session: Readonly<ManualReviewForgeSession>}>) {
    const review = await requireCheckedOutReview(session);
    const discarded = await readReviewProgress({
        git: review.git,
        headBranch: review.headBranch,
        markerTriggers: session.config.repo.markerTriggers,
    });
    /** Only for the state report, so a failed lookup doesn't stop the abort. */
    const pullRequest = await session.forge
        .getPullRequest({
            headBranch: review.headBranch,
        })
        .catch(() => undefined);

    if (review.copyPath) {
        removeReviewCopy({
            git: new RepoGit(getMainCheckoutDir(review.git)),
            copy: {
                path: review.copyPath,
                branch: review.reviewBranch,
            },
        });
    }
    const checkedOutBranch = review.copyPath ? undefined : await leaveReviewBranch(review);

    const reporter = pullRequest
        ? createReviewStateReporter({
              onReviewStateChange: session.onReviewStateChange,
              pullRequest,
              copyPath: review.copyPath,
          })
        : undefined;
    await reporter?.report({
        status: ReviewStatus.Aborted,
        headSha: undefined,
        isPending: false,
    });

    return {
        ...discarded,
        reviewBranch: review.reviewBranch,
        removedCopyPath: review.copyPath,
        /**
         * The branch now checked out in the repo's own checkout; `undefined` when HEAD is detached
         * or a copy was removed.
         */
        checkedOutBranch,
        stateReportErrors: reporter?.errors || [],
    };
}
