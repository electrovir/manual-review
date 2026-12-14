import {assertWrap} from '@augment-vir/assert';
import {createArray, removeDuplicates, type SelectFrom} from '@augment-vir/common';
import {
    getAddedLineIndexes,
    getRemovedLineIndexes,
    listChangedFiles,
    loadFileState,
    type FileState,
    type Hunk,
} from '../../git/file-state.js';
import {type RepoGit} from '../../git/repo-git.js';
import {getBracketDelta} from '../engine/code-scanning.js';
import {
    dropTrailingCommas,
    findClosingBracket,
    flattenCode,
    splitTopLevel,
    squashCode,
    stripComments,
    tokenizeCode,
} from '../engine/code-tokens.js';
import {
    declarationPattern,
    getLineIndexes,
    isWordMentioned,
    parseDeclarations,
    toComparableDeclaration,
    type Declaration,
} from '../engine/declarations.js';
import {
    HelperParamStyle,
    countNameReads,
    findBodyReplacementArguments,
    findCallbackSpan,
    findFunctionBodyLineRange,
    inlineReferences,
    parseCall,
    parseConstInitializer,
    parseHelper,
    parseLocalConst,
    parseRemovedLocalConst,
    parseRemovedLocalFunction,
    replaceArgumentsWithParams,
    substituteArguments,
    toReturnLine,
} from '../engine/extracted-helper.js';
import {
    buildHoistedConstLines,
    buildReplacementLine,
    findAddedConstSpans,
    findUseSite,
    isEvaluationSensitive,
    isHoistedPastDeclaration,
    isNameDeclared,
} from '../engine/hoisted-const.js';
import {
    getImportedNames,
    getOrphanedImportLines,
    parseImports,
    relatedImportLines,
} from '../engine/imports.js';
import {
    addNoteAbove,
    buildUsesPhrase,
    countUsages,
    getDeclarationKind,
    pluralize,
} from '../engine/review-note.js';
import {RulePhase, type Rule, type RuleContext} from '../rule-shapes.js';
import {
    addStagedIndexes,
    commitStagedLines,
    createStagedLines,
    describeLeftAlonePaths,
    getHunkNewIndexes,
    getHunkOldIndexes,
    getIndent,
    getLineAt,
    setStagedLines,
    type StagedLines,
} from './staged-lines.js';

const exactRatio = 0.97;
const importAssistedRatio = 0.9;
const renamedMoveRatio = 0.5;
const renamedMoveMargin = 0.1;
const hoistEditedRatio = 0.9;
const factoryBodyRatio = 0.8;
const extractionMinimumSharedLines = 5;
const extractionMinimumSharedFraction = 0.5;
const removedLocalMinimumLines = 3;

