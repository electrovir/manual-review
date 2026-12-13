import {commitStaged} from '../../git/commit-staged.js';
import {type RepoGit} from '../../git/repo-git.js';

/**
 * Commits every brand-new text file as an empty file, so the review diff shows its content as added
 * lines that can be staged a hunk at a time, which an untracked file can't. A file holding a NUL
 * byte is left untracked, since an added-lines diff of a binary is no more readable.
 *
 * @category Internal
 * @returns The new commit's hash, or `undefined` when there were no new text files.
 */
export function commitNewFilesEmpty({
    git,
    excludePathspecs,
}: Readonly<{
    git: RepoGit;
    excludePathspecs: ReadonlyArray<string>;
}>): string | undefined {
    const newFiles = git
        .runNulSeparated([
            'ls-files',
            '--others',
            '--exclude-standard',
            '-z',
            '--',
            '.',
            ...excludePathspecs,
        ])
        .filter((path) => !git.readFile(path)?.includes('\0'));
    if (!newFiles.length) {
        return undefined;
    }

    /** Hashed rather than hard-coded, so a SHA-256 repo gets its own empty blob id. */
    const emptyBlobHash = git.writeBlob('');
    git.run(
        [
            'update-index',
            '--add',
            '--index-info',
        ],
        newFiles.map((path) => `100644 ${emptyBlobHash}\t${path}\n`).join(''),
    );
    return commitStaged({
        git,
        message: 'Create new files empty',
    });
}
