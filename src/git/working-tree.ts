import {copyFile, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ManualReviewError, ManualReviewErrorReason} from '../errors/manual-review.error.js';
import {RepoGit} from './repo-git.js';

/** How many mismatched files the error lists before summarizing the rest. */
const maxListedFileCount = 20;

/**
 * Writes the working tree, untracked files included, as a git tree and returns its hash. Uses a
 * throwaway index, so the real index and the working tree are left alone.
 *
 * @category Internal
 */
export async function writeWorkingTree(git: RepoGit) {
    const tempDir = await mkdtemp(join(tmpdir(), 'manual-review-index-'));
    try {
        const indexFile = join(tempDir, 'index');
        /** Starting from the real index reuses its file stats, so only changed files get hashed. */
        await copyFile(
            git
                .run([
                    'rev-parse',
                    '--path-format=absolute',
                    '--git-path',
                    'index',
                ])
                .trim(),
            indexFile,
        );
        const tempIndexGit = new RepoGit(git.repoDir, indexFile);
        tempIndexGit.run([
            'add',
            '--all',
            '--',
            '.',
        ]);
        return tempIndexGit
            .run([
                'write-tree',
            ])
            .trim();
    } finally {
        await rm(tempDir, {
            recursive: true,
            force: true,
        });
    }
}

/**
 * Throws unless the working tree, untracked files included, holds exactly the code of `expected` (a
 * commit or tree) and nothing is staged. Staging only moves changes between commits and the working
 * tree, so any difference means a step changed code the reviewer would then read as the PR's.
 *
 * @category Internal
 * @throws ManualReviewError with {@link ManualReviewErrorReason.TreeMismatch}.
 */
export async function assertWorkingTreeMatches({
    git,
    expected,
}: Readonly<{
    git: RepoGit;
    expected: string;
}>) {
    if (git.hasStagedChanges()) {
        throw new ManualReviewError({
            message: `Changes are still staged after staging finished, so this review can't be trusted:\n${git
                .run([
                    'diff',
                    '--cached',
                    '--name-only',
                ])
                .trim()}`,
            reason: ManualReviewErrorReason.TreeMismatch,
        });
    }

    const mismatchedFiles = git.runNulSeparated([
        'diff-tree',
        '-r',
        '--name-only',
        '-z',
        expected,
        await writeWorkingTree(git),
    ]);
    if (mismatchedFiles.length) {
        const listed = mismatchedFiles.slice(0, maxListedFileCount);
        const unlistedCount = mismatchedFiles.length - listed.length;
        throw new ManualReviewError({
            message: [
                `The working tree no longer matches ${expected.slice(0, 12)}, so this review can't be trusted:`,
                ...listed.map((file) => `    ${file}`),
                ...(unlistedCount
                    ? [
                          `    and ${unlistedCount} more`,
                      ]
                    : []),
            ].join('\n'),
            reason: ManualReviewErrorReason.TreeMismatch,
        });
    }
}
