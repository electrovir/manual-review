import {ManualReviewError, ManualReviewErrorReason} from '../errors/manual-review.error.js';
import {type RepoGit} from '../git/repo-git.js';
import {findUnpostedMarkers} from '../markers/unposted-markers.js';
import {readReviewNote, ReviewNote} from '../review-branch/review-notes.js';

/**
 * The review comments typed into a review branch's working tree that haven't been posted, or none
 * when no review was started for `headBranch` in `git`.
 *
 * @category Internal
 */
export async function findReviewUnpostedMarkers({
    git,
    headBranch,
    markerTriggers,
}: Readonly<{git: RepoGit; headBranch: string; markerTriggers: ReadonlyArray<string>}>) {
    const reviewedHead = await readReviewNote({
        git,
        note: ReviewNote.ReviewedHead,
        headBranch,
    });
    return reviewedHead
        ? findUnpostedMarkers({
              git,
              reviewedHead,
              markerTriggers,
          })
        : [];
}

/**
 * Throws when the review branch checked out in `git` holds review comments that haven't been
 * posted, since setting up a review there would throw them away.
 *
 * @category Internal
 * @throws ManualReviewError with {@link ManualReviewErrorReason.UnpostedMarkers}.
 */
export async function assertNoUnpostedMarkers(
    params: Readonly<{git: RepoGit; headBranch: string; markerTriggers: ReadonlyArray<string>}>,
) {
    const markers = await findReviewUnpostedMarkers(params);
    if (markers.length) {
        throw new ManualReviewError({
            message: [
                "These review comments haven't been posted. Submit the review first, or reset to throw them away:",
                ...markers.map((marker) => `    ${marker.path}:${marker.line}`),
            ].join('\n'),
            reason: ManualReviewErrorReason.UnpostedMarkers,
        });
    }
}

/**
 * What the reviewer would lose by throwing away the review checked out in `git`: the commits on the
 * review branch since its base, newest first, and the unposted review comments.
 *
 * @category Internal
 */
export async function readReviewProgress({
    git,
    headBranch,
    markerTriggers,
}: Readonly<{git: RepoGit; headBranch: string; markerTriggers: ReadonlyArray<string>}>) {
    const reviewBase = await readReviewNote({
        git,
        note: ReviewNote.ReviewBase,
        headBranch,
    });
    return {
        commits: reviewBase
            ? git
                  .run([
                      'log',
                      '--format=%h %s',
                      `${reviewBase}..HEAD`,
                  ])
                  .split('\n')
                  .filter(Boolean)
            : [],
        unpostedMarkers: await findReviewUnpostedMarkers({
            git,
            headBranch,
            markerTriggers,
        }),
    };
}
