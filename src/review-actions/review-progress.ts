import {defineShape, parseJsonWithShape} from 'object-shape-tester';
import {defaultMarkerTriggers} from '../config/resolve-config.js';
import {ManualReviewError, ManualReviewErrorReason} from '../errors/manual-review.error.js';
import {type RepoGit} from '../git/repo-git.js';
import {writeWorkingTree} from '../git/working-tree.js';
import {findUnpostedMarkers} from '../markers/unposted-markers.js';
import {readReviewNote, ReviewNote} from '../review-branch/review-notes.js';

const markerTriggersShape = defineShape(['']);

/**
 * The review comments typed into a review branch's working tree that haven't been posted, or none
 * when no review was started for `headBranch` in `git`. When `areMarkerTriggersUnknown`, the
 * review's rules config never loaded, so only comments that use the default markers are found.
 *
 * @category Internal
 */
export async function findReviewUnpostedMarkers({
    git,
    headBranch,
}: Readonly<{git: RepoGit; headBranch: string}>) {
    const reviewedHead = await readReviewNote({
        git,
        note: ReviewNote.ReviewedHead,
        headBranch,
    });
    const markerTriggers = await readReviewNote({
        git,
        note: ReviewNote.MarkerTriggers,
        headBranch,
    });
    return {
        unpostedMarkers: reviewedHead
            ? findUnpostedMarkers({
                  git,
                  reviewedHead,
                  markerTriggers: markerTriggers
                      ? parseJsonWithShape(markerTriggers, markerTriggersShape)
                      : defaultMarkerTriggers,
              })
            : [],
        areMarkerTriggersUnknown: !!reviewedHead && !markerTriggers,
        reviewedHead,
    };
}

/**
 * Throws when the review branch checked out in `git` holds review comments that haven't been
 * posted, since setting up a review there would throw them away. When the review's markers aren't
 * known, any edit might be one, so any edit throws.
 *
 * @category Internal
 * @throws ManualReviewError with {@link ManualReviewErrorReason.UnpostedMarkers}.
 */
export async function assertNoUnpostedMarkers({
    git,
    headBranch,
}: Readonly<{git: RepoGit; headBranch: string}>) {
    const {unpostedMarkers, areMarkerTriggersUnknown, reviewedHead} =
        await findReviewUnpostedMarkers({
            git,
            headBranch,
        });
    if (
        areMarkerTriggersUnknown &&
        reviewedHead &&
        !git.isSuccess([
            'diff',
            '--quiet',
            reviewedHead,
            await writeWorkingTree(git),
        ])
    ) {
        throw new ManualReviewError({
            message:
                "This review's code was edited, and there is no record of its comment markers, so the edits can't be checked for unposted review comments. Submit the review first, or reset to throw them away.",
            reason: ManualReviewErrorReason.UnpostedMarkers,
        });
    } else if (unpostedMarkers.length) {
        throw new ManualReviewError({
            message: [
                "These review comments haven't been posted. Submit the review first, or reset to throw them away:",
                ...unpostedMarkers.map((marker) => `    ${marker.path}:${marker.line}`),
            ].join('\n'),
            reason: ManualReviewErrorReason.UnpostedMarkers,
        });
    }
}

/**
 * What the reviewer would lose by throwing away the review checked out in `git`: the commits on the
 * review branch since its base, newest first, and the unposted review comments, found as
 * {@link findReviewUnpostedMarkers} does.
 *
 * @category Internal
 */
export async function readReviewProgress({
    git,
    headBranch,
}: Readonly<{git: RepoGit; headBranch: string}>) {
    const reviewBase = await readReviewNote({
        git,
        note: ReviewNote.ReviewBase,
        headBranch,
    });
    const {unpostedMarkers, areMarkerTriggersUnknown} = await findReviewUnpostedMarkers({
        git,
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
        unpostedMarkers,
        areMarkerTriggersUnknown,
    };
}
