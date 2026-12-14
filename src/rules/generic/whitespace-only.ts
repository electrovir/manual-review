// cspell:words makefiles startable

import {assertWrap} from '@augment-vir/assert';
import {createArray, type SelectFrom} from '@augment-vir/common';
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
import {getBracketDelta} from '../engine/code-scanning.js';
import {tokenizeCode} from '../engine/code-tokens.js';
import {RulePhase, type Rule} from '../rule-shapes.js';

type Run = SelectFrom<Hunk, {oldStart: true; oldCount: true; newStart: true; newCount: true}>;

/** What staging one region of hunks adds to the rebuilt file. */
type RegionPlan = {
    keepAdded: number[];
    dropRemoved: number[];
    insertAtRemoved: [
        number,
        string[],
    ][];
    stagedCount: number;
};

const emptyPlan: RegionPlan = {
    keepAdded: [],
    dropRemoved: [],
    insertAtRemoved: [],
    stagedCount: 0,
};

const indentUnit = 4;
const maximumRegionGap = 5;
/**
 * The most runs one region may grow. A line that repeats pairs with every copy of itself, so a
 * region of mostly repeated lines grows a run for every pair of its lines, and holding them all can
 * take more memory than Node has.
 */
const maximumRunCount = 2_000_000;

/** Files where whitespace carries meaning, so a whitespace-only diff may still change what they say. */
const whitespaceSignificantSuffixes = [
    '.py',
    '.yml',
    '.yaml',
    '.md',
    'Makefile',
];

function dropCommasBeforeClosers(text: string) {
    return text.replaceAll(/,(?=[)\]}])/g, '');
}

/** Removes whitespace between tokens but keeps it inside a string literal. */
function stripWhitespace(lines: ReadonlyArray<string>) {
    return dropCommasBeforeClosers(tokenizeCode(lines.join('')).join(''));
}

