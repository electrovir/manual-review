import {assertWrap} from '@augment-vir/assert';
import {createArray, escapeStringForRegExp} from '@augment-vir/common';
import {
    buildTarget,
    getAddedLineIndexes,
    getRemovedLineIndexes,
    listChangedFiles,
    loadFileState,
    type FileState,
    type Hunk,
} from '../../git/file-state.js';
import {stageRebuiltFile} from '../../git/stage-rebuilt-file.js';
import {findRegexEnd, isRegexStart} from '../engine/code-scanning.js';
import {isIdentifier, tokenizeLine} from '../engine/code-tokens.js';
import {RulePhase, type Rule} from '../rule-shapes.js';

/** A line comment, block comment, or string, where an unterminated one runs to its line or file end. */
const nonCodePattern =
    // eslint-disable-next-line sonarjs/regex-complexity -- one alternation per kind of non-code
    /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:[^'\\\n]|\\[\s\S])*'?|"(?:[^"\\\n]|\\[\s\S])*"?|`(?:[^`\\]|\\[\s\S])*`?/y;

/** The index just past the comment, string, or regex literal that starts at `index`, if one does. */
function findNonCodeEnd(text: string, index: number) {
    nonCodePattern.lastIndex = index;
    const match = nonCodePattern.exec(text);
    if (match) {
        return index + match[0].length;
    }
    return text[index] === '/' && isRegexStart(text, index)
        ? findRegexEnd(text, index) + 1
        : undefined;
}

/**
 * The text with every string, template, regex, and comment character blanked. Offsets and newlines
 * are kept.
 */
function maskNonCode(text: string) {
    const masked = text.split('');
    for (let index = 0; index < text.length; ) {
        const end = findNonCodeEnd(text, index);
        if (end == undefined) {
            index += 1;
            continue;
        }
        masked.fill(' ', index, Math.min(end, text.length));
        index = end;
    }
    return masked.map((character, index) => (text[index] === '\n' ? '\n' : character)).join('');
}

/**
 * The identifier `added` puts in an `AND: [...]` entry where `removed` spread it, if that is the
 * only change.
 */
function findSwappedIdentifier({removed, added}: Readonly<{removed: string; added: string}>) {
    const before = tokenizeLine(removed);
    const after = tokenizeLine(added);
    /**
     * `tokenizeLine` splits `...` into three `.` tokens, so a spread of `name` is four tokens and
     * its `AND: [name` replacement is four too.
     */
    return createArray(Math.max(before.length - 3, 0), (index) => index).flatMap((index) => {
        const name = assertWrap.isDefined(before[index + 3]);
        const opensEntry =
            index === 0 ||
            [
                '{',
                ',',
            ].includes(assertWrap.isDefined(before[index - 1]));
        if (
            !opensEntry ||
            before.slice(index, index + 3).join('') !== '...' ||
            !isIdentifier(name) ||
            before.slice(0, index).join(' ') !== after.slice(0, index).join(' ')
        ) {
            return [];
        }
        const close = after[index + 4] === ',' ? index + 5 : index + 4;
        return after.slice(index, index + 4).join(' ') === `AND : [ ${name}` &&
            after[close] === ']' &&
            after.slice(close + 1).join(' ') === before.slice(index + 4).join(' ')
            ? [name]
            : [];
    })[0];
}

/** Index of the bracket that opens the innermost bracket pair around `at`. */
function findEnclosingOpener(code: string, at: number) {
    return createArray(at, (offset) => at - 1 - offset).reduce<{
        depth: number;
        opener: number | undefined;
    }>(
        (state, index) => {
            const char = code.charAt(index);
            if (state.opener != undefined) {
                return state;
            } else if (')]}'.includes(char)) {
                return {
                    ...state,
                    depth: state.depth + 1,
                };
            } else if ('([{'.includes(char)) {
                return state.depth === 0
                    ? {
                          ...state,
                          opener: index,
                      }
                    : {
                          ...state,
                          depth: state.depth - 1,
                      };
            } else {
                return state;
            }
        },
        {
            depth: 0,
            opener: undefined,
        },
    ).opener;
}

/** The object's own text between its braces, with everything inside nested brackets blanked. */
function readTopLevelObjectText({
    text,
    code,
    opener,
}: Readonly<{
    text: string;
    code: string;
    opener: number;
}>) {
    return createArray(code.length - opener - 1, (offset) => opener + 1 + offset).reduce(
        (state, index) => {
            const char = code.charAt(index);
            if (state.isDone) {
                return state;
            } else if ('([{'.includes(char)) {
                return {
                    ...state,
                    depth: state.depth + 1,
                    kept: `${state.kept} `,
                };
            } else if (')]}'.includes(char)) {
                return state.depth === 0
                    ? {
                          ...state,
                          isDone: true,
                      }
                    : {
                          ...state,
                          depth: state.depth - 1,
                      };
            } else {
                return {
                    ...state,
                    kept: state.kept + (state.depth === 0 ? text.charAt(index) : ' '),
                };
            }
        },
        {
            depth: 0,
            isDone: false,
            kept: '',
        },
    ).kept;
}