const literalConstPattern =
    // eslint-disable-next-line sonarjs/regex-complexity, sonarjs/super-linear-regex -- one short declaration line
    /^export\s+const\s+([A-Za-z_$][\w$]*)(?::\s*[^=]+)?\s*=\s*('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?|true|false)\s*;\s*$/;

type DeclarationEntry = {
    state: FileState;
    declaration: Declaration;
};

/**
 * The result of staging, for tests: one line per move, and declarations only reported.
 *
 * @category Internal
 */
export type MovedDeclarationsResult = {
    report: string[];
    likelyExtractions: string[];
    /**
     * Paths left uncommitted because their diff couldn't be isolated or their rebuilt code didn't
     * parse.
     */
    leftAlonePaths: string[];
};

type Staging = StagedLines & {
    report: string[];
};

type PassContext = {
    git: RepoGit;
    states: ReadonlyArray<FileState>;
    added: ReadonlyArray<DeclarationEntry>;
    staging: Staging;
};

function getCaptureOne(match: Readonly<RegExpMatchArray>) {
    return match.slice(1, 2).join('');
}

function getNewText(state: Readonly<FileState>, hunk: Readonly<Hunk>) {
    return state.newLines.slice(hunk.newStart, hunk.newStart + hunk.newCount).join('');
}

function getOldText(state: Readonly<FileState>, hunk: Readonly<Hunk>) {
    return state.oldLines.slice(hunk.oldStart, hunk.oldStart + hunk.oldCount).join('');
}

/** Replaces the declaration's lines: the first becomes `lines`, the rest become nothing. */
function replaceDeclarationLines({
    staging,
    state,
    declaration,
    lines,
}: Readonly<{
    staging: Staging;
    state: Readonly<FileState>;
    declaration: Readonly<Declaration>;
    lines: ReadonlyArray<string>;
}>) {
    const perFile = staging.replaceAdded.get(state.path) || new Map<number, string[]>();
    getLineIndexes(declaration).forEach((index, offset) => {
        perFile.set(index, offset === 0 ? [...lines] : []);
    });
    staging.replaceAdded.set(state.path, perFile);
}

/** `path:index` keys of every added line kept so far, as of this call. */
function getClaimedAdded(staging: Readonly<Staging>) {
    return new Set(
        [...staging.keepAdded.entries()].flatMap(
            ([
                path,
                indexes,
            ]) => {
                return [...indexes].map((index) => `${path}:${index}`);
            },
        ),
    );
}

function getUnclaimedDeclarations(context: Readonly<PassContext>) {
    const claimed = getClaimedAdded(context.staging);
    return context.added.filter(
        ({state, declaration}) => !claimed.has(`${state.path}:${declaration.start}`),
    );
}

/** Keeps the import changes for `names` in `state` that the PR made. */
function stageRelatedImports({
    staging,
    state,
    names,
}: Readonly<{staging: Staging; state: Readonly<FileState>; names: ReadonlyArray<string>}>) {
    const imports = relatedImportLines({
        state,
        names,
        added: new Set(getAddedLineIndexes(state)),
        removed: getRemovedLineIndexes(state),
    });
    addStagedIndexes(staging.keepAdded, state.path, imports.keepAdded);
    addStagedIndexes(staging.dropRemoved, state.path, imports.dropRemoved);
}

function stageDeclarationImports({
    staging,
    state,
    declaration,
    text = state.newLines.slice(declaration.start, declaration.end).join(''),
}: Readonly<{
    staging: Staging;
    state: Readonly<FileState>;
    declaration: Readonly<Declaration>;
    text?: string | undefined;
}>) {
    const identifiers = new Set(tokenizeCode(text));
    const addedHere = new Set(getAddedLineIndexes(state));
    parseImports(state.newLines)
        .filter((statement) => getLineIndexes(statement).every((index) => addedHere.has(index)))
        .filter((statement) => getImportedNames(statement).some((name) => identifiers.has(name)))
        .forEach((statement) => {
            return addStagedIndexes(staging.keepAdded, state.path, getLineIndexes(statement));
        });
}

function stageReplacedHunk({
    staging,
    state,
    hunk,
    name,
}: Readonly<{staging: Staging; state: Readonly<FileState>; hunk: Hunk; name: string}>) {
    addStagedIndexes(staging.dropRemoved, state.path, getHunkOldIndexes(hunk));
    addStagedIndexes(staging.keepAdded, state.path, getHunkNewIndexes(hunk));
    stageRelatedImports({
        staging,
        state,
        names: [name],
    });
}

function getCodeLine(state: Readonly<FileState>, declaration: Readonly<Declaration>) {
    return state.newLines
        .slice(declaration.start, declaration.end)
        .filter((line) => declarationPattern.test(line))
        .slice(0, 1)
        .join('');
}

function renameWord({
    lines,
    from,
    to,
}: Readonly<{lines: ReadonlyArray<string>; from: string; to: string}>) {
    const escaped = from.replaceAll('$', String.raw`\$`);
    const pattern = new RegExp(String.raw`(?<![\w$])${escaped}(?![\w$])`);
    return lines.map((line) => line.split(pattern).join(to));
}

function getNumberAt(numbers: ReadonlyArray<number>, index: number) {
    return Math.max(0, ...numbers.slice(index, index + 1));
}

/** Dice coefficient over the longest common subsequence of the characters. 1 means identical. */
function scoreSimilarity({left, right}: Readonly<{left: string; right: string}>) {
    if (left === right) {
        return 1;
    }
    const rightChars = right.split('');
    const lastRow = left.split('').reduce(
        (previous, leftChar) => {
            const current = [0];
            rightChars.forEach((rightChar, rightIndex) => {
                current[rightIndex + 1] =
                    leftChar === rightChar
                        ? getNumberAt(previous, rightIndex) + 1
                        : Math.max(
                              getNumberAt(previous, rightIndex + 1),
                              getNumberAt(current, rightIndex),
                          );
            });
            return current;
        },
        createArray(right.length + 1, () => 0),
    );
    return (2 * getNumberAt(lastRow, right.length)) / (left.length + right.length);
}

/** The literal an `export const name = <literal>;` declaration holds, if it is that simple. */
function getExtractedLiteral(lines: ReadonlyArray<string>, declaration: Readonly<Declaration>) {
    const code = lines
        .slice(declaration.start, declaration.end)
        .filter((line) => !/^\s*(\/\*\*|\*|\/\/)/.test(line))
        .join('')
        .trim();
    const match = literalConstPattern.exec(code);
    return match && match[1] === declaration.name ? match[2] : undefined;
}

/**
 * Use sites where a removed line containing `literal` became the same line with `name` in its
 * place: pairs of (removed index, added index) inside one hunk.
 */
function findLiteralReplacements({
    state,
    literal,
    name,
}: Readonly<{state: Readonly<FileState>; literal: string; name: string}>) {
    const removed: number[] = [];
    const added: number[] = [];
    state.hunks.forEach((hunk) => {
        const newIndexes = getHunkNewIndexes(hunk);
        getHunkOldIndexes(hunk)
            .filter((index) => getLineAt(state.oldLines, index).includes(literal))
            .forEach((oldIndex) => {
                const expected = toComparableDeclaration([
                    getLineAt(state.oldLines, oldIndex).split(literal).join(name),
                ]);
                const newIndex = newIndexes.find((index) => {
                    return (
                        !added.includes(index) &&
                        toComparableDeclaration([getLineAt(state.newLines, index)]) === expected
                    );
                });
                if (newIndex != undefined) {
                    removed.push(oldIndex);
                    added.push(newIndex);
                }
            });
    });
    return {
        removed,
        added,
    };
}

function getMeaningfulLineKeys(lines: ReadonlyArray<string>, declaration: Readonly<Declaration>) {
    return lines
        .slice(declaration.start, declaration.end)
        .map((line) => toComparableDeclaration([line]))
        .filter((key) => /[A-Za-z0-9]/.test(key));
}

/**
 * A declaration that looks carved out of another one and edited along the way: most of its lines
 * used to live inside a declaration that shrank, and are no longer in that declaration's new body.
 * Reported for the human reviewer, never committed, because the edits are real changes.
 */
function describeLikelyExtraction(
    candidate: Readonly<DeclarationEntry>,
    states: ReadonlyArray<FileState>,
) {
    const bodyKeys = getMeaningfulLineKeys(candidate.state.newLines, candidate.declaration);
    if (bodyKeys.length < extractionMinimumSharedLines) {
        return undefined;
    }
    const sources = states.flatMap((state) => {
        const newByName = new Map(
            parseDeclarations(state.newLines).map((declaration) => {
                return [
                    declaration.name,
                    declaration,
                ];
            }),
        );
        return parseDeclarations(state.oldLines)
            .filter((old) => old.name !== candidate.declaration.name)
            .map((old) => {
                const remaining = newByName.get(old.name);
                const oldKeys = new Set(getMeaningfulLineKeys(state.oldLines, old));
                const remainingKeys = new Set(
                    remaining ? getMeaningfulLineKeys(state.newLines, remaining) : [],
                );
                const shared = bodyKeys.filter(
                    (key) => oldKeys.has(key) && !remainingKeys.has(key),
                );
                return {
                    state,
                    old,
                    shared: shared.length,
                };
            });
    });
    const best = sources.toSorted((left, right) => right.shared - left.shared)[0];
    if (
        !best ||
        best.shared < extractionMinimumSharedLines ||
        best.shared / bodyKeys.length < extractionMinimumSharedFraction
    ) {
        return undefined;
    }
    return `${candidate.declaration.name} (${candidate.state.path}) looks extracted from ${best.old.name} (${best.state.path}): ${best.shared} of ${bodyKeys.length} lines shared, ${bodyKeys.length - best.shared} changed`;
}

/**
 * The old declaration's lines verbatim, except that the `export` keyword follows the new
 * declaration, since the imports committed alongside need it.
 */
function exportLike({
    oldLines,
    newLines,
}: Readonly<{oldLines: ReadonlyArray<string>; newLines: ReadonlyArray<string>}>) {
    const declarationOffset = oldLines.findIndex((line) => declarationPattern.test(line));
    const shouldExport = /^export\s/.test(
        newLines
            .filter((line) => declarationPattern.test(line))
            .slice(0, 1)
            .join(''),
    );
    return oldLines.map((line, index) => {
        if (index !== declarationOffset) {
            return line;
        }
        return line.replace(/^(export\s+)?/, shouldExport ? 'export ' : '');
    });
}

function isDeclarationClaimed({
    map,
    state,
    index,
}: Readonly<{map: Map<string, Set<number>>; state: Readonly<FileState>; index: number}>) {
    return map.get(state.path)?.has(index) ?? false;
}

function stageDeclarationMatchesByName({
    context,
    removed,
    usedRemoved,
}: Readonly<{
    context: Readonly<PassContext>;
    removed: ReadonlyArray<DeclarationEntry>;
    usedRemoved: Set<string>;
}>) {
    const {git, states, added, staging} = context;
    added.forEach(({state: newState, declaration: newDeclaration}) => {
        const best = removed
            .filter(({state: oldState, declaration: oldDeclaration}) => {
                return (
                    oldDeclaration.name === newDeclaration.name &&
                    oldState.path !== newState.path &&
                    !usedRemoved.has(`${oldState.path}:${oldDeclaration.start}`)
                );
            })
            .map((candidate) => {
                return {
                    ...candidate,
                    ratio: scoreSimilarity({
                        left: candidate.declaration.normalized,
                        right: newDeclaration.normalized,
                    }),
                };
            })
            .toSorted((left, right) => right.ratio - left.ratio)[0];
        if (!best) {
            return;
        }
        const related = states.map((state) => {
            return {
                state,
                lines: relatedImportLines({
                    state,
                    names: [newDeclaration.name],
                    added: new Set(getAddedLineIndexes(state)),
                    removed: getRemovedLineIndexes(state),
                }),
            };
        });
        const hasImport = related.some(({lines}) => lines.keepAdded.length > 0);
        if (best.ratio < exactRatio && !(hasImport && best.ratio >= importAssistedRatio)) {
            return;
        }
        usedRemoved.add(`${best.state.path}:${best.declaration.start}`);
        addStagedIndexes(staging.keepAdded, newState.path, getLineIndexes(newDeclaration));
        addStagedIndexes(staging.dropRemoved, best.state.path, getLineIndexes(best.declaration));
        const oldLines = best.state.oldLines.slice(best.declaration.start, best.declaration.end);
        const newLines = newState.newLines.slice(newDeclaration.start, newDeclaration.end);
        const isExactCopy = oldLines.join('') === newLines.join('');
        if (!isExactCopy) {
            replaceDeclarationLines({
                staging,
                state: newState,
                declaration: newDeclaration,
                lines: exportLike({
                    oldLines,
                    newLines,
                }),
            });
        }
        addNoteAbove({
            replaceAdded: staging.replaceAdded,
            state: newState,
            index: newDeclaration.start,
            text: `${newDeclaration.name} was moved from ${best.state.path}. ${buildUsesPhrase(
                countUsages({
                    git,
                    name: newDeclaration.name,
                }),
                getDeclarationKind(getCodeLine(newState, newDeclaration)),
            )}`,
        });
        related.forEach(({state, lines}) => {
            addStagedIndexes(staging.keepAdded, state.path, lines.keepAdded);
            addStagedIndexes(staging.dropRemoved, state.path, lines.dropRemoved);
        });
        staging.report.push(
            `${newDeclaration.name}: ${best.state.path} -> ${newState.path} (similarity ${best.ratio.toFixed(2)}${hasImport ? ', import added' : ''}${isExactCopy ? '' : '; committed as an exact copy of the old code, edits left for review'})`,
        );
    });
}

function stageRenamedMoves({
    context,
    removed,
    usedRemoved,
}: Readonly<{
    context: Readonly<PassContext>;
    removed: ReadonlyArray<DeclarationEntry>;
    usedRemoved: Set<string>;
}>) {
    const {added, staging} = context;
    added
        .filter(({state, declaration}) => {
            return !isDeclarationClaimed({
                map: staging.keepAdded,
                state,
                index: declaration.start,
            });
        })
        .forEach(({state: newState, declaration: newDeclaration}) => {
            const [
                best,
                second,
            ] = removed
                .filter(({state: oldState, declaration: oldDeclaration}) => {
                    return (
                        oldDeclaration.name !== newDeclaration.name &&
                        oldState.path !== newState.path &&
                        !usedRemoved.has(`${oldState.path}:${oldDeclaration.start}`)
                    );
                })
                .flatMap((candidate) => {
                    const isOldFileSwitched =
                        isWordMentioned(candidate.state.newLines, newDeclaration.name) &&
                        !isWordMentioned(candidate.state.newLines, candidate.declaration.name);
                    const minimumRatio = isOldFileSwitched ? renamedMoveRatio : exactRatio;
                    const left = toComparableDeclaration(
                        renameWord({
                            lines: candidate.state.oldLines.slice(
                                candidate.declaration.start,
                                candidate.declaration.end,
                            ),
                            from: candidate.declaration.name,
                            to: newDeclaration.name,
                        }),
                    );
                    const right = newDeclaration.normalized;
                    /**
                     * The similarity can't exceed this, so a pair under the minimum skips the
                     * quadratic scoring.
                     */
                    const ratioUpperBound =
                        (2 * Math.min(left.length, right.length)) / (left.length + right.length);
                    if (ratioUpperBound < minimumRatio) {
                        return [];
                    }
                    const ratio = scoreSimilarity({
                        left,
                        right,
                    });
                    return ratio >= minimumRatio
                        ? [
                              {
                                  ...candidate,
                                  ratio,
                              },
                          ]
                        : [];
                })
                .toSorted((left, right) => right.ratio - left.ratio);
            if (!best || (second && best.ratio - second.ratio < renamedMoveMargin)) {
                return;
            }
            usedRemoved.add(`${best.state.path}:${best.declaration.start}`);
            addStagedIndexes(staging.keepAdded, newState.path, getLineIndexes(newDeclaration));
            addStagedIndexes(
                staging.dropRemoved,
                best.state.path,
                getLineIndexes(best.declaration),
            );
            replaceDeclarationLines({
                staging,
                state: newState,
                declaration: newDeclaration,
                lines: exportLike({
                    oldLines: best.state.oldLines.slice(
                        best.declaration.start,
                        best.declaration.end,
                    ),
                    newLines: newState.newLines.slice(newDeclaration.start, newDeclaration.end),
                }),
            });
            addNoteAbove({
                replaceAdded: staging.replaceAdded,
                state: newState,
                index: newDeclaration.start,
                text: `${best.declaration.name} was moved from ${best.state.path}. Its rename is a later change.`,
            });
            staging.report.push(
                `${best.declaration.name} -> ${newDeclaration.name}: ${best.state.path} -> ${newState.path} (renamed, similarity ${best.ratio.toFixed(2)}; committed under its old name as an exact copy of the old code, rename and edits left for review)`,
            );
        });
}

function stageExtractedLiterals(context: Readonly<PassContext>) {
    const {git, states, staging} = context;
    getUnclaimedDeclarations(context).forEach(({state: newState, declaration}) => {
        const literal = getExtractedLiteral(newState.newLines, declaration);
        if (!literal) {
            return;
        }
        const useSites = states
            .filter((state) => state.path !== newState.path)
            .map((state) => {
                return {
                    state,
                    pairs: findLiteralReplacements({
                        state,
                        literal,
                        name: declaration.name,
                    }),
                };
            })
            .filter(({pairs}) => pairs.removed.length > 0);
        if (!useSites.length) {
            return;
        }
        addStagedIndexes(staging.keepAdded, newState.path, getLineIndexes(declaration));
        useSites.forEach(({state, pairs}) => {
            addStagedIndexes(staging.dropRemoved, state.path, pairs.removed);
            addStagedIndexes(staging.keepAdded, state.path, pairs.added);
            stageRelatedImports({
                staging,
                state,
                names: [declaration.name],
            });
        });
        const useCount = useSites.reduce((sum, {pairs}) => sum + pairs.removed.length, 0);
        const paths = useSites.map(({state}) => state.path).join(', ');
        addNoteAbove({
            replaceAdded: staging.replaceAdded,
            state: newState,
            index: declaration.start,
            text: `${buildUsesPhrase(
                countUsages({
                    git,
                    name: declaration.name,
                }),
                'const',
            )} Extracted from ${paths}.`,
        });
        staging.report.push(
            `${declaration.name}: extracted ${literal} into ${newState.path} (${pluralize(useCount, 'use site')} in ${paths})`,
        );
    });
}

/**
 * Stages a new declaration together with every changed hunk that `isReplacedHunk` says it replaced.
 * Does nothing when no hunk qualifies.
 */
function stageDeclarationReplacements({
    context,
    entry,
    noteKind,
    isReplacedHunk,
    describeReport,
}: Readonly<{
    context: Readonly<PassContext>;
    entry: Readonly<DeclarationEntry>;
    noteKind: string;
    isReplacedHunk: (state: Readonly<FileState>, hunk: Readonly<Hunk>) => boolean;
    describeReport: (params: Readonly<{count: number; files: string}>) => string;
}>) {
    const {git, states, staging} = context;
    const {state: declarationState, declaration} = entry;
    const replacedHunks = states.flatMap((state) => {
        return state.hunks
            .filter((hunk) => hunk.oldCount > 0 && hunk.newCount > 0)
            .filter((hunk) => isReplacedHunk(state, hunk))
            .map((hunk) => {
                return {
                    state,
                    hunk,
                };
            });
    });
    if (!replacedHunks.length) {
        return;
    }
    addStagedIndexes(staging.keepAdded, declarationState.path, getLineIndexes(declaration));
    stageDeclarationImports({
        staging,
        state: declarationState,
        declaration,
    });
    replacedHunks.forEach(({state, hunk}) => {
        return stageReplacedHunk({
            staging,
            state,
            hunk,
            name: declaration.name,
        });
    });
    const files = removeDuplicates(replacedHunks.map(({state}) => state.path)).join(', ');
    addNoteAbove({
        replaceAdded: staging.replaceAdded,
        state: declarationState,
        index: declaration.start,
        text: `${buildUsesPhrase(
            countUsages({
                git,
                name: declaration.name,
            }),
            noteKind,
        )} Extracted from ${files}.`,
    });
    staging.report.push(
        describeReport({
            count: replacedHunks.length,
            files,
        }),
    );
}

function stageExtractedExpressions(context: Readonly<PassContext>) {
    getUnclaimedDeclarations(context).forEach((entry) => {
        const {state: constState, declaration} = entry;
        const initializer = parseConstInitializer({
            declarationText: constState.newLines.slice(declaration.start, declaration.end).join(''),
            name: declaration.name,
        });
        if (!initializer) {
            return;
        }
        stageDeclarationReplacements({
            context,
            entry,
            noteKind: 'const',
            isReplacedHunk(state, hunk) {
                const inlined = inlineReferences({
                    text: getNewText(state, hunk),
                    name: declaration.name,
                    replacement: initializer,
                });
                return inlined != undefined && inlined === squashCode(getOldText(state, hunk));
            },
            describeReport({count, files}) {
                return `${declaration.name}: extracted expression into ${constState.path}, inlined at ${pluralize(count, 'site')} in ${files}`;
            },
        });
    });
}

function stageExtractedHelpers(context: Readonly<PassContext>) {
    getUnclaimedDeclarations(context).forEach((entry) => {
        const {state: helperState, declaration} = entry;
        const helper = parseHelper(
            helperState.newLines.slice(declaration.start, declaration.end).join(''),
        );
        if (!helper || helper.name !== declaration.name) {
            return;
        }
        stageDeclarationReplacements({
            context,
            entry,
            noteKind: 'function',
            isReplacedHunk(state, hunk) {
                return (
                    findBodyReplacementArguments({
                        removedText: getOldText(state, hunk),
                        addedText: getNewText(state, hunk),
                        helper,
                    }) != undefined
                );
            },
            describeReport({count, files}) {
                return `${helper.name}: extracted into ${helperState.path}, replaces ${pluralize(count, 'block')} in ${files}`;
            },
        });
    });
}

/** The lines moved from `oldIndent` to `newIndent`, with the call's arguments replaced by params. */
function rebaseBodyLines({
    lines,
    oldIndent,
    newIndent,
    args,
}: Readonly<{
    lines: ReadonlyArray<string>;
    oldIndent: string;
    newIndent: string;
    args: ReadonlyMap<string, string>;
}>) {
    return lines.map((line) => {
        return replaceArgumentsWithParams(
            line.startsWith(oldIndent) ? `${newIndent}${line.slice(oldIndent.length)}` : line,
            args,
        );
    });
}

function stageExtractedLocalFunctions(context: Readonly<PassContext>) {
    const {git, states, staging} = context;
    const removedLocalFunctions = states.flatMap((state) => {
        return state.hunks
            .filter((hunk) => hunk.newCount === 0 && hunk.oldCount >= removedLocalMinimumLines)
            .flatMap((hunk) => {
                const local = parseRemovedLocalFunction(
                    state.oldLines.slice(hunk.oldStart, hunk.oldStart + hunk.oldCount),
                );
                return local
                    ? [
                          {
                              state,
                              hunk,
                              ...local,
                          },
                      ]
                    : [];
            });
    });
    getUnclaimedDeclarations(context).forEach(({state: helperState, declaration}) => {
        const helperLines = helperState.newLines.slice(declaration.start, declaration.end);
        const helper = parseHelper(helperLines.join(''));
        const bodyRange = findFunctionBodyLineRange(helperLines);
        if (!helper || helper.name !== declaration.name || !bodyRange) {
            return;
        }
        const matches = removedLocalFunctions.flatMap((local) => {
            return local.state.hunks
                .filter((hunk) => hunk.oldCount > 0 && hunk.newCount > 0)
                .flatMap((hunk) => {
                    const addedTokens = tokenizeCode(stripComments(getNewText(local.state, hunk)));
                    const span = findCallbackSpan(addedTokens, helper.name);
                    if (!span) {
                        return [];
                    }
                    const args = parseCall({
                        callText: addedTokens.slice(span.callStart, span.callEnd + 1).join(' '),
                        helper,
                    });
                    if (!args) {
                        return [];
                    }
                    const removedTokens = tokenizeCode(
                        stripComments(getOldText(local.state, hunk)),
                    );
                    const rewired = removedTokens
                        .flatMap((token, index) => {
                            return token === local.name &&
                                removedTokens[index - 1] !== '.' &&
                                removedTokens[index + 1] !== '('
                                ? addedTokens.slice(span.start, span.end + 1)
                                : [token];
                        })
                        .join('');
                    return rewired === addedTokens.join('')
                        ? [
                              {
                                  local,
                                  hunk,
                                  args,
                              },
                          ]
                        : [];
                });
        });
        const match = matches[0];
        if (!match || matches.length !== 1) {
            return;
        }
        const oldIndent = getIndent(match.local.bodyLines[0]);
        const newIndent = `${getIndent(helperLines[bodyRange.open])}    `;
        const synthesizedBody = rebaseBodyLines({
            lines: match.local.bodyLines,
            oldIndent,
            newIndent,
            args: match.args,
        });
        const roundTrip = squashCode(
            substituteArguments(
                {
                    ...helper,
                    body: synthesizedBody.join(''),
                },
                match.args,
            ),
        );
        if (roundTrip !== squashCode(match.local.bodyLines.join(''))) {
            return;
        }
        const synthesized = [
            ...helperLines.slice(0, bodyRange.open + 1),
            ...synthesizedBody,
            ...helperLines.slice(bodyRange.close),
        ];
        addStagedIndexes(staging.keepAdded, helperState.path, getLineIndexes(declaration));
        replaceDeclarationLines({
            staging,
            state: helperState,
            declaration,
            lines: synthesized,
        });
        addNoteAbove({
            replaceAdded: staging.replaceAdded,
            state: helperState,
            index: declaration.start,
            text: `${buildUsesPhrase(
                countUsages({
                    git,
                    name: helper.name,
                }),
                'function',
            )} Extracted from local ${match.local.name} in ${match.local.state.path}.`,
        });
        stageDeclarationImports({
            staging,
            state: helperState,
            declaration,
            text: synthesized.join(''),
        });
        addStagedIndexes(
            staging.dropRemoved,
            match.local.state.path,
            getHunkOldIndexes(match.local.hunk),
        );
        stageReplacedHunk({
            staging,
            state: match.local.state,
            hunk: match.hunk,
            name: helper.name,
        });
        const isUnchanged =
            squashCode(helperLines.slice(bodyRange.open + 1, bodyRange.close).join('')) ===
            squashCode(synthesizedBody.join(''));
        staging.report.push(
            `${helper.name}: extracted from local ${match.local.name} in ${match.local.state.path} into ${helperState.path}${isUnchanged ? '' : '; committed with the old body, helper edits left for review'}`,
        );
    });
}

function stageExtractedFactories(context: Readonly<PassContext>) {
    const {git, states, staging} = context;
    const removedLocalConsts = states.flatMap((state) => {
        return state.hunks
            .filter((hunk) => hunk.newCount === 0 && hunk.oldCount >= removedLocalMinimumLines)
            .filter((hunk) => !staging.dropRemoved.get(state.path)?.has(hunk.oldStart))
            .flatMap((hunk) => {
                const local = parseRemovedLocalConst(
                    state.oldLines.slice(hunk.oldStart, hunk.oldStart + hunk.oldCount),
                );
                return local
                    ? [
                          {
                              state,
                              hunk,
                              ...local,
                          },
                      ]
                    : [];
            });
    });
    getUnclaimedDeclarations(context).forEach(({state: factoryState, declaration}) => {
        const factoryLines = factoryState.newLines.slice(declaration.start, declaration.end);
        const factory = parseHelper(factoryLines.join(''));
        const bodyRange = findFunctionBodyLineRange(factoryLines);
        if (
            !factory ||
            factory.name !== declaration.name ||
            factory.style !== HelperParamStyle.Object ||
            !bodyRange
        ) {
            return;
        }
        const factoryBody = tokenizeCode(factory.body);
        if (factoryBody[0] !== 'return' || splitTopLevel(factoryBody, ';').length !== 1) {
            return;
        }
        const matches = removedLocalConsts.flatMap((local) => {
            const hunkEnd = local.hunk.oldStart + local.hunk.oldCount;
            const oldOutside = local.state.oldLines
                .filter((unused, index) => index < local.hunk.oldStart || index >= hunkEnd)
                .join('');
            if (
                countNameReads({
                    text: oldOutside,
                    name: local.name,
                }) !== 1 ||
                countNameReads({
                    text: local.state.newLines.join(''),
                    name: local.name,
                }) !== 0
            ) {
                return [];
            }
            return local.state.hunks
                .filter((hunk) => hunk.oldCount > 0 && hunk.newCount > 0)
                .flatMap((hunk) => {
                    const addedTokens = dropTrailingCommas(
                        tokenizeCode(stripComments(getNewText(local.state, hunk))),
                    );
                    const removedTokens = dropTrailingCommas(
                        tokenizeCode(stripComments(getOldText(local.state, hunk))),
                    );
                    const callStart = addedTokens.findIndex((token, index) => {
                        return (
                            token === factory.name &&
                            addedTokens[index + 1] === '(' &&
                            addedTokens[index - 1] !== '.'
                        );
                    });
                    const callEnd =
                        callStart === -1
                            ? undefined
                            : findClosingBracket(addedTokens, callStart + 1);
                    if (callEnd == undefined) {
                        return [];
                    }
                    const call = addedTokens.slice(callStart, callEnd + 1);
                    const args = parseCall({
                        callText: call.join(' '),
                        helper: factory,
                        allowOmittedParams: true,
                    });
                    function isReference(token: string, index: number) {
                        return (
                            token === local.name &&
                            removedTokens[index - 1] !== '.' &&
                            removedTokens[index + 1] !== ':'
                        );
                    }
                    if (!args || removedTokens.filter(isReference).length !== 1) {
                        return [];
                    }
                    const rewired = removedTokens.flatMap((token, index) => {
                        return isReference(token, index) ? call : [token];
                    });
                    return rewired.join('') === addedTokens.join('')
                        ? [
                              {
                                  local,
                                  hunk,
                                  args,
                              },
                          ]
                        : [];
                });
        });
        const match = matches[0];
        if (!match || matches.length !== 1) {
            return;
        }
        const oldLines = match.local.state.oldLines;
        const enclosing = parseDeclarations(oldLines).find((candidate) => {
            return (
                match.local.hunk.oldStart >= candidate.start &&
                match.local.hunk.oldStart < candidate.end
            );
        });
        if (!enclosing) {
            return;
        }
        const constStart =
            match.local.hunk.oldStart +
            oldLines.slice(match.local.hunk.oldStart).findIndex((line) => line.trim() !== '');
        const codeStart =
            oldLines.slice(enclosing.start).findIndex((line) => declarationPattern.test(line)) +
            enclosing.start;
        const depthAtConst = oldLines
            .slice(codeStart, constStart)
            .reduce((depth, line) => depth + getBracketDelta(line), 0);
        const enclosingText = oldLines
            .slice(codeStart, enclosing.end)
            .filter((unused, offset) => {
                const index = codeStart + offset;
                return (
                    index < match.local.hunk.oldStart ||
                    index >= match.local.hunk.oldStart + match.local.hunk.oldCount
                );
            })
            .join('');
        const enclosingFunction = parseHelper(enclosingText);
        if (depthAtConst !== 1 || !enclosingFunction) {
            return;
        }
        const scopeNames = [
            ...enclosingFunction.params,
            ...[
                ...enclosingText.matchAll(/\b(?:const|let|var|function)\s+([A-Za-z_$][\w$]*)/g),
            ].map((found) => getCaptureOne(found)),
            ...[
                ...enclosingText.matchAll(/\b(?:const|let|var)\s*\{([^}]*)\}/g),
            ].flatMap((found) => {
                return tokenizeCode(getCaptureOne(found)).filter((token) => {
                    return /^[A-Za-z_$][\w$]*$/.test(token);
                });
            }),
        ];
        const firstLine = toReturnLine({
            line: getLineAt(match.local.lines, 0),
            name: match.local.name,
        });
        if (!firstLine) {
            return;
        }
        const returnLines = [
            firstLine,
            ...match.local.lines.slice(1),
        ];
        const oldIndent = getIndent(returnLines[0]);
        const newIndent =
            getIndent(factoryLines[bodyRange.open + 1]) ||
            `${getIndent(factoryLines[bodyRange.open])}    `;
        const synthesizedBody = rebaseBodyLines({
            lines: returnLines,
            oldIndent,
            newIndent,
            args: match.args,
        });
        const synthesizedText = synthesizedBody.join('');
        const unbound = [
            ...factory.params.filter((param) => !match.args.has(param)),
            ...scopeNames.filter((name) => !factory.params.includes(name)),
        ].filter((name) => {
            return (
                name !== match.local.name &&
                countNameReads({
                    text: synthesizedText,
                    name,
                }) > 0
            );
        });
        const roundTrip = squashCode(
            substituteArguments(
                {
                    ...factory,
                    body: synthesizedText,
                },
                match.args,
            ),
        );
        if (
            unbound.length ||
            roundTrip !== squashCode(returnLines.join('')) ||
            scoreSimilarity({
                left: squashCode(synthesizedText),
                right: squashCode(factory.body),
            }) < factoryBodyRatio
        ) {
            return;
        }
        const synthesized = [
            ...factoryLines.slice(0, bodyRange.open + 1),
            ...synthesizedBody,
            ...factoryLines.slice(bodyRange.close),
        ];
        addStagedIndexes(staging.keepAdded, factoryState.path, getLineIndexes(declaration));
        replaceDeclarationLines({
            staging,
            state: factoryState,
            declaration,
            lines: synthesized,
        });
        addNoteAbove({
            replaceAdded: staging.replaceAdded,
            state: factoryState,
            index: declaration.start,
            text: `${buildUsesPhrase(
                countUsages({
                    git,
                    name: factory.name,
                }),
                'function',
            )} Returns local ${match.local.name} moved from ${match.local.state.path}.`,
        });
        stageDeclarationImports({
            staging,
            state: factoryState,
            declaration,
            text: synthesized.join(''),
        });
        addStagedIndexes(
            staging.dropRemoved,
            match.local.state.path,
            getHunkOldIndexes(match.local.hunk),
        );
        stageReplacedHunk({
            staging,
            state: match.local.state,
            hunk: match.hunk,
            name: factory.name,
        });
        const isUnchanged = squashCode(factory.body) === squashCode(synthesizedText);
        staging.report.push(
            `${factory.name}: returns local ${match.local.name} moved from ${match.local.state.path} into ${factoryState.path}${isUnchanged ? '' : '; committed with the old code, factory edits left for review'}`,
        );
    });
}

