import {createArray} from '@augment-vir/common';
import {commitTargets} from '../../git/commit-targets.js';
import {buildTarget, type FileState, type Hunk} from '../../git/file-state.js';
import {type RepoGit} from '../../git/repo-git.js';
import {type ReplacedAddedLines} from '../engine/review-note.js';

/**
 * What a move rule decided to keep, drop, or rewrite, by file path. These are the inputs of
 * `buildTarget`. Rules mutate them while they search.
 *
 * @category Internal
 */
export type StagedLines = {
    keepAdded: Map<string, Set<number>>;
    dropRemoved: Map<string, Set<number>>;
    replaceAdded: ReplacedAddedLines;
    insertAtRemoved: Map<string, Map<number, string[]>>;
};

/** @category Internal */
export function createStagedLines(): StagedLines {
    return {
        keepAdded: new Map(),
        dropRemoved: new Map(),
        replaceAdded: new Map(),
        insertAtRemoved: new Map(),
    };
}

/**
 * Adds to a path's set of line indexes. Does nothing for no indexes, so a file with nothing staged
 * never gets a rebuilt target.
 *
 * @category Internal
 */
export function addStagedIndexes(
    map: Map<string, Set<number>>,
    path: string,
    indexes: ReadonlyArray<number>,
) {
    if (!indexes.length) {
        return;
    }
    const existing = map.get(path) || new Set<number>();
    indexes.forEach((index) => existing.add(index));
    map.set(path, existing);
}

/** @category Internal */
export function setStagedLines({
    map,
    path,
    index,
    lines,
}: Readonly<{
    map: Map<string, Map<number, string[]>>;
    path: string;
    index: number;
    lines: string[];
}>) {
    const existing = map.get(path) || new Map<number, string[]>();
    existing.set(index, lines);
    map.set(path, existing);
}

/**
 * Indexes into `newLines` of the hunk's added lines.
 *
 * @category Internal
 */
export function getHunkNewIndexes(hunk: Readonly<Hunk>) {
    return createArray(hunk.newCount, (offset) => hunk.newStart + offset);
}

/**
 * Indexes into `oldLines` of the hunk's removed lines.
 *
 * @category Internal
 */
export function getHunkOldIndexes(hunk: Readonly<Hunk>) {
    return createArray(hunk.oldCount, (offset) => hunk.oldStart + offset);
}

/**
 * The line at `index`, or an empty string past the end, so callers never branch on a missing line.
 *
 * @category Internal
 */
export function getLineAt(lines: ReadonlyArray<string>, index: number) {
    return lines.slice(index, index + 1).join('');
}

/** @category Internal */
export function getIndent(line: string | undefined) {
    return /^\s*/.exec(line || '')?.[0] || '';
}

/**
 * The rule notes for the paths `commitStagedLines` left alone.
 *
 * @category Internal
 */
export function describeLeftAlonePaths(paths: ReadonlyArray<string>) {
    return paths.map((path) => {
        return `${path}: left alone because its diff could not be isolated cleanly or its rebuilt code did not parse.`;
    });
}

/**
 * Rebuilds every touched file from `staged` and commits them as one commit.
 *
 * @category Internal
 * @returns Paths left alone: those whose diff couldn't be isolated cleanly, and those whose rebuilt
 *   code didn't parse.
 */
export function commitStagedLines({
    git,
    states,
    staged,
    message,
}: Readonly<{
    git: RepoGit;
    states: ReadonlyArray<FileState>;
    staged: Readonly<StagedLines>;
    message: string;
}>) {
    const targets = states
        .filter((state) => staged.keepAdded.has(state.path) || staged.dropRemoved.has(state.path))
        .map((state) => {
            return {
                state,
                target: buildTarget({
                    state,
                    keepAdded: staged.keepAdded.get(state.path) || new Set(),
                    dropRemoved: staged.dropRemoved.get(state.path) || new Set(),
                    replaceAdded: staged.replaceAdded.get(state.path),
                    insertAtRemoved: staged.insertAtRemoved.get(state.path),
                }),
            };
        });
    const applicable = targets.flatMap(({state, target}) => {
        return target
            ? [
                  {
                      state,
                      target,
                  },
              ]
            : [];
    });
    const unparseablePaths = applicable.length
        ? commitTargets({
              git,
              targets: applicable,
              message,
          }).unparseablePaths
        : [];
    return [
        ...targets.filter(({target}) => !target).map(({state}) => state.path),
        ...unparseablePaths,
    ];
}
