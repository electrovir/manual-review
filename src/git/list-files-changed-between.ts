import {assertWrap} from '@augment-vir/assert';
import {type SelectFrom} from '@augment-vir/common';
import {type ChangedFile} from 'forge-adapter';
import {type RepoGit} from './repo-git.js';

/** Recursive, so its return type can't be inferred. */
function parseNameStatus(
    entries: ReadonlyArray<string>,
): SelectFrom<ChangedFile, {path: true; previousPath: true}>[] {
    const [
        status,
        firstPath,
        ...rest
    ] = entries;
    if (!status || !firstPath) {
        return [];
    } else if (status.startsWith('R') || status.startsWith('C')) {
        /** A rename or copy lists its old path, then its new one. */
        const [
            path,
            ...afterPaths
        ] = rest;
        return [
            {
                path: assertWrap.isDefined(path),
                previousPath: firstPath,
            },
            ...parseNameStatus(afterPaths),
        ];
    } else {
        return [
            {
                path: firstPath,
                previousPath: undefined,
            },
            ...parseNameStatus(rest),
        ];
    }
}

/**
 * The files changed between two commits, read from git rather than the forge, whose list is capped
 * on big pull requests. A rename carries its old path as `previousPath`.
 *
 * @category Internal
 */
export function listFilesChangedBetween({
    git,
    from,
    to,
}: Readonly<{git: RepoGit; from: string; to: string}>) {
    return parseNameStatus(
        git.runNulSeparated([
            'diff',
            '--name-status',
            '--find-renames',
            '-z',
            from,
            to,
            '--',
        ]),
    );
}