function isWhitespaceOrCommentsOnly(lines: ReadonlyArray<string>) {
    return (
        lines
            .join('')
            .replaceAll(/\/\*[\s\S]*?\*\//g, '')
            .replaceAll(/^[ \t]*\/\/.*$/gm, '')
            .replaceAll(/\s+/g, '') === ''
    );
}

function stripTrailingComma(text: string) {
    return text.replace(/,$/, '');
}

function countLettersAndDigits(text: string) {
    return text.replaceAll(/[^A-Za-z0-9]/g, '').length;
}

function isPrefixOf({shorter, longer}: Readonly<{shorter: string; longer: string}>) {
    return dropCommasBeforeClosers(longer).startsWith(
        stripTrailingComma(dropCommasBeforeClosers(shorter)),
    );
}

/**
 * Grows a run from old line `oldIndex` and new line `start` for as long as the texts keep agreeing.
 * Returns it along with each of its tails, one from every later line where both texts were level,
 * so the rest of a run that can't be used whole still can be. A loop rather than recursion, since
 * one run can span thousands of lines.
 */
function growRuns({
    oldNorm,
    newNorm,
    oldIndex,
    start,
}: Readonly<{
    oldNorm: ReadonlyArray<string>;
    newNorm: ReadonlyArray<string>;
    oldIndex: number;
    start: number;
}>) {
    let oldEnd = oldIndex + 1;
    let newEnd = start + 1;
    let oldText = assertWrap.isDefined(oldNorm[oldIndex]);
    let newText = assertWrap.isDefined(newNorm[start]);
    let weight = 0;
    const levels = [
        {
            oldLine: oldIndex,
            newLine: start,
            weight,
        },
    ];
    for (;;) {
        if (dropCommasBeforeClosers(oldText) === dropCommasBeforeClosers(newText)) {
            weight += countLettersAndDigits(oldText);
            levels.push({
                oldLine: oldEnd,
                newLine: newEnd,
                weight,
            });
            if (oldEnd < oldNorm.length && newEnd < newNorm.length) {
                oldText = assertWrap.isDefined(oldNorm[oldEnd++]);
                newText = assertWrap.isDefined(newNorm[newEnd++]);
                continue;
            }
            break;
        }
        if (
            isPrefixOf({
                shorter: oldText,
                longer: newText,
            }) &&
            oldEnd < oldNorm.length
        ) {
            oldText += assertWrap.isDefined(oldNorm[oldEnd++]);
            continue;
        }
        if (
            isPrefixOf({
                shorter: newText,
                longer: oldText,
            }) &&
            newEnd < newNorm.length
        ) {
            newText += assertWrap.isDefined(newNorm[newEnd++]);
            continue;
        }
        break;
    }
    const end = assertWrap.isDefined(levels.at(-1));
    return levels.slice(0, -1).map((level) => {
        return {
            oldStart: level.oldLine,
            oldCount: end.oldLine - level.oldLine,
            newStart: level.newLine,
            newCount: end.newLine - level.newLine,
            weight: end.weight - level.weight,
            isUnchanged: false,
        };
    });
}

function isRunBefore({first, second}: Readonly<{first: Readonly<Run>; second: Readonly<Run>}>) {
    return (
        first.oldStart + first.oldCount <= second.oldStart &&
        first.newStart + first.newCount <= second.newStart
    );
}

/**
 * Runs of `oldLines` and `newLines` that are the same text once whitespace and trailing commas are
 * ignored. The run that pairs the most letters and digits is taken first, then the next that
 * neither overlaps nor crosses one already taken, so a short line that also appears far away can't
 * claim the spot of the block it sits in. Each `unchanged` block competes the same way with the
 * letters and digits it holds: the diff keeps showing a line paired across a block that outweighs
 * it as removed and added, so staging that pair would hide nothing. Each run starts on a line the
 * diff changed, so the replacement lands inside a hunk, and has some letter or digit, so lone
 * braces don't pair up. A region that would grow too many runs gets none, which leaves all of it
 * for review.
 */
function findMatchingRuns({
    oldLines,
    newLines,
    startableOld,
    unchanged,
    isUsable,
}: Readonly<{
    oldLines: ReadonlyArray<string>;
    newLines: ReadonlyArray<string>;
    startableOld: ReadonlySet<number>;
    /** The lines between the hunks, which the diff already pairs with each other. */
    unchanged: ReadonlyArray<Readonly<Run>>;
    isUsable: (run: Readonly<Run>) => boolean;
}>) {
    const oldNorm = oldLines.map((line) => stripWhitespace([line]));
    const newNorm = newLines.map((line) => stripWhitespace([line]));
    const newStems = newNorm.map((line) => stripTrailingComma(line));
    const unchangedRuns = unchanged.map((run) => {
        return {
            ...run,
            weight: countLettersAndDigits(
                oldNorm.slice(run.oldStart, run.oldStart + run.oldCount).join(''),
            ),
            isUnchanged: true,
        };
    });
    /**
     * Starts an earlier run already passed through. Growing from one again would return that run's
     * tails a second time, and doing it for every line of a long run is cubic. Filled in place,
     * since a copy per run is quadratic.
     */
    const grownStarts = new Set<number>();
    const candidates = oldNorm
        .flatMap((oldLine, oldIndex) => {
            const oldStem = stripTrailingComma(oldLine);
            return newNorm.flatMap((newLine, start) => {
                /**
                 * The prefix checks are the ones `growRuns` starts with, on text prepared once per
                 * line, so most pairs of lines are rejected without calling it.
                 */
                if (
                    grownStarts.size > maximumRunCount ||
                    !oldLine ||
                    !newLine ||
                    !(
                        newLine.startsWith(oldStem) ||
                        oldLine.startsWith(assertWrap.isDefined(newStems[start]))
                    ) ||
                    grownStarts.has(oldIndex * newNorm.length + start)
                ) {
                    return [];
                }
                const runs = growRuns({
                    oldNorm,
                    newNorm,
                    oldIndex,
                    start,
                });
                runs.forEach((run) => {
                    grownStarts.add(run.oldStart * newNorm.length + run.newStart);
                });
                return runs;
            });
        })
        .filter((run) => {
            return (
                run.weight > 0 &&
                startableOld.has(run.oldStart) &&
                oldNorm[run.oldStart] &&
                newNorm[run.newStart]
            );
        });
    if (grownStarts.size > maximumRunCount) {
        return [];
    }
    /** The sort is stable, so a run wins a tie with an unchanged block. */
    return [
        ...candidates,
        ...unchangedRuns,
    ]
        .toSorted((left, right) => right.weight - left.weight)
        .reduce<typeof unchangedRuns>((taken, run) => {
            return taken.every((other) => {
                return (
                    isRunBefore({
                        first: run,
                        second: other,
                    }) ||
                    isRunBefore({
                        first: other,
                        second: run,
                    })
                );
            }) &&
                (run.isUnchanged || isUsable(run))
                ? [
                      ...taken,
                      run,
                  ]
                : taken;
        }, [])
        .filter((run) => !run.isUnchanged);
}

function indentOf(line: string) {
    return (/^[ \t]*/.exec(line)?.[0] || '').replaceAll('\t', ' '.repeat(indentUnit)).length;
}

function dropBlankLines(lines: ReadonlyArray<string>) {
    return lines.filter((line) => line.trim() !== '');
}

/**
 * The indentation a line takes after `previous`: one level deeper after a line that opens a
 * bracket, one level shallower when the line itself starts by closing one.
 */
function expectedIndent({previous, line}: Readonly<{previous: string; line: string}>) {
    return (
        indentOf(previous) +
        (getBracketDelta(previous) > 0 ? indentUnit : 0) -
        (/^\s*[}\])]/.test(line) ? indentUnit : 0)
    );
}

