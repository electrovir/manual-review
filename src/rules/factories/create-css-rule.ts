import {assertWrap} from '@augment-vir/assert';
import {
    assertValidShape,
    defineShape,
    nonEmptyStringShape,
    nullableShape,
} from 'object-shape-tester';
import {
    buildTarget,
    getAddedLineIndexes,
    getRemovedLineIndexes,
    listChangedFiles,
    sourceExtensions,
    type FileState,
    type Hunk,
} from '../../git/file-state.js';
import {stageRebuiltFile} from '../../git/stage-rebuilt-file.js';
import {loadTrackedFileStates} from '../../git/tracked-file-states.js';
import {getLineIndexes} from '../engine/declarations.js';
import {RulePhase, type Rule} from '../rule-shapes.js';
import {defaultCssVocabulary} from './css-vocabulary.js';
import {
    createCssLineJudge,
    getBraceBalance,
    isSelectorLine,
    joinLogicalLines,
    type CssLineJudge,
} from './trivial-css-lines.js';

const cssRuleParamsShape = defineShape({
    name: nonEmptyStringShape(),
    /** Functions a value may call, added to the standard CSS ones. */
    extraSafeFunctions: nullableShape([
        nonEmptyStringShape(),
    ]),
    /** Bare words a value may use, added to the standard CSS keywords. */
    extraKeywords: nullableShape([
        nonEmptyStringShape(),
    ]),
});

/**
 * Params for {@link createCssRule}.
 *
 * @category Internal
 */
export type CssRuleParams = typeof cssRuleParamsShape.runtimeType;

const styleConstStart = /^(?:export )?const [\w$]+(?::[^=]+)?\s?=\s?css`$/;
const commentStart = /^(?:\/\*|\*|\/\/)/;

/** How many unchanged lines may sit between two hunks that are still judged as one region. */
const maximumGap = 4;

type LineSelection = {
    keepAdded: Set<number>;
    dropRemoved: Set<number>;
};

function findCommentRunStart(lines: ReadonlyArray<string>, index: number): number {
    return index > 0 && commentStart.test(assertWrap.isDefined(lines[index - 1]).trim())
        ? findCommentRunStart(lines, index - 1)
        : index;
}

/** The consecutive blank changed lines from `start` going in the direction of `step`. */
function findChangedBlankRun({
    lines,
    start,
    step,
    isChanged,
}: Readonly<{
    lines: ReadonlyArray<string>;
    start: number;
    step: 1 | -1;
    isChanged: (index: number) => boolean;
}>): number[] {
    return start >= 0 &&
        start < lines.length &&
        isChanged(start) &&
        assertWrap.isDefined(lines[start]).trim() === ''
        ? [
              start,
              ...findChangedBlankRun({
                  lines,
                  start: start + step,
                  step,
                  isChanged,
              }),
          ]
        : [];
}

/**
 * Every complete `export const x = css`...`;` declaration, with its leading comment, whose body is
 * nothing but trivial CSS. A whole style const stages even when it arrives inside a larger added
 * block, because a complete top-level declaration splices into the base coherently on its own.
 */
function findStyleConstSpans(lines: ReadonlyArray<string>, judge: CssLineJudge) {
    return lines.flatMap((line, index) => {
        if (/^\s/.test(line) || !styleConstStart.test(line.trim())) {
            return [];
        }
        const end = lines.findIndex(
            (later, laterIndex) => laterIndex > index && later.trim() === '`;',
        );
        if (end < 0) {
            return [];
        }
        const logical = joinLogicalLines(lines.slice(index + 1, end));
        if (!logical || !logical.every(judge.isTrivialLine) || getBraceBalance(logical) !== 0) {
            return [];
        }
        return [
            getLineIndexes({
                start: findCommentRunStart(lines, index),
                end: end + 1,
            }),
        ];
    });
}

