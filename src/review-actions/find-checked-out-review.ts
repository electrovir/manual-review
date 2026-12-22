import {type SelectFrom} from '@augment-vir/common';
import {ManualReviewError, ManualReviewErrorReason} from '../errors/manual-review.error.js';
import {RepoGit} from '../git/repo-git.js';
import {
    buildReviewBranchName,
    findReviewedHeadBranch,
} from '../review-branch/review-branch-name.js';
import {findReviewCopyPath, listReviewCopies} from '../review-copies/review-copies.js';
import {type ManualReviewForgeSession} from '../session/load-session.js';

/**
 * The review in this checkout when its review branch is checked out, or else the review in the
 * review copy of the checked-out branch's pull request. `undefined` when there's neither.
 *
 * @category Internal
 */
export async function findCheckedOutReview({
    git,
    userConfig,
    reviewerName,
}: Readonly<
    SelectFrom<ManualReviewForgeSession, {git: true; userConfig: true; reviewerName: true}>
>) {
    const branchName = git.currentBranch();
    if (!branchName) {
        return undefined;
    }
    const template = userConfig.branchNameTemplate;
    const reviewedHeadBranch = findReviewedHeadBranch({
        template,
        reviewerName,
        branchName,
    });
    if (reviewedHeadBranch) {
        return {
            git,
            headBranch: reviewedHeadBranch,
            reviewBranch: branchName,
            copyPath: await findReviewCopyPath(git),
        };
    }

    const reviewBranch = buildReviewBranchName({
        template,
        reviewerName,
        headBranch: branchName,
    });
    const copy = (
        await listReviewCopies({
            git,
            reviewCopiesDir: userConfig.reviewCopiesDir,
        })
    ).find((reviewCopy) => reviewCopy.prUrl && reviewCopy.branch === reviewBranch);
    return copy
        ? {
              git: new RepoGit(copy.path),
              headBranch: branchName,
              reviewBranch,
              copyPath: copy.path,
          }
        : undefined;
}

/**
 * The review a command acts on, found from the checked-out branch. `git` is the checkout the review
 * branch is in, and `copyPath` is `undefined` when that's the repo's own checkout.
 *
 * @category Internal
 */
export type CheckedOutReview = NonNullable<Awaited<ReturnType<typeof findCheckedOutReview>>>;

/**
 * Same as {@link findCheckedOutReview}, but throws when there's no review.
 *
 * @category Internal
 * @throws ManualReviewError with {@link ManualReviewErrorReason.NotReviewBranch}.
 */
export async function requireCheckedOutReview(
    session: Readonly<
        SelectFrom<ManualReviewForgeSession, {git: true; userConfig: true; reviewerName: true}>
    >,
) {
    const review = await findCheckedOutReview(session);
    if (!review) {
        throw new ManualReviewError({
            message: `'${session.git.currentBranch() || 'HEAD'}' isn't a review branch, and no review copy has its review. Run start first.`,
            reason: ManualReviewErrorReason.NotReviewBranch,
        });
    }
    return review;
}
