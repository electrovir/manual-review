import {type RepoGit} from '../git/repo-git.js';
import {readLineChanges, readWorkingTreeLines} from './line-changes.js';
import {createMarkerMatcher, readMarkerBlocks} from './markers.js';

/**
 * Where a review marker sits in the working tree.
 *
 * @category Internal
 */
export type MarkerLocation = {
    path: string;
    /** 1-based. */
    line: number;
};

/**
 * Every review marker in the working tree, untracked files included, that `reviewedHead` doesn't
 * have. Compare against the head the reviewer read rather than `HEAD`: `HEAD` predates the pull
 * request, so the author's own comments would read as markers.
 *
 * @category Internal
 */
export function findUnpostedMarkers({
    git,
    reviewedHead,
    markerTriggers,
}: Readonly<{
    git: RepoGit;
    reviewedHead: string;
    markerTriggers: ReadonlyArray<string>;
}>): MarkerLocation[] {
    const matcher = createMarkerMatcher(markerTriggers);

    return [
        ...readLineChanges({
            git,
            ref: reviewedHead,
        }),
    ].flatMap(
        ([
            path,
            {addedLines},
        ]) => {
            return readMarkerBlocks({
                matcher,
                content: readWorkingTreeLines(git, path),
                addedLines: [...addedLines.keys()],
            }).map((block) => {
                return {
                    path,
                    line: block.startLine,
                };
            });
        },
    );
}