/**
 * Whether the spread of `name` on old line `lineIndex` sits directly inside an object literal that
 * has no `AND` key yet.
 */
function isSpreadInObjectWithoutAnd({
    oldLines,
    lineIndex,
    name,
}: Readonly<{
    oldLines: ReadonlyArray<string>;
    lineIndex: number;
    name: string;
}>) {
    const text = oldLines.join('');
    const code = maskNonCode(text);
    const lineStart = oldLines.slice(0, lineIndex).join('').length;
    const spreads = [
        ...code
            .slice(lineStart, lineStart + assertWrap.isDefined(oldLines[lineIndex]).length)
            .matchAll(
                new RegExp(String.raw`\.\.\.\s*${escapeStringForRegExp(name)}(?![\w$])`, 'g'),
            ),
    ];
    if (spreads.length !== 1) {
        return false;
    }
    const opener = findEnclosingOpener(
        code,
        lineStart + assertWrap.isDefined(assertWrap.isDefined(spreads[0]).index),
    );
    if (opener == undefined || code[opener] !== '{') {
        return false;
    }
    return !/(?:^|[{,])\s*(?:AND|'AND'|"AND")\s*(?:[:,}]|$)/.test(
        readTopLevelObjectText({
            text,
            code,
            opener,
        }),
    );
}

/**
 * The spread-to-`AND` swap at the start or the end of a hunk, if there is one that may stage. The
 * swap must open or close the hunk on both sides, so a neighboring edit in the same hunk stays for
 * review while the swap still stages in the spread's place.
 */
function findSwap(state: Readonly<FileState>, hunk: Readonly<Hunk>) {
    const removed = [
        ...getRemovedLineIndexes({
            hunks: [
                hunk,
            ],
        }),
    ];
    const added = getAddedLineIndexes({
        hunks: [
            hunk,
        ],
    });
    const match = [
        1,
        3,
    ]
        .flatMap((runLength) => {
            return added.length < runLength
                ? []
                : [
                      {
                          removedIndex: removed[0],
                          run: added.slice(0, runLength),
                      },
                      {
                          removedIndex: removed.at(-1),
                          run: added.slice(-runLength),
                      },
                  ];
        })
        .find(({removedIndex, run}) => {
            if (removedIndex == undefined) {
                return false;
            }
            const name = findSwappedIdentifier({
                removed: assertWrap.isDefined(state.oldLines[removedIndex]),
                added: run.map((index) => assertWrap.isDefined(state.newLines[index])).join(''),
            });
            return (
                name != undefined &&
                isSpreadInObjectWithoutAnd({
                    oldLines: state.oldLines,
                    lineIndex: removedIndex,
                    name,
                })
            );
        });
    if (match?.removedIndex == undefined) {
        return undefined;
    }
    return {
        removedIndex: match.removedIndex,
        addedLines: match.run.map((index) => assertWrap.isDefined(state.newLines[index])),
    };
}

/**
 * Stages a spread of one identifier inside an object literal that became that object's `AND` entry,
 * the Prisma where-fragment cleanup: `{...currentWhere, id}` becoming `{AND: [currentWhere], id}`,
 * on one line or with the entry wrapped over three.
 *
 * Only the exact swap stages: the same identifier on both sides, nothing else changed on those
 * lines, the spread sitting directly inside `{...}`, and that object having no `AND` key of its own
 * before, which the new entry would overwrite.
 *
 * @category Util
 */
export const spreadsMovedIntoAndRule: Rule = {
    name: 'prisma/spreads-moved-into-and',
    phase: RulePhase.Cleanup,
    commitMessage: 'Commit where spreads moved into AND',
    run({git, excludePathspecs}) {
        listChangedFiles({
            git,
            excludePathspecs,
        }).forEach((path) => {
            const state = loadFileState(git, path);
            if (state?.blobHash == undefined) {
                return;
            }
            const swaps = state.hunks.flatMap((hunk) => findSwap(state, hunk) || []);
            if (!swaps.length) {
                return;
            }
            const target = buildTarget({
                state,
                keepAdded: new Set(),
                dropRemoved: new Set(swaps.map((swap) => swap.removedIndex)),
                insertAtRemoved: new Map(
                    swaps.map((swap) => {
                        return [
                            swap.removedIndex,
                            swap.addedLines,
                        ];
                    }),
                ),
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
