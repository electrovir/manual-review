import {type RepoGit} from './repo-git.js';

/**
 * Whether `word` appears as a whole word in any tracked or untracked working-tree file that isn't
 * ignored.
 *
 * @category Internal
 */
export function wordExistsInWorkingTree(git: RepoGit, word: string) {
    return git.isSuccess([
        'grep',
        '-q',
        '-w',
        '--untracked',
        '-e',
        word,
        '--',
        '.',
    ]);
}

/**
 * Whether `word` appears as a whole word in the tree at `ref`, under `paths`. An empty `paths`
 * matches nothing rather than everything.
 *
 * @category Internal
 */
export function wordExistsAt({
    git,
    ref,
    word,
    paths = ['.'],
}: Readonly<{
    git: RepoGit;
    ref: string;
    word: string;
    /** @default ['.'] */
    paths?: ReadonlyArray<string> | undefined;
}>) {
    if (!paths.length) {
        return false;
    }
    return git.isSuccess([
        'grep',
        '-q',
        '-w',
        '-e',
        word,
        ref,
        '--',
        ...paths,
    ]);
}

/**
 * Working-tree files (tracked or untracked, ignored ones excluded) containing `word` as a whole
 * word.
 *
 * @category Internal
 */
export function listFilesMentioning(git: RepoGit, word: string): string[] {
    try {
        return git.runNulSeparated([
            'grep',
            '-l',
            '-I',
            '-z',
            '-w',
            '--untracked',
            '-e',
            word,
            '--',
            '.',
        ]);
    } catch {
        return [];
    }
}
