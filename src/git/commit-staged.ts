import {type RepoGit} from './repo-git.js';

/**
 * The trailer on commits of changes the reviewer never read, such as whole test files, so `git log`
 * tells them apart from changes that were only trivial.
 *
 * @category Internal
 */
export const reviewedTrailer = 'Reviewed: true';

/**
 * Commits whatever is staged, with `trailer` as the message's second paragraph when given. Commits
 * nothing when nothing is staged.
 *
 * @category Internal
 * @returns The new commit's hash, or `undefined` when nothing was staged.
 */
export function commitStaged({
    git,
    message,
    trailer,
}: Readonly<{
    git: RepoGit;
    message: string;
    trailer?: string | undefined;
}>) {
    if (!git.hasStagedChanges()) {
        return undefined;
    }
    git.run([
        'commit',
        '--quiet',
        '--no-verify',
        '-m',
        message,
        ...(trailer
            ? [
                  '-m',
                  trailer,
              ]
            : []),
    ]);
    return git.headSha();
}
