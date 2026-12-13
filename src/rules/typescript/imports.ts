import {
    buildTarget,
    getAddedLineIndexes,
    getRemovedLineIndexes,
    listChangedFiles,
    type FileState,
    type Hunk,
} from '../../git/file-state.js';
import {stageRebuiltFile} from '../../git/stage-rebuilt-file.js';
import {loadTrackedFileStates} from '../../git/tracked-file-states.js';
import {stripComments, tokenizeCode} from '../engine/code-tokens.js';
import {getLineIndexes} from '../engine/declarations.js';
import {parseImports, type ImportStatement} from '../engine/imports.js';
import {isReviewNote} from '../engine/review-note.js';
import {RulePhase, type Rule, type RuleContext} from '../rule-shapes.js';

function isBlank(line: string | undefined) {
    return line?.trim() === '';
}

function getImportLineIndexes(lines: ReadonlyArray<string>) {
    return new Set(parseImports(lines).flatMap((statement) => getLineIndexes(statement)));
}

/**
 * The added and removed line indexes of every hunk whose whole change is import statements. A hunk
 * qualifies only when every line it adds sits inside an import statement of the new file and every
 * line it removes sat inside one of the old file, so an import that arrives inside a larger added
 * block stays with that block. Blank lines ride along on either side.
 *
 * @category Internal
 */
export function getImportOnlyLines({
    state,
    allowRemovedReviewNotes,
}: Readonly<{
    state: Readonly<FileState>;
    /**
     * A removed `// REVIEW NOTE:` line counts as import plumbing: an earlier rule wrote it, so it
     * is not PR content.
     */
    allowRemovedReviewNotes: boolean;
}>) {
    const addedImports = getImportLineIndexes(state.newLines);
    const removedImports = getImportLineIndexes(state.oldLines);
    const qualifying = state.hunks.filter((hunk) => {
        const hunkAdded = getAddedLineIndexes({
            hunks: [hunk],
        });
        const hunkRemoved = getRemovedLineIndexes({
            hunks: [hunk],
        });
        return (
            hunkAdded.every((index) => {
                return addedImports.has(index) || isBlank(state.newLines[index]);
            }) &&
            [...hunkRemoved].every((index) => {
                return (
                    removedImports.has(index) ||
                    isBlank(state.oldLines[index]) ||
                    (allowRemovedReviewNotes && isReviewNote(state.oldLines[index]))
                );
            })
        );
    });
    return {
        keepAdded: new Set(
            getAddedLineIndexes({
                hunks: qualifying,
            }),
        ),
        dropRemoved: getRemovedLineIndexes({
            hunks: qualifying,
        }),
    };
}

function stageImportLines({
    context,
    getLines,
}: Readonly<{
    context: Readonly<RuleContext>;
    getLines: (
        state: Readonly<FileState>,
    ) => Readonly<{keepAdded: ReadonlySet<number>; dropRemoved: ReadonlySet<number>}>;
}>) {
    loadTrackedFileStates({
        git: context.git,
        paths: listChangedFiles({
            git: context.git,
            excludePathspecs: context.excludePathspecs,
        }),
    }).forEach((state) => {
        const {keepAdded, dropRemoved} = getLines(state);
        const target = buildTarget({
            state,
            keepAdded,
            dropRemoved,
        });
        if (keepAdded.size + dropRemoved.size && target) {
            stageRebuiltFile({
                git: context.git,
                state,
                target,
            });
        }
    });
}

/**
 * Stages import-statement changes: added, removed, and rewritten imports, with nothing else. Only
 * the index is written, so the runner's commit turns what this staged into its own commit.
 *
 * Opt-in because an import list is where some reviewers first see what a file started depending on.
 * See `importOnlyFilesRule` for the always-on rule that takes whole files.
 *
 * @category Util
 */
export const importsRule: Rule = {
    name: 'typescript/imports',
    phase: RulePhase.Cleanup,
    commitMessage: 'Commit import changes',
    addsReviewedTrailer: true,
    isOptIn: true,
    run(context) {
        stageImportLines({
            context,
            getLines(state) {
                return getImportOnlyLines({
                    state,
                    allowRemovedReviewNotes: false,
                });
            },
        });
    },
};

const importPartSeparators = [
    '{',
    '}',
    ',',
];

/**
 * The runs of tokens between an import statement's braces and commas, each as JSON so a part reads
 * the same only when its tokens do. A quoted string is one token, so a module specifier or a quoted
 * name counts whole, inner whitespace and commas included.
 */
