import {listChangedFiles} from '../git/file-state.js';
import {findUnpostedMarkers} from '../markers/unposted-markers.js';
import {readReviewNote, ReviewNote} from '../review-branch/review-notes.js';
import {type ManualReviewForgeSession} from '../session/load-session.js';
import {findCheckedOutReview} from './find-checked-out-review.js';
import {findCodeOwnership} from './run-review-rules.js';

/**
 * Where the checked-out review stands, or `undefined` when no review is checked out.
 *
 * @category Internal
 */
export async function findCheckedOutReviewState({
    session,
}: Readonly<{session: Readonly<ManualReviewForgeSession>}>) {
    const review = await findCheckedOutReview(session);
    if (!review) {
        return undefined;
    }
    const [
        pullRequest,
        reviewBase,
        reviewedHead,
    ] = await Promise.all([
        session.forge.getPullRequest({
            headBranch: review.headBranch,
        }),
        readReviewNote({
            git: review.git,
            note: ReviewNote.ReviewBase,
            headBranch: review.headBranch,
        }),
        readReviewNote({
            git: review.git,
            note: ReviewNote.ReviewedHead,
            headBranch: review.headBranch,
        }),
    ]);
    return {
        headBranch: review.headBranch,
        reviewBranch: review.reviewBranch,
        copyPath: review.copyPath,
        /** `undefined` when the head branch no longer has a pull request. */
        pullRequest,
        /** The pull request head the reviewer is reading. */
        reviewedHead,
        unpostedMarkers: reviewedHead
            ? findUnpostedMarkers({
                  git: review.git,
                  reviewedHead,
                  markerTriggers: session.config.repo.markerTriggers,
              })
            : [],
        unreviewedFiles: listChangedFiles({
            git: review.git,
            extensions: [],
            excludePathspecs: [],
        }),
        codeOwnership:
            pullRequest && reviewBase && reviewedHead
                ? await findCodeOwnership({
                      session,
                      git: review.git,
                      pullRequest,
                      reviewBase,
                      reviewedHead,
                  })
                : undefined,
    };
}