/**
 * Whether replacing old lines `[oldStart, oldStart + oldCount)` with `replacement` keeps the code
 * inside the block it sits in. A pairing that keeps every line's indentation always fits. One that
 * changes it may indent deeper (the PR wrapped the lines in a new block, whose opener is a real
 * change left for review), but must not pull its first line shallower than the line above implies,
 * nor leave the line below deeper than the new last line implies. That would be half of a dedent
 * whose other half is a real change, such as the body of a function the PR inlined, and staging it
 * alone leaves code indented as if it had already left its function.
 */
function indentFits({
    state,
    oldStart,
    oldCount,
    replacement,
}: Readonly<{
    state: Readonly<TrackedFileState>;
    oldStart: number;
    oldCount: number;
    replacement: ReadonlyArray<string>;
}>) {
    const oldRun = dropBlankLines(state.oldLines.slice(oldStart, oldStart + oldCount));
    const newRun = dropBlankLines(replacement);
    const firstOld = oldRun[0];
    const firstNew = newRun[0];
    const lastOld = oldRun.at(-1);
    const lastNew = newRun.at(-1);
    if (
        firstOld == undefined ||
        firstNew == undefined ||
        lastOld == undefined ||
        lastNew == undefined ||
        (indentOf(firstOld) === indentOf(firstNew) && indentOf(lastOld) === indentOf(lastNew))
    ) {
        return true;
    }
    const before = dropBlankLines(state.oldLines.slice(0, oldStart)).at(-1);
    const after = dropBlankLines(state.oldLines.slice(oldStart + oldCount))[0];
    return (
        (before == undefined ||
            indentOf(firstNew) >=
                expectedIndent({
                    previous: before,
                    line: firstNew,
                })) &&
        (after == undefined ||
            indentOf(after) <=
                expectedIndent({
                    previous: lastNew,
                    line: after,
                }))
    );
}

/**
 * Consecutive hunks separated by at most a few unchanged lines, so a re-wrap split across them can
 * be paired.
 */
function groupHunksIntoRegions(state: Readonly<TrackedFileState>) {
    return state.hunks
        .toSorted((left, right) => left.oldStart - right.oldStart)
        .reduce<Hunk[][]>((regions, hunk) => {
            const current = regions.at(-1);
            const previous = current?.at(-1);
            return current &&
                previous &&
                hunk.oldStart - (previous.oldStart + previous.oldCount) <= maximumRegionGap
                ? [
                      ...regions.slice(0, -1),
                      [
                          ...current,
                          hunk,
                      ],
                  ]
                : [
                      ...regions,
                      [
                          hunk,
                      ],
                  ];
        }, []);
}