function findEnclosingDeclarationIndex(declarations: ReadonlyArray<Declaration>, oldIndex: number) {
    return declarations.findIndex(
        (declaration) => oldIndex >= declaration.start && oldIndex < declaration.end,
    );
}

/**
 * A `${expr}` the PR pulled into a local `const name = expr;` and re-interpolated elsewhere in the
 * same declaration.
 */
function stageExtractedInterpolations(context: Readonly<PassContext>) {
    const {git, states, staging} = context;
    states
        .filter((state) => state.blobHash != undefined)
        .forEach((state) => {
            const oldDeclarations = parseDeclarations(state.oldLines);
            const claimedOld = staging.dropRemoved.get(state.path) || new Set<number>();
            const claimedNew = staging.keepAdded.get(state.path) || new Set<number>();
            const pureAdditions = state.hunks.filter(
                (hunk) => hunk.oldCount === 0 && hunk.newCount > 0,
            );
            const pureRemovals = state.hunks.filter((hunk) => {
                return (
                    hunk.newCount === 0 &&
                    hunk.oldCount > 0 &&
                    !getHunkOldIndexes(hunk).some((index) => claimedOld.has(index))
                );
            });
            pureAdditions.forEach((constHunk) => {
                if (getHunkNewIndexes(constHunk).some((index) => claimedNew.has(index))) {
                    return;
                }
                const local = parseLocalConst(
                    state.newLines.slice(
                        constHunk.newStart,
                        constHunk.newStart + constHunk.newCount,
                    ),
                );
                if (!local || isWordMentioned(state.oldLines, local.name)) {
                    return;
                }
                const isReferenced = pureAdditions.some((hunk) => {
                    return (
                        hunk !== constHunk &&
                        isWordMentioned(
                            state.newLines.slice(hunk.newStart, hunk.newStart + hunk.newCount),
                            local.name,
                        )
                    );
                });
                if (!isReferenced) {
                    return;
                }
                const wanted = flattenCode(`\${${local.initializer}}`);
                const constEnclosing = findEnclosingDeclarationIndex(
                    oldDeclarations,
                    constHunk.oldStart,
                );
                const removal = pureRemovals.find((hunk) => {
                    return (
                        hunk.oldStart >= constHunk.oldStart &&
                        findEnclosingDeclarationIndex(oldDeclarations, hunk.oldStart) ===
                            constEnclosing &&
                        constEnclosing !== -1 &&
                        flattenCode(getOldText(state, hunk)) === wanted
                    );
                });
                if (!removal) {
                    return;
                }
                addStagedIndexes(staging.keepAdded, state.path, getHunkNewIndexes(constHunk));
                addStagedIndexes(staging.dropRemoved, state.path, getHunkOldIndexes(removal));
                setStagedLines({
                    map: staging.insertAtRemoved,
                    path: state.path,
                    index: removal.oldStart,
                    lines: [`${getIndent(state.oldLines[removal.oldStart])}\${${local.name}}\n`],
                });
                addNoteAbove({
                    replaceAdded: staging.replaceAdded,
                    state,
                    index: constHunk.newStart,
                    text: buildUsesPhrase(
                        countUsages({
                            git,
                            name: local.name,
                            onlyPath: state.path,
                        }),
                        'const',
                    ),
                });
                claimedOld.add(removal.oldStart);
                staging.report.push(
                    `${local.name}: local const extracted in ${state.path}; committed declared and interpolated at the old location, its move left for review`,
                );
            });
        });
}

