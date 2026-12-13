import {assertWrap} from '@augment-vir/assert';
import {
    buildTarget,
    getAddedLineIndexes,
    getRemovedLineIndexes,
    listChangedFiles,
    type Hunk,
} from '../../git/file-state.js';
import {type RepoGit} from '../../git/repo-git.js';
import {stageRebuiltFile} from '../../git/stage-rebuilt-file.js';
import {loadTrackedFileStates, type TrackedFileState} from '../../git/tracked-file-states.js';
import {getLineIndexes} from '../engine/declarations.js';
import {parseImports, relatedImportLines} from '../engine/imports.js';
import {RulePhase, type Rule} from '../rule-shapes.js';

const widespreadThreshold = 10;

enum LineDirection {
    Added = 'added',
    Removed = 'removed',
}

/** A line that is the whole of its `-U0` hunk, inserted or deleted alone between unchanged lines. */
const isLoneHunk: Record<LineDirection, (hunk: Readonly<Hunk>) => boolean> = {
    [LineDirection.Added](hunk) {
        return hunk.oldCount === 0 && hunk.newCount === 1;
    },
    [LineDirection.Removed](hunk) {
        return hunk.oldCount === 1 && hunk.newCount === 0;
    },
};

const getLoneLineIndexes: Record<LineDirection, (state: Readonly<TrackedFileState>) => number[]> = {
    [LineDirection.Added](state) {
        return state.hunks
            .filter((hunk) => isLoneHunk[LineDirection.Added](hunk))
            .map((hunk) => hunk.newStart);
    },
    [LineDirection.Removed](state) {
        return state.hunks
            .filter((hunk) => isLoneHunk[LineDirection.Removed](hunk))
            .map((hunk) => hunk.oldStart);
    },
};

const getSideLines: Record<LineDirection, (state: Readonly<TrackedFileState>) => string[]> = {
    [LineDirection.Added](state) {
        return state.newLines;
    },
    [LineDirection.Removed](state) {
        return state.oldLines;
    },
};

const toChange: Record<
    LineDirection,
    (indexes: ReadonlyArray<number>) => {keepAdded: number[]; dropRemoved: number[]}
> = {
    [LineDirection.Added](indexes) {
        return {
            keepAdded: [
                ...indexes,
            ],
            dropRemoved: [],
        };
    },
    [LineDirection.Removed](indexes) {
        return {
            keepAdded: [],
            dropRemoved: [
                ...indexes,
            ],
        };
    },
};

/** Only an added line can need an import, so a removed line names no identifiers. */
const getNeededIdentifiers: Record<LineDirection, (sample: string) => string[]> = {
    [LineDirection.Added](sample) {
        return Array.from(sample.matchAll(/[A-Za-z_$][\w$]*/g), ([identifier]) => identifier);
    },
    [LineDirection.Removed]() {
        return [];
    },
};

const directionVerbs: Record<LineDirection, string> = {
    [LineDirection.Added]: 'Added',
    [LineDirection.Removed]: 'Removed',
};

type Bucket = {
    key: string;
    direction: LineDirection;
    sample: string;
    count: number;
};

/**
 * Not a regex because `/,+$/` backtracks super-linearly on long comma runs. The return type is
 * annotated because the function is recursive.
 */
function dropTrailingCommas(text: string): string {
    return text.endsWith(',') ? dropTrailingCommas(text.slice(0, -1)) : text;
}

function toLineKey(line: string) {
    return dropTrailingCommas(line.replaceAll(/\s+/g, ''));
}

function listImportLineIndexes(lines: ReadonlyArray<string>) {
    return new Set(parseImports(lines).flatMap((statement) => getLineIndexes(statement)));
}

function loadChangedTrackedStates({
    git,
    excludePathspecs,
}: Readonly<{git: RepoGit; excludePathspecs: ReadonlyArray<string>}>) {
    return loadTrackedFileStates({
        git,
        paths: listChangedFiles({
            git,
            excludePathspecs,
        }),
    });
}