/** Line indexes inside a `css` tagged template, so a TS object literal never reads as CSS. */
function findCssRegions(lines: ReadonlyArray<string>, path: string) {
    if (path.endsWith('.css')) {
        return new Set(lines.map((unused, index) => index));
    }
    return new Set(
        lines.flatMap((line, index) => {
            if (!/\bcss`/.test(line)) {
                return [];
            }
            const closeOffset = lines.slice(index + 1).findIndex((later) => later.includes('`'));
            return getLineIndexes({
                start: index + 1,
                end: closeOffset < 0 ? lines.length : index + 1 + closeOffset,
            });
        }),
    );
}

function gapIsTrivial({
    lines,
    from,
    to,
    judge,
}: Readonly<{
    lines: ReadonlyArray<string>;
    from: number;
    to: number;
    judge: CssLineJudge;
}>) {
    if (to < from || to - from > maximumGap) {
        return false;
    }
    return !!joinLogicalLines(lines.slice(from, to))?.every(judge.isTrivialLine);
}

/**
 * Hunks grouped so that a restructure spread over neighboring hunks is judged as the one change it
 * is. Two hunks join when nothing but unchanged trivial CSS sits between them on either side, which
 * is what a diff looks like when a rule closes earlier and a sibling rule takes its place.
 */
function groupHunksIntoRegions(state: Readonly<FileState>, judge: CssLineJudge) {
    return state.hunks.reduce<Hunk[][]>((regions, hunk) => {
        const current = regions.at(-1);
        const previous = current?.at(-1);
        const isJoinable =
            previous != undefined &&
            gapIsTrivial({
                lines: state.newLines,
                from: previous.newStart + previous.newCount,
                to: hunk.newStart,
                judge,
            }) &&
            gapIsTrivial({
                lines: state.oldLines,
                from: previous.oldStart + previous.oldCount,
                to: hunk.oldStart,
                judge,
            });
        return current && isJoinable
            ? [
                  ...regions.slice(0, -1),
                  [
                      ...current,
                      hunk,
                  ],
              ]
            : [
                  ...regions,
                  [hunk],
              ];
    }, []);
}

function getPropertyName(declaration: string) {
    return declaration.slice(0, declaration.indexOf(':')).trim();
}

/**
 * Whether a whole region is trivia the reviewer can skip. Both sides stage together, so the
 * structural rule is that the region leaves brace depth where it found it: the index then holds the
 * base file with this region's changes applied whole, which is a balanced stylesheet by
 * construction. Judging each side alone, as a single hunk is judged, cannot see that, because the
 * braces closing a rule the region rewrites are unchanged context lines.
 *
 * Only a region that actually moves brace depth is judged here. A region whose sides are each
 * already balanced is an ordinary edit, and the per-hunk rules have already had their say on it:
 * widening those would sweep up the changed declaration a reviewer needs to see as a pair. For the
 * same reason a region does not qualify when it changes a property's value, or when it changes
 * nothing but selectors, since both are edits rather than rules moving.
 */
function doesRegionQualify({
    added,
    removed,
    state,
    newRegions,
    oldRegions,
    judge,
}: Readonly<{
    added: ReadonlyArray<number>;
    removed: ReadonlyArray<number>;
    state: Readonly<FileState>;
    newRegions: ReadonlySet<number>;
    oldRegions: ReadonlySet<number>;
    judge: CssLineJudge;
}>) {
    if (
        !added.length ||
        !removed.length ||
        !added.every((index) => newRegions.has(index)) ||
        !removed.every((index) => oldRegions.has(index))
    ) {
        return false;
    }
    const addedLogical = joinLogicalLines(
        added.map((index) => assertWrap.isDefined(state.newLines[index])),
    );
    const removedLogical = joinLogicalLines(
        removed.map((index) => assertWrap.isDefined(state.oldLines[index])),
    );
    if (!addedLogical || !removedLogical) {
        return false;
    }
    const opened = getBraceBalance(addedLogical);
    const all = [
        ...addedLogical,
        ...removedLogical,
    ];
    const addedDeclarations = addedLogical.filter(judge.isPlainDeclaration);
    const removedDeclarations = removedLogical.filter(judge.isPlainDeclaration);
    const isDeclarationChanged = addedDeclarations.some((addedDeclaration) => {
        return removedDeclarations.some((removedDeclaration) => {
            return (
                removedDeclaration !== addedDeclaration &&
                getPropertyName(removedDeclaration) === getPropertyName(addedDeclaration)
            );
        });
    });
    return (
        opened !== 0 &&
        !isDeclarationChanged &&
        addedDeclarations.length + removedDeclarations.length > 0 &&
        all.every(judge.isTrivialLine) &&
        all.some(isSelectorLine) &&
        opened === getBraceBalance(removedLogical)
    );
}

/**
 * A run qualifies only when it holds a selector or a plain declaration, so a lone mixin line
 * dropped into an existing rule stays in the review diff. When a hunk both adds and removes
 * (`isWholeRuleRequired`), the run must also be a whole rule, brace and all, which keeps a changed
 * declaration in the review diff as the pair the reviewer needs.
 */
function doesRunQualify({
    indexes,
    lines,
    regions,
    isWholeRuleRequired,
    judge,
}: Readonly<{
    indexes: ReadonlyArray<number>;
    lines: ReadonlyArray<string>;
    regions: ReadonlySet<number>;
    isWholeRuleRequired: boolean;
    judge: CssLineJudge;
}>) {
    if (!indexes.length || !indexes.every((index) => regions.has(index))) {
        return false;
    }
    const logical = joinLogicalLines(indexes.map((index) => assertWrap.isDefined(lines[index])));
    if (!logical) {
        return false;
    }
    const hasRule = logical.some(isSelectorLine);
    return (
        logical.every(judge.isTrivialLine) &&
        (hasRule || logical.some(judge.isPlainDeclaration)) &&
        getBraceBalance(logical) === 0 &&
        (!isWholeRuleRequired || hasRule)
    );
}

/** Adds every complete style const span that is entirely changed, with its blank neighbors. */
function addStyleConstSpans({
    lines,
    isChanged,
    judge,
    into,
}: Readonly<{
    lines: ReadonlyArray<string>;
    isChanged: (index: number) => boolean;
    judge: CssLineJudge;
    into: Set<number>;
}>) {
    findStyleConstSpans(lines, judge)
        .filter((span) => span.every(isChanged))
        .forEach((span) => {
            [
                ...span,
                ...findChangedBlankRun({
                    lines,
                    start: assertWrap.isDefined(span[0]) - 1,
                    step: -1,
                    isChanged,
                }),
                ...findChangedBlankRun({
                    lines,
                    start: assertWrap.isDefined(span.at(-1)) + 1,
                    step: 1,
                    isChanged,
                }),
            ].forEach((index) => into.add(index));
        });
}

/**
 * The lines of one file to stage. A hunk's added lines are kept only when every one of them is
 * trivial CSS and the run is brace-balanced, and its removed lines are dropped under the same test.
 * A hunk can qualify on one side and not the other.
 */
function selectLines(state: Readonly<FileState>, judge: CssLineJudge) {
    const allAdded = new Set(getAddedLineIndexes(state));
    const allRemoved = getRemovedLineIndexes(state);
    const newRegions = findCssRegions(state.newLines, state.path);
    const oldRegions = findCssRegions(state.oldLines, state.path);
    const selection: LineSelection = {
        keepAdded: new Set(),
        dropRemoved: new Set(),
    };

    addStyleConstSpans({
        lines: state.newLines,
        isChanged(index) {
            return allAdded.has(index);
        },
        judge,
        into: selection.keepAdded,
    });
    addStyleConstSpans({
        lines: state.oldLines,
        isChanged(index) {
            return allRemoved.has(index);
        },
        judge,
        into: selection.dropRemoved,
    });

    function getChangedLines(hunk: Readonly<Hunk>) {
        return {
            added: getLineIndexes({
                start: hunk.newStart,
                end: hunk.newStart + hunk.newCount,
            }).filter((index) => allAdded.has(index)),
            removed: getLineIndexes({
                start: hunk.oldStart,
                end: hunk.oldStart + hunk.oldCount,
            }).filter((index) => allRemoved.has(index)),
        };
    }

    state.hunks.forEach((hunk) => {
        const {added, removed} = getChangedLines(hunk);
        const isWholeRuleRequired = !!added.length && !!removed.length;
        if (
            doesRunQualify({
                indexes: added,
                lines: state.newLines,
                regions: newRegions,
                isWholeRuleRequired,
                judge,
            })
        ) {
            added.forEach((index) => selection.keepAdded.add(index));
        }
        if (
            doesRunQualify({
                indexes: removed,
                lines: state.oldLines,
                regions: oldRegions,
                isWholeRuleRequired,
                judge,
            })
        ) {
            removed.forEach((index) => selection.dropRemoved.add(index));
        }
    });

    groupHunksIntoRegions(state, judge).forEach((region) => {
        const added = region.flatMap((hunk) => getChangedLines(hunk).added);
        const removed = region.flatMap((hunk) => getChangedLines(hunk).removed);
        if (
            doesRegionQualify({
                added,
                removed,
                state,
                newRegions,
                oldRegions,
                judge,
            })
        ) {
            added.forEach((index) => selection.keepAdded.add(index));
            removed.forEach((index) => selection.dropRemoved.add(index));
        }
    });

    return selection;
}

/**
 * Creates the opt-in rule that stages trivial CSS: lines added to or removed from a `css` template
 * literal (or a `.css` file) that are nothing but selectors and braces, plain declarations,
 * whole-line style mixins, comments, and blank lines. Opt-in because a reviewer who reads the
 * styling of what they review wants those hunks in the diff.
 *
 * "Plain" is a shape rather than a list of properties: a value made of measurements, functions from
 * the vocabulary, interpolations that only read a value, and bare words from the vocabulary. So
 * `grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));` stages, while `display:
 * madeUpKeyword;` does not, because no one vouched for that bare word. `extraSafeFunctions` and
 * `extraKeywords` add a repo's own names to that vocabulary.
 *
 * Judgment is per hunk. A hunk that only adds or only deletes stages its lines as they are. A hunk
 * that does both stages a side only when it is a whole rule. A whole `export const x = css`...`;`
 * declaration of trivial CSS stages on its own even inside a larger added block. Hunks separated by
 * nothing but unchanged trivial CSS are also judged together, so a restructure that closes its
 * braces on unchanged lines still stages when the region stays balanced.
 *
 * @category Util
 */
export function createCssRule(params: Readonly<CssRuleParams>): Rule {
    assertValidShape(params, cssRuleParamsShape, {
        preventExtraKeys: true,
    });
    const judge = createCssLineJudge({
        safeValueFunctions: [
            ...defaultCssVocabulary.safeValueFunctions,
            ...(params.extraSafeFunctions || []),
        ],
        knownKeywords: [
            ...defaultCssVocabulary.knownKeywords,
            ...(params.extraKeywords || []),
        ],
    });

    return {
        name: params.name,
        phase: RulePhase.Cleanup,
        commitMessage: 'Commit trivial css changes',
        isOptIn: true,
        run({git, excludePathspecs}) {
            loadTrackedFileStates({
                git,
                paths: listChangedFiles({
                    git,
                    extensions: [
                        ...sourceExtensions,
                        '.css',
                    ],
                    excludePathspecs,
                }),
            }).forEach((state) => {
                const selection = selectLines(state, judge);
                if (!selection.keepAdded.size && !selection.dropRemoved.size) {
                    return;
                }
                const target = buildTarget({
                    state,
                    ...selection,
                });
                if (target) {
                    stageRebuiltFile({
                        git,
                        state,
                        target,
                    });
                }
            });
        },
    };
}
