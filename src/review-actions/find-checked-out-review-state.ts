import {listChangedFiles} from '../git/file-state.js';
import {findUnpostedMarkers} from '../markers/unposted-markers.js';
import {readReviewNote, ReviewNote} from '../review-branch/review-notes.js';
import {loadRulesConfigOrDefault, type ManualReviewForgeSession} from '../session/load-session.js';
import {findCheckedOutReview} from './find-checked-out-review.js';
import {findCodeOwnership} from './find-code-ownership.js';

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
        {rulesConfig, loadError},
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
        loadRulesConfigOrDefault({
            ...session.configOverrides,
            repoDir: review.git.repoDir,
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
        /**
         * Why the review's rules config didn't load, if it didn't. Then `unpostedMarkers` only has
         * comments that use the default markers, and `codeOwnership` ignores `loadCodeOwners`.
         */
        rulesConfigError: loadError,
        unpostedMarkers: reviewedHead
            ? findUnpostedMarkers({
                  git: review.git,
                  reviewedHead,
                  markerTriggers: rulesConfig.markerTriggers,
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
                      loadCodeOwners: rulesConfig.loadCodeOwners,
                      reviewerName: session.reviewerName,
                      git: review.git,
                      pullRequest,
                      reviewBase,
                      reviewedHead,
                  })
                : undefined,
    };
}
