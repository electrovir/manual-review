import {type SelectFrom} from '@augment-vir/common';
import {ManualReviewError, ManualReviewErrorReason} from '../errors/manual-review.error.js';
import {type RepoGit} from '../git/repo-git.js';
import {writeWorkingTree} from '../git/working-tree.js';
import {findUnpostedMarkers} from '../markers/unposted-markers.js';
import {readReviewNote, ReviewNote} from '../review-branch/review-notes.js';
import {loadRulesConfigOrDefault, type ManualReviewSession} from '../session/load-session.js';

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
 * posted, since setting up a review there would throw them away. When the review's rules config
 * doesn't load, any edit might be one, so any edit throws.
 *
 * @category Internal
 * @throws ManualReviewError with {@link ManualReviewErrorReason.UnpostedMarkers}.
 */
export async function assertNoUnpostedMarkers({
    git,
    headBranch,
    configOverrides,
}: Readonly<
    {git: RepoGit; headBranch: string} & SelectFrom<ManualReviewSession, {configOverrides: true}>
>) {
    const {rulesConfig, loadError} = await loadRulesConfigOrDefault({
        ...configOverrides,
        repoDir: git.repoDir,
    });
    const reviewedHead = await readReviewNote({
        git,
        note: ReviewNote.ReviewedHead,
        headBranch,
    });
    if (
        loadError &&
        reviewedHead &&
        !git.isSuccess([
            'diff',
            '--quiet',
            reviewedHead,
            await writeWorkingTree(git),
        ])
    ) {
        throw new ManualReviewError({
            message: `This review's code was edited, and its rules config doesn't load, so the edits can't be checked for unposted review comments. Reset to throw them away.\n${loadError}`,
            reason: ManualReviewErrorReason.UnpostedMarkers,
        });
    }
    const markers = await findReviewUnpostedMarkers({
        git,
        headBranch,
        markerTriggers: rulesConfig.markerTriggers,
    });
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
 * review branch since its base, newest first, and the unposted review comments. When the review's
 * rules config doesn't load, `rulesConfigError` says why, and only comments that use the default
 * markers are found.
 *
 * @category Internal
 */
export async function readReviewProgress({
    git,
    headBranch,
    configOverrides,
}: Readonly<
    {git: RepoGit; headBranch: string} & SelectFrom<ManualReviewSession, {configOverrides: true}>
>) {
    const {rulesConfig, loadError} = await loadRulesConfigOrDefault({
        ...configOverrides,
        repoDir: git.repoDir,
    });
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
            markerTriggers: rulesConfig.markerTriggers,
        }),
        rulesConfigError: loadError,
    };
}