function planRegion({
    state,
    region,
}: Readonly<{state: Readonly<TrackedFileState>; region: ReadonlyArray<Hunk>}>): RegionPlan {
    const first = assertWrap.isDefined(region[0]);
    const last = assertWrap.isDefined(region.at(-1));
    const hunkOld = [
        ...getRemovedLineIndexes({
            hunks: region,
        }),
    ];
    const hunkNew = getAddedLineIndexes({
        hunks: region,
    });
    const regionFits = region.every((hunk) => {
        return (
            hunk.oldCount === 0 ||
            hunk.newCount === 0 ||
            indentFits({
                state,
                oldStart: hunk.oldStart,
                oldCount: hunk.oldCount,
                replacement: state.newLines.slice(hunk.newStart, hunk.newStart + hunk.newCount),
            })
        );
    });
    if (
        regionFits &&
        region.every((hunk) => {
            return (
                stripWhitespace(
                    state.oldLines.slice(hunk.oldStart, hunk.oldStart + hunk.oldCount),
                ) ===
                stripWhitespace(state.newLines.slice(hunk.newStart, hunk.newStart + hunk.newCount))
            );
        })
    ) {
        return {
            keepAdded: hunkNew,
            dropRemoved: hunkOld,
            insertAtRemoved: [],
            stagedCount: region.length,
        };
    } else if (!hunkOld.length || !hunkNew.length) {
        return emptyPlan;
    }
    const oldStart = first.oldStart;
    const newStart = first.newStart;
    const newLines = state.newLines.slice(newStart, last.newStart + last.newCount);
    const runs = findMatchingRuns({
        oldLines: state.oldLines.slice(oldStart, last.oldStart + last.oldCount),
        newLines,
        startableOld: new Set(hunkOld.map((index) => index - oldStart)),
        unchanged: region.slice(1).map((hunk, index) => {
            const previous = assertWrap.isDefined(region[index]);
            const oldEnd = previous.oldStart + previous.oldCount;
            const newEnd = previous.newStart + previous.newCount;
            return {
                oldStart: oldEnd - oldStart,
                oldCount: hunk.oldStart - oldEnd,
                newStart: newEnd - newStart,
                newCount: hunk.newStart - newEnd,
            };
        }),
        isUsable(run) {
            return indentFits({
                state,
                oldStart: oldStart + run.oldStart,
                oldCount: run.oldCount,
                replacement: newLines.slice(run.newStart, run.newStart + run.newCount),
            });
        },
    });
    return {
        keepAdded: [],
        dropRemoved: runs.flatMap((run) => {
            return createArray(run.oldCount, (offset) => oldStart + run.oldStart + offset);
        }),
        insertAtRemoved: runs.map((run) => {
            return [
                oldStart + run.oldStart,
                newLines.slice(run.newStart, run.newStart + run.newCount),
            ];
        }),
        stagedCount: runs.length ? 1 : 0,
    };
}

function stageWhitespaceHunks({git, state}: Readonly<{git: RepoGit; state: TrackedFileState}>) {
    const plans = groupHunksIntoRegions(state).map((region) => {
        return planRegion({
            state,
            region,
        });
    });
    const keepAdded = new Set(plans.flatMap((plan) => plan.keepAdded));
    const dropRemoved = new Set(plans.flatMap((plan) => plan.dropRemoved));
    if (!keepAdded.size && !dropRemoved.size) {
        return;
    }
    const target = buildTarget({
        state,
        keepAdded,
        dropRemoved,
        insertAtRemoved: new Map(plans.flatMap((plan) => plan.insertAtRemoved)),
    });
    if (target) {
        stageRebuiltFile({
            git,
            state,
            target,
        });
    }
}

/**
 * Stages whitespace-only changes: hunks whose removed and added text is identical once whitespace
 * is stripped (blank lines, indentation, tabs against spaces, trailing spaces, line endings) and
 * trailing commas before a closing bracket are dropped, which formatters add and remove when
 * re-wrapping a call. Inside a hunk that also has real changes, each run of removed lines that
 * equals a run of added lines the same way is staged on its own, so a re-wrapped call next to an
 * edit doesn't hide in the edit's hunk. A deleted file whose committed content was only whitespace
 * and comments is staged as deleted.
 *
 * Considers every changed tracked file, `alwaysReview` files included: a re-indented schema is
 * still nothing for the reviewer to read. Whitespace inside a string literal counts as content, and
 * files where whitespace is significant (Python, YAML, Markdown, Makefiles) are skipped.
 *
 * @category Util
 */
export const whitespaceOnlyRule: Rule = {
    name: 'generic/whitespace-only',
    phase: RulePhase.Final,
    commitMessage: 'Commit whitespace-only changes',
    run({git}) {
        const states = loadTrackedFileStates({
            git,
            paths: listChangedFiles({
                git,
                extensions: [],
                excludePathspecs: [],
            }).filter((path) => {
                return !whitespaceSignificantSuffixes.some((suffix) => path.endsWith(suffix));
            }),
        });
        const deletedPaths = states
            .filter((state) => {
                return !git.fileExists(state.path) && isWhitespaceOrCommentsOnly(state.oldLines);
            })
            .map((state) => state.path);
        deletedPaths.forEach((path) => {
            git.run([
                'rm',
                '--cached',
                '--quiet',
                '--',
                path,
            ]);
        });
        states
            .filter((state) => !deletedPaths.includes(state.path))
            .forEach((state) => {
                stageWhitespaceHunks({
                    git,
                    state,
                });
            });
    },
};
