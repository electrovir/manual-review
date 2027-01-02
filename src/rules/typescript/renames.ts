import {assertWrap} from '@augment-vir/assert';
import {escapeStringForRegExp, removeDuplicates} from '@augment-vir/common';
import {dirname, join} from 'node:path';
import {
    getRemovedLineIndexes,
    listChangedFiles,
    loadFileState,
    splitLines,
    type FileState,
    type Hunk,
} from '../../git/file-state.js';
import {type RepoGit} from '../../git/repo-git.js';
import {stageRebuiltFile} from '../../git/stage-rebuilt-file.js';
import {wordExistsAt} from '../../git/word-search.js';
import {
    blankComments,
    codeTokenPattern,
    isIdentifier,
    stripComments,
    tokenizeCode,
} from '../engine/code-tokens.js';
import {getLineIndexes, isWordMentioned} from '../engine/declarations.js';
import {parseImports} from '../engine/imports.js';
import {buildReviewNote, isReviewNote, pluralize} from '../engine/review-note.js';
import {RulePhase, type Rule} from '../rule-shapes.js';
import {getIndent, getLineAt} from './staged-lines.js';

type Rename = {
    from: string;
    to: string;
};

type LinePair = {
    path: string;
    renames: Rename[];
    oldIndex: number;
    /** The base line as written, which the commit rewrites. */
    oldLine: string;
    /** `oldLine` with its comments blanked, which the renames were read from. */
    oldCode: string;
    newIndex: number;
    newCode: string;
};

type Piece = {
    text: string;
    index: number;
    isCode: boolean;
};

/** The index of the `}` that closes an interpolation opened at `from`. */
function findInterpolationEnd(text: string, from: number) {
    for (let index = from, depth = 0; index < text.length; index++) {
        if (text[index] === '{') {
            depth += 1;
        } else if (text[index] === '}') {
            if (depth === 0) {
                return index;
            }
            depth -= 1;
        }
    }
    return text.length;
}

/**
 * A template literal's pieces: its `${...}` interpolations tokenized as the code they are, and the
 * literal text around them kept whole. An element's markup lives in a template literal, so a name
 * read inside one is a plain read like any other, while a reworded label between interpolations
 * stays a single piece and never reads as a rename.
 *
 * Mutually recursive with {@link splitLinePieces}, so its return type can't be inferred.
 */
function splitTemplatePieces(text: string, offset: number): Piece[] {
    const start = text.indexOf('${');
    if (start < 0) {
        return [
            {
                text,
                index: offset,
                isCode: false,
            },
        ];
    }
    const end = findInterpolationEnd(text, start + 2);
    return [
        {
            text: text.slice(0, start + 2),
            index: offset,
            isCode: false,
        },
        ...splitLinePieces(text.slice(start + 2, end), offset + start + 2),
        {
            text: '}',
            index: offset + end,
            isCode: false,
        },
        ...(end + 1 < text.length
            ? splitTemplatePieces(text.slice(end + 1), offset + end + 1)
            : []),
    ];
}

/**
 * Code tokens of `line`, with every template literal opened up by {@link splitTemplatePieces}.
 * Mutually recursive with it, so its return type can't be inferred.
 */
function splitLinePieces(line: string, offset = 0): Piece[] {
    return [
        ...line.matchAll(codeTokenPattern),
    ].flatMap((match) => {
        const index = offset + match.index;
        return match[0].startsWith('`')
            ? splitTemplatePieces(match[0], index)
            : [
                  {
                      text: match[0],
                      index,
                      isCode: true,
                  },
              ];
    });
}

function toRenameKey({from, to}: Readonly<Rename>) {
    return `${from} ${to}`;
}

function includesRename({
    renames,
    rename,
}: Readonly<{renames: ReadonlyArray<Rename>; rename: Rename}>) {
    return renames.some((candidate) => toRenameKey(candidate) === toRenameKey(rename));
}

/**
 * The distinct identifier renames that turn `removed` into `added`, or an empty array when the two
 * lines differ in anything but identifier swaps (or not at all).
 */
