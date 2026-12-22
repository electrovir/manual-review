import {listChangedFiles} from '../git/file-state.js';
import {type ManualReviewForgeSession} from '../session/load-session.js';
import {findCheckedOutReview} from './find-checked-out-review.js';
import {findReviewUnpostedMarkers} from './review-progress.js';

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
        {reviewedHead, unpostedMarkers, areMarkerTriggersUnknown},
    ] = await Promise.all([
        session.forge.getPullRequest({
            headBranch: review.headBranch,
        }),
        findReviewUnpostedMarkers({
            git: review.git,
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
        unpostedMarkers,
        /** Then `unpostedMarkers` only has comments that use the default markers. */
        areMarkerTriggersUnknown,
        unreviewedFiles: listChangedFiles({
            git: review.git,
            extensions: [],
            excludePathspecs: [],
        }),
    };
}
