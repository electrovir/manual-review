import {parseHunks} from '../git/file-state.js';
import {type RepoGit} from '../git/repo-git.js';

/**
 * Finds where a line of a file at `fromSha` sits in the same file at `toSha`. A line the later
 * commit replaced maps to the first line of its replacement.
 *
 * @category Internal
 * @returns `undefined` when `toSha` has no file at `path`.
 */
export function remapLine({
    git,
    fromSha,
    toSha,
    path,
    line,
}: Readonly<{
    git: RepoGit;
    fromSha: string;
    toSha: string;
    path: string;
    line: number;
}>) {
    if (!git.objectExists(`${toSha}:${path}`)) {
        return undefined;
    }
    const hunks = parseHunks(
        git.run([
            'diff',
            '-U0',
            '--no-color',
            '--no-ext-diff',
            fromSha,
            toSha,
            '--',
            path,
        ]),
    );
    const index = line - 1;
    const replacingHunk = hunks.find(
        (hunk) => hunk.oldCount && hunk.oldStart <= index && index < hunk.oldStart + hunk.oldCount,
    );

    return replacingHunk
        ? replacingHunk.newStart + 1
        : line +
              hunks
                  .filter((hunk) => hunk.oldStart + hunk.oldCount <= index)
                  .reduce((shift, hunk) => shift + hunk.newCount - hunk.oldCount, 0);
}
