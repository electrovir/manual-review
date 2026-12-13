import {assertWrap} from '@augment-vir/assert';
import {createArray, removeDuplicates, type PartialWithUndefined} from '@augment-vir/common';
import {type RepoGit} from './repo-git.js';

/**
 * Extensions of the JS and TS files that the line-based rules read.
 *
 * @category Internal
 */
export const sourceExtensions: ReadonlyArray<string> = [
    '.ts',
    '.tsx',
    '.mts',
    '.cts',
    '.js',
    '.jsx',
    '.mjs',
    '.cjs',
];

/**
 * One `git diff -U0` hunk, with 0-based line indexes. A start is the index of the first changed
 * line, or for a count of 0, the index the change sits before.
 *
 * @category Internal
 */
export type Hunk = {
    oldStart: number;
    oldCount: number;
    newStart: number;
    newCount: number;
};

/**
 * A changed file's index version (`oldLines`) beside its working-tree version (`newLines`). Each
 * line keeps its trailing `\n`, so joining lines rebuilds the file exactly.
 *
 * @category Internal
 */
export type FileState = {
    path: string;
    mode: string;
    /** The index blob, or `undefined` for an untracked file. */
    blobHash: string | undefined;
    oldLines: string[];
    newLines: string[];
    hunks: Hunk[];
};

/**
 * Same as `text.split('\n')` but keeps each line's `\n` and yields no trailing empty line.
 *
 * @category Internal
 */
export function splitLines(text: string) {
    if (text === '') {
        return [];
    }
    const lines = text.split('\n');
    const withNewlines = lines.map((line, index) => {
        return index < lines.length - 1 ? `${line}\n` : line;
    });
    return withNewlines.at(-1) === '' ? withNewlines.slice(0, -1) : withNewlines;
}

/**
 * Turns `alwaysReview` pathspecs into `:(exclude)` pathspecs to append to a git pathspec list.
 *
 * @category Internal
 */
export function toExcludePathspecs(alwaysReview: ReadonlyArray<string>) {
    return alwaysReview.map((pattern) => `:(exclude)${pattern}`);
}

/**
 * Modified, deleted, and untracked files, sorted, that end in one of `extensions` and aren't
 * excluded. New files already in the index don't count, since every rule runs on a clean index.
 *
 * @category Internal
 */
export function listChangedFiles({
    git,
    extensions = sourceExtensions,
    excludePathspecs,
}: Readonly<{
    git: RepoGit;
    /** Pass an empty array for every file. */
    extensions?: ReadonlyArray<string> | undefined;
    excludePathspecs: ReadonlyArray<string>;
}>) {
    const tracked = git.runNulSeparated([
        'diff',
        '--name-only',
        '--diff-filter=MD',
        '-z',
        '--',
        '.',
        ...excludePathspecs,
    ]);
    const untracked = git.runNulSeparated([
        'ls-files',
        '--others',
        '--exclude-standard',
        '-z',
        '--',
        '.',
        ...excludePathspecs,
    ]);
    return removeDuplicates([
        ...tracked,
        ...untracked,
    ])
        .filter((path) => {
            return !extensions.length || extensions.some((extension) => path.endsWith(extension));
        })
        .toSorted();
}

/**
 * The file's stage-0 index entry, or `undefined` when it isn't tracked or has a merge conflict.
 *
 * @category Internal
 */
export function findIndexEntry(git: RepoGit, path: string) {
    const entries = git.runNulSeparated([
        'ls-files',
        '--stage',
        '-z',
        '--',
        path,
    ]);
    if (entries.length !== 1) {
        return undefined;
    }
    const [
        mode,
        blobHash,
        stage,
    ] = assertWrap.isDefined(entries[0]).split(/\s+/);
    if (!mode || !blobHash || stage !== '0') {
        return undefined;
    }
    return {
        mode,
        blobHash,
    };
}

/**
 * The start of every `git diff` whose output {@link parseHunks} reads.
 *
 * @category Internal
 */
export const zeroContextDiffArgs = [
    'diff',
    '-U0',
    '--no-color',
    '--no-ext-diff',
] as const;

/**
 * Hunks of `git diff -U0` output, with 0-based starts.
 *
 * @category Internal
 */
export function parseHunks(diffOutput: string): Hunk[] {
    return [
        ...diffOutput.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm),
    ].map((match) => {
        const oldCount = match[2] == undefined ? 1 : Number(match[2]);
        const newCount = match[4] == undefined ? 1 : Number(match[4]);
        return {
            oldStart: oldCount === 0 ? Number(match[1]) : Number(match[1]) - 1,
            oldCount,
            newStart: newCount === 0 ? Number(match[3]) : Number(match[3]) - 1,
            newCount,
        };
    });
}

/**
 * Reads a changed file's index and working-tree versions. A deleted file has no new lines, and an
 * untracked file is one hunk of added lines. Returns `undefined` for a path that is neither in the
 * index nor on disk.
 *
 * @category Internal
 */