function findRenamesBetween({removed, added}: Readonly<{removed: string; added: string}>) {
    const before = splitLinePieces(removed).map((piece) => piece.text);
    const after = splitLinePieces(added).map((piece) => piece.text);
    if (before.length !== after.length) {
        return [];
    }
    const differences = before
        .map((from, index) => {
            return {
                from,
                to: assertWrap.isDefined(after[index]),
            };
        })
        .filter(({from, to}) => from !== to);
    return differences.every(({from, to}) => isIdentifier(from) && isIdentifier(to))
        ? removeDuplicates(differences, toRenameKey)
        : [];
}

/**
 * The pair's old line with `rename` applied only at the tokens its new line renamed, so every other
 * swap on the line waits for its own commit. Applied by position rather than to every occurrence of
 * the old word: one old word can go to two new names on the same line (a variable and the renamed
 * Prisma model's client accessor), and a member read of the old word can stay beside the renamed
 * binding.
 */
function applyRename({pair, rename}: Readonly<{pair: LinePair; rename: Rename}>) {
    const after = splitLinePieces(pair.newCode);
    return splitLinePieces(pair.oldCode)
        .filter((piece, index) => piece.text === rename.from && after[index]?.text === rename.to)
        .reduceRight((text, piece) => {
            return `${text.slice(0, piece.index)}${rename.to}${text.slice(piece.index + rename.from.length)}`;
        }, pair.oldLine);
}

function loadTrackedStates({
    git,
    excludePathspecs,
}: Readonly<{git: RepoGit; excludePathspecs: ReadonlyArray<string>}>) {
    return listChangedFiles({
        git,
        excludePathspecs,
    }).flatMap((path) => {
        const state = loadFileState(git, path);
        return state?.blobHash == undefined ? [] : [state];
    });
}

