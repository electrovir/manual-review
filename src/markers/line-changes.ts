// cspell:word quotepath
import {createArray} from '@augment-vir/common';
import {parseHunks, zeroContextDiffArgs, type Hunk} from '../git/file-state.js';
import {type RepoGit} from '../git/repo-git.js';

/**
 * What the working tree changed in one file, relative to a ref.
 *
 * @category Internal
 */
export type FileLineChanges = {
    /**
     * Each added working-tree line (1-based), mapped to the 1-based line of the ref's file that it
     * sits above. In a hunk that replaces lines, that is where the hunk starts, so a marker typed
     * above code a formatter then reflowed still points at that code.
     */
    addedLines: ReadonlyMap<number, number>;
    /** 1-based lines of the ref's file that the working tree no longer has. */
    removedRefLines: ReadonlyArray<number>;
};

function summarizeHunks(hunks: ReadonlyArray<Readonly<Hunk>>): FileLineChanges {
    return {
        addedLines: new Map(
            hunks.flatMap((hunk) => {
                return createArray(
                    hunk.newCount,
                    (
                        offset,
                    ): [
                        number,
                        number,
                    ] => {
                        return [
                            hunk.newStart + 1 + offset,
                            hunk.oldStart + 1,
                        ];
                    },
                );
            }),
        ),
        removedRefLines: hunks.flatMap((hunk) => {
            return createArray(hunk.oldCount, (offset) => hunk.oldStart + 1 + offset);
        }),
    };
}

/**
 * Git args to put before `diff` so the paths in its headers aren't C-quoted, which
 * {@link parseDiffFiles} can't read.
 *
 * @category Internal
 */
export const unquotedPathsArgs = [
    '-c',
    'core.quotepath=false',
] as const;

/**
 * The files of a `git diff` and their hunks. Files with no `+++ b/` header, such as deletions and
 * binary files, are left out.
 *
 * @category Internal
 */
export function parseDiffFiles(diffText: string): {path: string; hunks: Hunk[]}[] {
    return diffText
        .split(/^diff --git /m)
        .slice(1)
        .flatMap((section) => {
            /** Git ends the header of a path with a space in it with a tab. */
            const path = /^\+\+\+ b\/([^\t\n]+)/m.exec(section)?.[1];
            return path
                ? [
                      {
                          path,
                          hunks: parseHunks(section),
                      },
                  ]
                : [];
        });
}

/**
 * Per file, what the working tree added and removed compared with `ref`, tracked and untracked
 * files alike. An untracked file is compared with the file at `ref` that has its path, since a file
 * the review branch doesn't carry shows up untracked.
 *
 * @category Internal
 */
export function readLineChanges({
    git,
    ref,
}: Readonly<{
    git: RepoGit;
    ref: string;
}>): Map<string, FileLineChanges> {
    const tracked = parseDiffFiles(
        git.run([
            ...unquotedPathsArgs,
            ...zeroContextDiffArgs,
            ref,
            '--',
        ]),
    ).map(
        ({
            path,
            hunks,
        }): [
            string,
            FileLineChanges,
        ] => {
            return [
                path,
                summarizeHunks(hunks),
            ];
        },
    );
    const untrackedPaths = git.runNulSeparated([
        'ls-files',
        '--others',
        '--exclude-standard',
        '-z',
    ]);
    /** An empty blob makes the diff treat the whole file as added. */
    const emptyBlob = untrackedPaths.length ? git.writeBlob('') : '';
    const untracked = untrackedPaths.flatMap(
        (
            path,
        ): [
            string,
            FileLineChanges,
        ][] => {
            const hunks = parseHunks(
                git.run([
                    ...zeroContextDiffArgs,
                    git.objectExists(`${ref}:${path}`) ? `${ref}:${path}` : emptyBlob,
                    git
                        .run([
                            'hash-object',
                            '-w',
                            '--',
                            path,
                        ])
                        .trim(),
                ]),
            );
            return hunks.length
                ? [
                      [
                          path,
                          summarizeHunks(hunks),
                      ],
                  ]
                : [];
        },
    );

    return new Map([
        ...tracked,
        ...untracked,
    ]);
}

/**
 * A working-tree file's lines, split on `\n` (a CRLF file's lines keep their `\r`), or an empty
 * list when it doesn't exist.
 *
 * @category Internal
 */
export function readWorkingTreeLines(git: RepoGit, path: string) {
    return git.readFile(path)?.split('\n') ?? [];
}