function getImportParts({text}: Readonly<ImportStatement>) {
    const tokens = tokenizeCode(text);
    const separatorIndexes = tokens.flatMap((token, index) => {
        return importPartSeparators.includes(token) ? [index] : [];
    });
    return [
        -1,
        ...separatorIndexes,
    ]
        .map((separatorIndex, position) => {
            return tokens.slice(separatorIndex + 1, separatorIndexes[position] ?? tokens.length);
        })
        .filter((part) => part.length)
        .map((part) => JSON.stringify(part));
}

/**
 * The import statements with a changed line, each with its parts in order and sorted. A statement
 * with a comment is left out: the tokens of a comment would be compared as if they were code, so an
 * edited comment could pass as a reorder.
 */
function getChangedImports({
    lines,
    changed,
}: Readonly<{lines: ReadonlyArray<string>; changed: ReadonlySet<number>}>) {
    return parseImports(lines)
        .filter((statement) => {
            return (
                stripComments(statement.text) === statement.text &&
                getLineIndexes(statement).some((index) => changed.has(index))
            );
        })
        .map((statement) => {
            const parts = getImportParts(statement);
            return {
                statement,
                inOrder: parts.join('\n'),
                sorted: parts.toSorted().join('\n'),
            };
        });
}

/**
 * Whether every hunk that changes a line of either statement changes only lines of both, so the new
 * statement sits where the old one did. A statement that moved is removed by one hunk and added by
 * another, and moving it past another import changes the order the modules are evaluated in.
 */
function isChangedInPlace({
    hunks,
    oldStatement,
    newStatement,
}: Readonly<{
    hunks: ReadonlyArray<Readonly<Hunk>>;
    oldStatement: Readonly<ImportStatement>;
    newStatement: Readonly<ImportStatement>;
}>) {
    return hunks.every((hunk) => {
        const oldEnd = hunk.oldStart + hunk.oldCount;
        const newEnd = hunk.newStart + hunk.newCount;
        const touchesEither =
            (hunk.oldStart < oldStatement.end && oldEnd > oldStatement.start) ||
            (hunk.newStart < newStatement.end && newEnd > newStatement.start);
        return (
            !touchesEither ||
            (hunk.oldStart >= oldStatement.start &&
                oldEnd <= oldStatement.end &&
                hunk.newStart >= newStatement.start &&
                newEnd <= newStatement.end)
        );
    });
}

/**
 * The changed lines of every import statement that has the same parts as before in another order. A
 * statement whose parts kept their order is left to the whitespace-only rule.
 */
function getReorderedImportLines(state: Readonly<FileState>) {
    const added = new Set(getAddedLineIndexes(state));
    const removed = getRemovedLineIndexes(state);
    const newImports = getChangedImports({
        lines: state.newLines,
        changed: added,
    });
    const pairs = getChangedImports({
        lines: state.oldLines,
        changed: removed,
    }).flatMap((oldImport) => {
        const newImport = newImports.find((candidate) => {
            return (
                candidate.sorted === oldImport.sorted &&
                candidate.inOrder !== oldImport.inOrder &&
                isChangedInPlace({
                    hunks: state.hunks,
                    oldStatement: oldImport.statement,
                    newStatement: candidate.statement,
                })
            );
        });
        return newImport
            ? [
                  {
                      oldStatement: oldImport.statement,
                      newStatement: newImport.statement,
                  },
              ]
            : [];
    });
    return {
        keepAdded: new Set(
            pairs.flatMap((pair) => {
                return getLineIndexes(pair.newStatement).filter((index) => added.has(index));
            }),
        ),
        dropRemoved: new Set(
            pairs.flatMap((pair) => {
                return getLineIndexes(pair.oldStatement).filter((index) => removed.has(index));
            }),
        ),
    };
}

/**
 * Stages import statements that name the same things from the same module in another order, such as
 * a specifier that moved within its braces. Unlike `importsRule`, this is always on: a reordered
 * import adds no dependency for the reviewer to see.
 *
 * @category Util
 */
export const reorderedImportsRule: Rule = {
    name: 'typescript/reordered-imports',
    phase: RulePhase.Cleanup,
    commitMessage: 'Commit reordered imports',
    addsReviewedTrailer: true,
    run(context) {
        stageImportLines({
            context,
            getLines: getReorderedImportLines,
        });
    },
};
