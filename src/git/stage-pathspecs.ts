import {removeDuplicates} from '@augment-vir/common';
import {type RepoGit} from './repo-git.js';

/**
 * Stages every changed or untracked file matching `pathspecs` whole. Only adds to the index and
 * never touches the working tree.
 *
 * @category Internal
 * @returns The staged paths.
 */
export function stagePathspecs({
    git,
    pathspecs,
    excludePathspecs,
    isTrackedOnly,
}: Readonly<{
    git: RepoGit;
    /** Git pathspecs, where `*` also matches `/`. */
    pathspecs: ReadonlyArray<string>;
    excludePathspecs: ReadonlyArray<string>;
    /** Leaves brand-new files unstaged, so the reviewer still sees them. */
    isTrackedOnly?: boolean | undefined;
}>) {
    if (!pathspecs.length) {
        return [];
    }
    const changed = git.runNulSeparated([
        'diff',
        '--name-only',
        '-z',
        '--',
        ...pathspecs,
        ...excludePathspecs,
    ]);
    const untracked = isTrackedOnly
        ? []
        : git.runNulSeparated([
              'ls-files',
              '--others',
              '--exclude-standard',
              '-z',
              '--',
              ...pathspecs,
              ...excludePathspecs,
          ]);
    const paths = removeDuplicates([
        ...changed,
        ...untracked,
    ]).toSorted();
    if (paths.length) {
        git.run([
            'add',
            '--all',
            '--',
            ...paths,
        ]);
    }
    return paths;
}