/** A local `const` the PR hoisted out of the expression that used it. */
function stageHoistedConsts(context: Readonly<PassContext>) {
    const {git, states, staging} = context;
    states
        .filter((state) => state.blobHash != undefined)
        .forEach((state) => {
            const oldDeclarations = parseDeclarations(state.oldLines);
            const addedHere = new Set(getAddedLineIndexes(state));
            findAddedConstSpans(state.newLines, addedHere).forEach((span) => {
                const claimedNew = staging.keepAdded.get(state.path) || new Set<number>();
                const claimedOld = staging.dropRemoved.get(state.path) || new Set<number>();
                if (
                    getLineIndexes(span).some((index) => claimedNew.has(index)) ||
                    isNameDeclared(state.oldLines, span.name) ||
                    isEvaluationSensitive(span.initializer)
                ) {
                    return;
                }
                const constHunk = assertWrap.isDefined(
                    state.hunks.find((hunk) => {
                        return (
                            span.start >= hunk.newStart &&
                            span.start < hunk.newStart + hunk.newCount
                        );
                    }),
                );
                const constEnclosing = findEnclosingDeclarationIndex(
                    oldDeclarations,
                    constHunk.oldStart,
                );
                if (constEnclosing === -1) {
                    return;
                }
                const isReferenced = [...addedHere].some((index) => {
                    return (
                        (index < span.start || index >= span.end) &&
                        isWordMentioned([getLineAt(state.newLines, index)], span.name)
                    );
                });
                if (!isReferenced) {
                    return;
                }
                const candidates = state.hunks
                    .filter((hunk) => {
                        return (
                            hunk.oldCount > 0 &&
                            hunk.oldStart >= constHunk.oldStart &&
                            findEnclosingDeclarationIndex(oldDeclarations, hunk.oldStart) ===
                                constEnclosing &&
                            !getHunkOldIndexes(hunk).some((index) => claimedOld.has(index)) &&
                            !isHoistedPastDeclaration({
                                lines: state.oldLines,
                                from: constHunk.oldStart,
                                to: hunk.oldStart,
                                initializer: span.initializer,
                            })
                        );
                    })
                    .flatMap((hunk) => {
                        const oldLines = state.oldLines.slice(
                            hunk.oldStart,
                            hunk.oldStart + hunk.oldCount,
                        );
                        const site = findUseSite({
                            removedText: oldLines.join(''),
                            initializer: span.initializer,
                            scoreSimilarity(left, right) {
                                return scoreSimilarity({
                                    left,
                                    right,
                                });
                            },
                        });
                        return site && site.ratio >= hoistEditedRatio
                            ? [
                                  {
                                      hunk,
                                      oldLines,
                                      site,
                                  },
                              ]
                            : [];
                    });
                const match =
                    candidates.find((candidate) => candidate.site.ratio === 1) || candidates[0];
                if (!match || candidates.length > 1) {
                    return;
                }
                addStagedIndexes(staging.keepAdded, state.path, getLineIndexes(span));
                addStagedIndexes(staging.dropRemoved, state.path, getHunkOldIndexes(match.hunk));
                setStagedLines({
                    map: staging.insertAtRemoved,
                    path: state.path,
                    index: match.hunk.oldStart,
                    lines: [
                        buildReplacementLine({
                            site: match.site,
                            name: span.name,
                            indent: getIndent(state.oldLines[match.hunk.oldStart]),
                        }),
                    ],
                });
                if (match.site.ratio < 1) {
                    const perLine =
                        staging.replaceAdded.get(state.path) || new Map<number, string[]>();
                    perLine.set(
                        span.start,
                        buildHoistedConstLines({
                            oldLines: match.oldLines,
                            site: match.site,
                            name: span.name,
                            indent: getIndent(state.newLines[span.start]),
                        }),
                    );
                    createArray(
                        span.end - span.start - 1,
                        (offset) => span.start + offset + 1,
                    ).forEach((index) => perLine.set(index, []));
                    staging.replaceAdded.set(state.path, perLine);
                }
                addNoteAbove({
                    replaceAdded: staging.replaceAdded,
                    state,
                    index: span.start,
                    text: `${span.name} was hoisted out of ${match.site.prefix ? '`' + match.site.prefix + '`' : 'its use site'} below. ${buildUsesPhrase(
                        countUsages({
                            git,
                            name: span.name,
                            onlyPath: state.path,
                        }),
                        'const',
                    )}`,
                });
                staging.report.push(
                    `${span.name}: hoisted out of its use site in ${state.path}${match.site.ratio === 1 ? '' : ' (similarity ' + match.site.ratio.toFixed(2) + '; committed as an exact copy of the old expression, edits left for review)'}`,
                );
            });
        });
}