function withoutExportsOf(lines: ReadonlyArray<string>, word: string) {
    const declaration = new RegExp(
        String.raw`^\s*export\s+(?:declare\s+)?(?:default\s+)?(?:async\s+)?(?:abstract\s+)?(?:const|let|var|function\*?|class|enum|type|interface)\s+${escapeStringForRegExp(word)}(?![\w$])`,
    );
    const exportStatementLines = new Set(
        lines.flatMap((line, start) => {
            if (!/^\s*export\s+(?:type\s+)?\{/.test(line)) {
                return [];
            }
            const end = lines.findIndex(
                (candidate, index) => index >= start && candidate.trimEnd().endsWith(';'),
            );
            return getLineIndexes({
                start,
                end: end < 0 ? lines.length : end + 1,
            });
        }),
    );
    return lines.filter(
        (line, index) => !exportStatementLines.has(index) && !declaration.test(line),
    );
}

/**
 * Whether `word` appears as a code identifier (comments and string literals ignored), other than as
 * a member read (`request.word`) or an object key (`{word: value}`). Those name a property of some
 * other object, such as an API request field that keeps the old name, not the renamed binding.
 */
function usesIdentifier(lines: ReadonlyArray<string>, word: string) {
    const tokens = tokenizeCode(stripComments(lines.join('')));
    return tokens.some((token, index) => {
        const previous = tokens[index - 1];
        const isKey =
            tokens[index + 1] === ':' &&
            [
                '{',
                ',',
                ';',
            ].includes(previous || '');
        return token === word && previous !== '.' && !isKey;
    });
}

/**
 * The base files the new name could already be reaching the changed code from: the changed files
 * themselves plus every file they import. A relative specifier resolves against the importing file;
 * a package subpath (`@example/common/src/data/thing.js`) keeps everything after the package name
 * and matches any base file ending in it, since the package directory is not derivable from the
 * specifier alone. A specifier naming no file in the base tree (a dependency, a bare module)
 * contributes nothing.
 */
function findReachablePaths({
    git,
    states,
    reviewBase,
}: Readonly<{git: RepoGit; states: ReadonlyArray<FileState>; reviewBase: string}>) {
    const baseFiles = git.runNulSeparated([
        'ls-tree',
        '-r',
        '-z',
        '--name-only',
        reviewBase,
    ]);
    const imported = states.flatMap((state) => {
        return parseImports(state.newLines).flatMap((statement) => {
            const specifier = statement.specifier.slice(1, -1);
            if (!specifier.endsWith('.js')) {
                return [];
            }
            const sourcePath = `${specifier.slice(0, -'.js'.length)}.ts`;
            if (sourcePath.startsWith('.')) {
                const resolved = join(dirname(state.path), sourcePath);
                return baseFiles.filter((path) => path === resolved);
            }
            const subPath = sourcePath.replace(/^(@[^/]+\/)?[^/]+\//, '');
            return baseFiles.filter((path) => path === subPath || path.endsWith(`/${subPath}`));
        });
    });
    return removeDuplicates([
        ...states.map((state) => state.path),
        ...imported,
    ]);
}

/**
 * The hunk's removed lines paired with the added lines they turn into through renames that
 * `isAccepted` approves. Pairs needing the fewest swaps claim their lines first, so a removed line
 * one rename away from an added line gets it before an unrelated line of the same shape that
 * happens to differ from it in several names.
 */
function pairHunkLines({
    state,
    code,
    hunk,
    isAccepted,
}: Readonly<{
    state: FileState;
    code: Readonly<{oldLines: ReadonlyArray<string>; newLines: ReadonlyArray<string>}>;
    hunk: Hunk;
    isAccepted: (renames: ReadonlyArray<Rename>) => boolean;
}>) {
    return getLineIndexes({
        start: hunk.oldStart,
        end: hunk.oldStart + hunk.oldCount,
    })
        .flatMap((oldIndex) => {
            return getLineIndexes({
                start: hunk.newStart,
                end: hunk.newStart + hunk.newCount,
            }).flatMap((newIndex): LinePair[] => {
                const oldCode = getLineAt(code.oldLines, oldIndex);
                const newCode = getLineAt(code.newLines, newIndex);
                const renames = findRenamesBetween({
                    removed: oldCode,
                    added: newCode,
                });
                return renames.length && isAccepted(renames)
                    ? [
                          {
                              path: state.path,
                              renames,
                              oldIndex,
                              oldLine: getLineAt(state.oldLines, oldIndex),
                              oldCode,
                              newIndex,
                              newCode,
                          },
                      ]
                    : [];
            });
        })
        .toSorted((left, right) => left.renames.length - right.renames.length)
        .reduce<LinePair[]>((taken, candidate) => {
            return taken.some((pair) => {
                return pair.oldIndex === candidate.oldIndex || pair.newIndex === candidate.newIndex;
            })
                ? taken
                : [
                      ...taken,
                      candidate,
                  ];
        }, []);
}

/**
 * Every line pair in the changed files whose renames `isAccepted` approves. The lines are compared
 * with their comments blanked: a reworded comment is a run of word swaps that would otherwise read
 * as renames.
 */
function collectPairs({
    states,
    isAccepted,
}: Readonly<{
    states: ReadonlyArray<FileState>;
    isAccepted: (renames: ReadonlyArray<Rename>) => boolean;
}>) {
    return states.flatMap((state) => {
        const code = {
            oldLines: splitLines(blankComments(state.oldLines.join(''))),
            newLines: splitLines(blankComments(state.newLines.join(''))),
        };
        return state.hunks.flatMap((hunk) => {
            return pairHunkLines({
                state,
                code,
                hunk,
                isAccepted,
            });
        });
    });
}

function selectPairsOf({
    pairs,
    rename,
}: Readonly<{pairs: ReadonlyArray<LinePair>; rename: Rename}>) {
    return pairs.filter((pair) => {
        return includesRename({
            renames: pair.renames,
            rename,
        });
    });
}

/**
 * The pair whose new line introduces the renamed identifier: declares it, binds it as a parameter,
 * or writes it as an object key. Undefined when every pure-rename line merely reads the name, which
 * is what a renamed property looks like when the object it belongs to was committed by an earlier
 * rule. The note has to sit on an introduction: dropped above a `.name` in the middle of a member
 * chain it reads as corrupted code and claims a rename this commit cannot show.
 */
function findIntroductionPair({
    rename,
    pairs,
}: Readonly<{
    rename: Rename;
    pairs: ReadonlyArray<LinePair>;
}>) {
    const name = escapeStringForRegExp(rename.to);
    const introductions = [
        new RegExp(
            String.raw`(?<![{,]\s*)\b(?:const|let|var|function|class|enum|type|interface)\s+${name}\b`,
        ),
        new RegExp(String.raw`[(,]\s*(?:\.\.\.)?${name}\s*[,)=:?]`),
        new RegExp(String.raw`(?:^|[{,\s])${name}\s*:`),
    ];
    return pairs.find((pair) => introductions.some((pattern) => pattern.test(pair.newCode)));
}

/**
 * Writes the rename's pure line pairs into the index as the base lines with the word swapped, and
 * returns the paths it staged. Never the added line spliced in where the diff put it: a `-U0` hunk
 * that rewrites a whole block holds many removed and added lines at once, so its pair can sit
 * dozens of lines from the line it renames, and splicing there tears a multi-line call away from
 * its own body. A renamed line that also moved or was re-indented is committed where it was; the
 * move and the indentation stay in the working tree for review.
 */
function stageRename({
    git,
    rename,
    pairs,
    states,
}: Readonly<{
    git: RepoGit;
    rename: Rename;
    pairs: ReadonlyArray<LinePair>;
    states: ReadonlyArray<FileState>;
}>) {
    const notedPair = findIntroductionPair({
        rename,
        pairs,
    });
    return states
        .filter((state) => {
            const ownPairs = pairs.filter((pair) => pair.path === state.path);
            if (!ownPairs.length) {
                return false;
            }
            const substitutions = new Map(
                ownPairs.map((pair) => {
                    const line = applyRename({
                        pair,
                        rename,
                    });
                    const note =
                        notedPair?.path === state.path && notedPair.oldIndex === pair.oldIndex
                            ? [
                                  buildReviewNote(
                                      `${rename.to} was renamed from ${rename.from}.`,
                                      getIndent(line),
                                  ),
                              ]
                            : [];
                    return [
                        pair.oldIndex,
                        [
                            ...note,
                            line,
                        ],
                    ];
                }),
            );
            return stageRebuiltFile({
                git,
                state,
                target: state.oldLines.flatMap((line, index) => substitutions.get(index) || [line]),
            });
        })
        .map((state) => state.path);
}

/**
 * Counts the removed lines that mention the old name but aren't a pair of any qualified rename, so
 * no commit of this rule will take them.
 */
function countMixedLines({
    states,
    pairs,
    rename,
}: Readonly<{
    states: ReadonlyArray<FileState>;
    pairs: ReadonlyArray<LinePair>;
    rename: Rename;
}>) {
    return states.reduce((count, state) => {
        const pureOldIndexes = pairs
            .filter((pair) => pair.path === state.path)
            .map((pair) => pair.oldIndex);
        return (
            count +
            [...getRemovedLineIndexes(state)].filter((index) => {
                const line = getLineAt(state.oldLines, index);
                return (
                    !pureOldIndexes.includes(index) &&
                    !isReviewNote(line) &&
                    isWordMentioned([line], rename.from)
                );
            }).length
        );
    }, 0);
}

function commitRename({
    git,
    rename,
    isQualified,
    excludePathspecs,
}: Readonly<{
    git: RepoGit;
    rename: Rename;
    isQualified: (renames: ReadonlyArray<Rename>) => boolean;
    excludePathspecs: ReadonlyArray<string>;
}>) {
    /**
     * Every commit this rule makes shifts the line numbers of the files it touched, so pairs from
     * before an earlier commit point at the wrong old lines. Recomputing per rename is what keeps
     * the later commits from dropping a neighboring line.
     */
    const states = loadTrackedStates({
        git,
        excludePathspecs,
    });
    const renamedPairs = collectPairs({
        states,
        isAccepted: isQualified,
    });
    const pairs = selectPairsOf({
        pairs: renamedPairs,
        rename,
    });
    const mixedLineCount = countMixedLines({
        states,
        pairs: renamedPairs,
        rename,
    });
    const stagedPaths = stageRename({
        git,
        rename,
        pairs,
        states,
    });
    /* c8 ignore next 3: the pairs were just read from the index, so they only vanish if another process changes it mid-run */
    if (!stagedPaths.length) {
        return;
    }
    const body = [
        `${pluralize(pairs.length, 'line')} across ${pluralize(stagedPaths.length, 'file')}.`,
        mixedLineCount > 0
            ? `${pluralize(mixedLineCount, 'other line')} mentioning ${rename.from} also changed shape and ${mixedLineCount === 1 ? 'is' : 'are'} left for review.`
            : '',
        findIntroductionPair({
            rename,
            pairs,
        })
            ? ''
            : `Every line here only reads ${rename.to}; where it is declared is not part of this commit.`,
    ]
        .filter(Boolean)
        .join(' ');
    git.run([
        'commit',
        '--quiet',
        '-m',
        `Rename ${rename.from} to ${rename.to}`,
        '-m',
        body,
    ]);
}

/**
 * Commits identifier renames, one commit per rename, for lines whose only change is identifiers
 * swapped for others.
 *
 * Within every hunk of every changed tracked file, each removed line is compared token by token
 * with each added line. When the two differ only in identifier tokens, each distinct differing `old
 * -> new` pair is a rename candidate. A rename qualifies when `old` appears nowhere as an
 * identifier in the new content of any changed file (comments and strings do not count) outside its
 * own `export` declaration and `export {...}` statements, member reads (`request.old`), and object
 * keys (`{old: value}`), and `new` appeared nowhere, in the review base, in a changed file or in a
 * file a changed file imports, so it is a complete rename of one thing rather than a swap to some
 * other identifier already reachable there (another export of an imported module, or a sibling
 * property of an imported object) or a second variable being introduced. The old name's export may
 * stay because a change can add the new name beside it rather than replace it, moving every use
 * over while the old export lives on for code outside the change. Member reads and object keys may
 * stay because they name a property of some other object, such as an API request field that keeps
 * the old name; any other surviving read of the old name still rejects the rename. Unrelated files
 * may still use either word for something of their own: the old word for a local variable
 * elsewhere, and the new word for a property of some other element's state, which is why the base
 * check follows the changed files' own imports rather than the whole tree.
 *
 * A line pair is committed when every swap on it is a qualified rename. One line can carry several
 * (a variable and its type both renamed), so each rename's commit applies only its own swap, by
 * token position, and the line reaches its new form across those commits. The same old word can go
 * to two new names on one line, such as a variable and a renamed store accessor (`const shelf =
 * await store.shelf` becoming `const rack = await store.bookcase`); each is its own rename and its
 * own commit. Comments play no part: a reworded comment is never a rename, and a renamed line's
 * comment is committed as it was. A line that renamed identifiers and changed something else stays
 * for review; the commit body counts those.
 *
 * The commit also carries one `// REVIEW NOTE: <new> was renamed from <old>.` line above the line
 * that introduces the new identifier: its declaration, the parameter that binds it, or the object
 * key that writes it. When every renamed line only reads the name, the commit carries no note and
 * says so in its body instead. The working tree is untouched, so the note shows in the remaining
 * diff as a removed line.
 *
 * @category Util
 */
export const renamesRule: Rule = {
    name: 'typescript/renames',
    phase: RulePhase.PartialFiles,
    run({git, reviewBase, excludePathspecs}) {
        const states = loadTrackedStates({
            git,
            excludePathspecs,
        });
        const reachablePaths = findReachablePaths({
            git,
            states,
            reviewBase,
        });
        const qualified = removeDuplicates(
            collectPairs({
                states,
                isAccepted() {
                    return true;
                },
            }).flatMap(({renames}) => renames),
            toRenameKey,
        ).filter((rename) => {
            const isStillUsed = states.some((state) => {
                return usesIdentifier(withoutExportsOf(state.newLines, rename.from), rename.from);
            });
            return (
                !isStillUsed &&
                !wordExistsAt({
                    git,
                    ref: reviewBase,
                    word: rename.to,
                    paths: reachablePaths,
                })
            );
        });
        function isQualified(renames: ReadonlyArray<Rename>) {
            return renames.every((rename) => {
                return includesRename({
                    renames: qualified,
                    rename,
                });
            });
        }
        const renamedPairs = collectPairs({
            states,
            isAccepted: isQualified,
        });
        qualified
            .map((rename) => {
                return {
                    rename,
                    pairCount: selectPairsOf({
                        pairs: renamedPairs,
                        rename,
                    }).length,
                };
            })
            .filter(({pairCount}) => pairCount > 0)
            .toSorted((left, right) => right.pairCount - left.pairCount)
            .forEach(({rename}) => {
                commitRename({
                    git,
                    rename,
                    isQualified,
                    excludePathspecs,
                });
            });
    },
};