export function loadFileState(git: RepoGit, path: string): FileState | undefined {
    const entry = findIndexEntry(git, path);
    const newText = git.readFile(path);
    if (newText == undefined && !entry) {
        return undefined;
    }
    const newLines = splitLines(newText || '');
    if (!entry) {
        return {
            path,
            mode: '100644',
            blobHash: undefined,
            oldLines: [],
            newLines,
            hunks: [
                {
                    oldStart: 0,
                    oldCount: 0,
                    newStart: 0,
                    newCount: newLines.length,
                },
            ],
        };
    }
    return {
        path,
        mode: entry.mode,
        blobHash: entry.blobHash,
        oldLines: splitLines(
            git.run([
                'cat-file',
                'blob',
                entry.blobHash,
            ]),
        ),
        newLines,
        hunks: parseHunks(
            git.run([
                ...zeroContextDiffArgs,
                '--',
                path,
            ]),
        ),
    };
}

/**
 * Indexes into `newLines` of every added line.
 *
 * @category Internal
 */
export function getAddedLineIndexes(state: Readonly<{hunks: ReadonlyArray<Hunk>}>) {
    return state.hunks.flatMap((hunk) => {
        return createArray(hunk.newCount, (offset) => hunk.newStart + offset);
    });
}

/**
 * Indexes into `oldLines` of every removed line.
 *
 * @category Internal
 */
export function getRemovedLineIndexes(state: Readonly<{hunks: ReadonlyArray<Hunk>}>) {
    return new Set(
        state.hunks.flatMap((hunk) => {
            return createArray(hunk.oldCount, (offset) => hunk.oldStart + offset);
        }),
    );
}

/**
 * Params for {@link buildTarget}.
 *
 * @category Internal
 */
export type BuildTargetParams = {
    state: Readonly<FileState>;
    /** Indexes into `newLines` of added lines to apply. */
    keepAdded: ReadonlySet<number>;
    /** Indexes into `oldLines` of removed lines to apply. */
    dropRemoved: ReadonlySet<number>;
} & PartialWithUndefined<{
    /** Lines written in place of an added line, whether or not that line is kept. */
    replaceAdded: ReadonlyMap<number, ReadonlyArray<string>>;
    /** Lines written where a dropped removed line was. */
    insertAtRemoved: ReadonlyMap<number, ReadonlyArray<string>>;
}>;

/**
 * The index version of a file with only the chosen added and removed lines applied. Returns
 * `undefined` when the result isn't the expected length, which means the hunks didn't isolate the
 * chosen lines cleanly.
 *
 * @category Internal
 */
export function buildTarget({
    state,
    keepAdded,
    dropRemoved,
    replaceAdded = new Map(),
    insertAtRemoved = new Map(),
}: Readonly<BuildTargetParams>): string[] | undefined {
    function keptOldLines({start, end}: Readonly<{start: number; end: number}>) {
        return state.oldLines
            .slice(start, end)
            .filter((line, offset) => !dropRemoved.has(start + offset));
    }

    const hunkLines = state.hunks.flatMap((hunk, hunkIndex) => {
        const previous = state.hunks[hunkIndex - 1];
        const unchangedStart = previous ? previous.oldStart + previous.oldCount : 0;
        const removedLines = state.oldLines
            .slice(hunk.oldStart, hunk.oldStart + hunk.oldCount)
            .flatMap((line, offset) => {
                const oldIndex = hunk.oldStart + offset;
                return dropRemoved.has(oldIndex) ? insertAtRemoved.get(oldIndex) || [] : [line];
            });
        const addedLines = state.newLines
            .slice(hunk.newStart, hunk.newStart + hunk.newCount)
            .flatMap((line, offset) => {
                const newIndex = hunk.newStart + offset;
                return replaceAdded.get(newIndex) || (keepAdded.has(newIndex) ? [line] : []);
            });
        return [
            ...keptOldLines({
                start: unchangedStart,
                end: hunk.oldStart,
            }),
            ...removedLines,
            ...addedLines,
        ];
    });
    const lastHunk = state.hunks.at(-1);
    const target = [
        ...hunkLines,
        ...keptOldLines({
            start: lastHunk ? lastHunk.oldStart + lastHunk.oldCount : 0,
            end: state.oldLines.length,
        }),
    ];

    const replacedKeptCount = [...replaceAdded.keys()].filter((index) => {
        return keepAdded.has(index);
    }).length;
    const replacementLength = [...replaceAdded.values()].reduce(
        (sum, lines) => sum + lines.length,
        0,
    );
    const insertedLength = [...insertAtRemoved.entries()]
        .filter(([index]) => dropRemoved.has(index))
        .reduce(
            (
                sum,
                [
                    ,
                    lines,
                ],
            ) => sum + lines.length,
            0,
        );
    const expectedLength =
        state.oldLines.length -
        dropRemoved.size +
        keepAdded.size -
        replacedKeptCount +
        replacementLength +
        insertedLength;
    return target.length === expectedLength ? target : undefined;
}