/** Added and removed top-level declarations in each changed file, with no counterpart in the file. */
function findChangedDeclarations(states: ReadonlyArray<FileState>) {
    const added: DeclarationEntry[] = [];
    const removed: DeclarationEntry[] = [];
    states.forEach((state) => {
        const oldDeclarations = parseDeclarations(state.oldLines);
        const newDeclarations = parseDeclarations(state.newLines);
        const oldBodies = new Set(oldDeclarations.map((declaration) => declaration.normalized));
        const newBodies = new Set(newDeclarations.map((declaration) => declaration.normalized));
        const oldNames = new Set(oldDeclarations.map((declaration) => declaration.name));
        const newNames = new Set(newDeclarations.map((declaration) => declaration.name));
        const addedIndexes = new Set(getAddedLineIndexes(state));
        const removedIndexes = getRemovedLineIndexes(state);
        newDeclarations
            .filter((declaration) => {
                return (
                    !oldBodies.has(declaration.normalized) &&
                    !oldNames.has(declaration.name) &&
                    getLineIndexes(declaration).some((index) => addedIndexes.has(index))
                );
            })
            .forEach((declaration) => {
                return added.push({
                    state,
                    declaration,
                });
            });
        oldDeclarations
            .filter((declaration) => {
                return (
                    !newBodies.has(declaration.normalized) &&
                    !newNames.has(declaration.name) &&
                    getLineIndexes(declaration).some((index) => removedIndexes.has(index))
                );
            })
            .forEach((declaration) => {
                return removed.push({
                    state,
                    declaration,
                });
            });
    });
    return {
        added,
        removed,
    };
}