/** The lone lines that count toward a bucket and can be staged: those outside import statements. */
function listCountableLoneLineIndexes({
    state,
    direction,
}: Readonly<{state: Readonly<TrackedFileState>; direction: LineDirection}>) {
    const importLineIndexes = listImportLineIndexes(getSideLines[direction](state));
    return getLoneLineIndexes[direction](state).filter((index) => !importLineIndexes.has(index));
}

function collectBuckets(states: ReadonlyArray<Readonly<TrackedFileState>>) {
    const lines = states.flatMap((state) => {
        return [
            LineDirection.Added,
            LineDirection.Removed,
        ].flatMap((direction) => {
            return listCountableLoneLineIndexes({
                state,
                direction,
            }).map((index) => {
                return {
                    direction,
                    line: assertWrap.isDefined(getSideLines[direction](state)[index]),
                };
            });
        });
    });
    return [
        ...Map.groupBy(
            lines.filter(({line}) => /[A-Za-z0-9]/.test(toLineKey(line))),
            ({direction, line}) => `${direction} ${toLineKey(line)}`,
        ).values(),
    ]
        .map((group): Bucket => {
            const first = assertWrap.isDefined(group[0]);
            return {
                key: toLineKey(first.line),
                direction: first.direction,
                sample: dropTrailingCommas(first.line.trim()),
                count: group.length,
            };
        })
        .filter((bucket) => bucket.count > widespreadThreshold)
        .toSorted((left, right) => right.count - left.count);
}

function stageBucket({
    git,
    excludePathspecs,
    bucket,
}: Readonly<{git: RepoGit; excludePathspecs: ReadonlyArray<string>; bucket: Bucket}>) {
    return loadChangedTrackedStates({
        git,
        excludePathspecs,
    }).filter((state) => {
        const matched = toChange[bucket.direction](
            listCountableLoneLineIndexes({
                state,
                direction: bucket.direction,
            }).filter((index) => {
                return (
                    toLineKey(
                        assertWrap.isDefined(getSideLines[bucket.direction](state)[index]),
                    ) === bucket.key
                );
            }),
        );
        if (!matched.keepAdded.length && !matched.dropRemoved.length) {
            return false;
        }
        const related = relatedImportLines({
            state,
            names: getNeededIdentifiers[bucket.direction](bucket.sample),
            added: new Set(getAddedLineIndexes(state)),
            removed: getRemovedLineIndexes(state),
        });
        const target = buildTarget({
            state,
            keepAdded: new Set([
                ...matched.keepAdded,
                ...related.keepAdded,
            ]),
            dropRemoved: new Set([
                ...matched.dropRemoved,
                ...related.dropRemoved,
            ]),
        });
        return stageRebuiltFile({
            git,
            state,
            target: assertWrap.isDefined(target),
        });
    });
}

/**
 * Commits, one commit per line, each line added (or removed) alone in more than a handful of places
 * across the changed tracked files. Lines are compared ignoring whitespace and trailing commas.
 * Lines with no letters or digits (lone braces, comment delimiters) and lines inside import
 * statements don't count, since imports only ride along with the line that needs them.
 *
 * Only a line that is the whole of its `-U0` hunk is staged. The same text inside a larger added or
 * removed block stays for review, because staging it alone would put it in the middle of code that
 * doesn't exist yet in the index. For an added line, the imports added or changed in the same file
 * to import one of its identifiers ride along in the same commit. New files are not considered.
 *
 * @category Util
 */
export const widespreadLinesRule: Rule = {
    name: 'generic/widespread-lines',
    phase: RulePhase.PartialFiles,
    run({git, excludePathspecs}) {
        collectBuckets(
            loadChangedTrackedStates({
                git,
                excludePathspecs,
            }),
        ).forEach((bucket) => {
            const stagedPaths = stageBucket({
                git,
                excludePathspecs,
                bucket,
            }).map((state) => state.path);
            git.run([
                'commit',
                '--quiet',
                '--no-verify',
                '-m',
                `Widespread change: ${bucket.sample}`,
                '-m',
                `${directionVerbs[bucket.direction]} ${bucket.count} times across ${stagedPaths.length} files.`,
            ]);
        });
    },
};
