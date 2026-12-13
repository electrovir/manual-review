import {commitStaged} from '../../git/commit-staged.js';
import {type RepoGit} from '../../git/repo-git.js';

/**
 * Commits every changed file that isn't in `ownedFiles`, so the reviewer only sees the files they
 * code-own.
 *
 * @category Internal
 * @returns The new commit's hash, or `undefined` when every changed file is owned.
 */
export function commitUnownedFiles({
    git,
    ownedFiles,
}: Readonly<{
    git: RepoGit;
    /** Repo-relative paths. */
    ownedFiles: ReadonlyArray<string>;
}>): string | undefined {
    const changed = [
        ...git.runNulSeparated([
            'diff',
            '--name-only',
            '--no-renames',
            '-z',
        ]),
        ...git.runNulSeparated([
            'ls-files',
            '--others',
            '--exclude-standard',
            '-z',
        ]),
    ];
    const unowned = changed.filter((path) => !ownedFiles.includes(path));
    if (!unowned.length) {
        return undefined;
    }
    git.run([
        '--literal-pathspecs',
        'add',
        '--all',
        '--',
        ...unowned,
    ]);
    return commitStaged({
        git,
        message: 'Commit files owned by others',
    });
}