/**
 * Commits top-level declarations that merely moved between files, plus the other kinds of moves the
 * rule handles: an extracted constant, an extracted helper function, a local function or constant
 * that became a call to a new function, and a local constant that was interpolated elsewhere. The
 * commit holds the old code verbatim at its new location, so edits made on the way stay as an
 * unstaged diff.
 *
 * Declarations that look carved out of another declaration but were edited on the way are only
 * reported, never committed.
 *
 * @category Internal
 * @returns What was found: the moves staged (`report`), declarations only reported
 *   (`likelyExtractions`), and paths left uncommitted (`leftAlonePaths`).
 */
export function stageMovedDeclarations({
    git,
    excludePathspecs,
}: Readonly<
    SelectFrom<RuleContext, {git: true; excludePathspecs: true}>
>): MovedDeclarationsResult {
    const states = listChangedFiles({
        git,
        excludePathspecs,
    })
        .map((path) => loadFileState(git, path))
        .filter((state) => state != undefined);
    const {added, removed} = findChangedDeclarations(states);
    const staging: Staging = {
        ...createStagedLines(),
        report: [],
    };
    const context: PassContext = {
        git,
        states,
        added,
        staging,
    };
    const usedRemoved = new Set<string>();

    stageDeclarationMatchesByName({
        context,
        removed,
        usedRemoved,
    });
    stageRenamedMoves({
        context,
        removed,
        usedRemoved,
    });
    stageExtractedLiterals(context);
    stageExtractedExpressions(context);
    stageExtractedHelpers(context);
    stageExtractedLocalFunctions(context);
    stageExtractedFactories(context);
    stageExtractedInterpolations(context);
    stageHoistedConsts(context);

    states
        .filter((state) => staging.dropRemoved.has(state.path))
        .forEach((state) => {
            addStagedIndexes(
                staging.dropRemoved,
                state.path,
                getOrphanedImportLines(
                    state,
                    assertWrap.isDefined(staging.dropRemoved.get(state.path)),
                ),
            );
        });

    const claimed = getClaimedAdded(staging);
    const likelyExtractions = added
        .filter(({state, declaration}) => !claimed.has(`${state.path}:${declaration.start}`))
        .map((candidate) => describeLikelyExtraction(candidate, states))
        .filter((line) => line != undefined);

    if (!staging.report.length) {
        return {
            report: [],
            likelyExtractions,
            leftAlonePaths: [],
        };
    }

    return {
        report: staging.report,
        likelyExtractions,
        leftAlonePaths: commitStagedLines({
            git,
            states,
            staged: staging,
            message: 'Commit moved functions and consts',
        }),
    };
}

/**
 * Commits declarations the PR moved from one file to another (and constants, functions, and local
 * values it extracted), as a pure move.
 *
 * @category Util
 */
export const movedDeclarationsRule: Rule = {
    name: 'typescript/moved-declarations',
    phase: RulePhase.PartialFiles,
    run(context) {
        const result = stageMovedDeclarations(context);
        return [
            ...result.likelyExtractions,
            ...describeLeftAlonePaths(result.leftAlonePaths),
        ];
    },
};
