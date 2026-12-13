import {assertWrap} from '@augment-vir/assert';
import {escapeStringForRegExp, removeDuplicates} from '@augment-vir/common';
import {dirname, join} from 'node:path';
import {
    getRemovedLineIndexes,
    listChangedFiles,
    loadFileState,
    type FileState,
    type Hunk,
} from '../../git/file-state.js';
import {type RepoGit} from '../../git/repo-git.js';
import {stageRebuiltFile} from '../../git/stage-rebuilt-file.js';
import {wordExistsAt} from '../../git/word-search.js';
import {
    codeTokenPattern,
    isIdentifier,
    stripComments,
    tokenizeCode,
} from '../engine/code-tokens.js';
import {getLineIndexes, isWordMentioned} from '../engine/declarations.js';
import {parseImports} from '../engine/imports.js';
import {buildReviewNote, pluralize} from '../engine/review-note.js';
import {RulePhase, type Rule} from '../rule-shapes.js';
import {getIndent, getLineAt} from './staged-lines.js';

type Rename = {
    from: string;
    to: string;
};

type LinePair = {
    path: string;
    oldIndex: number;
    oldLine: string;
    newIndex: number;
    newLine: string;
};

type RenameGroup = {
    rename: Rename;
    pairs: LinePair[];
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

/** The single identifier rename that turns `removed` into `added`, if that is the only difference. */
function findRenameBetween({removed, added}: Readonly<{removed: string; added: string}>) {
    const before = splitLinePieces(removed).map((piece) => piece.text);
    const after = splitLinePieces(added).map((piece) => piece.text);
    if (before.length !== after.length) {
        return undefined;
    }
    const differences = before
        .map((from, index) => {
            return {
                from,
                to: assertWrap.isDefined(after[index]),
            };
        })
        .filter(({from, to}) => from !== to);
    const [first] = differences;
    return first &&
        differences.every(({from, to}) => {
            return isIdentifier(from) && isIdentifier(to) && from === first.from && to === first.to;
        })
        ? first
        : undefined;
}

/**
 * `line` with every code token equal to `rename.from` swapped for `rename.to`, inside a template
 * literal's interpolations as well. A quoted string is one token and a template's literal text one
 * piece, so an occurrence in either is left alone. Every other occurrence on the line belongs to
 * the same rename: the candidate only qualified because the old word is gone from every changed
 * file apart from its own exports.
 */
function renameInLine(line: string, rename: Readonly<Rename>) {
    return splitLinePieces(line)
        .filter((piece) => piece.isCode && piece.text === rename.from)
        .reduceRight((text, piece) => {
            return `${text.slice(0, piece.index)}${rename.to}${text.slice(piece.index + rename.from.length)}`;
        }, line);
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

/** Whether `word` appears as a code identifier (comments and string literals ignored). */
function usesIdentifier(lines: ReadonlyArray<string>, word: string) {
    return tokenizeCode(stripComments(lines.join(''))).includes(word);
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

/** The first unused added line in the hunk that is a rename of the removed line at `oldIndex`. */
function findPairInHunk({
    state,
    hunk,
    oldIndex,
    usedNewIndexes,
}: Readonly<{
    state: FileState;
    hunk: Hunk;
    oldIndex: number;
    usedNewIndexes: ReadonlyArray<number>;
}>) {
    const oldLine = getLineAt(state.oldLines, oldIndex);
    for (const newIndex of getLineIndexes({
        start: hunk.newStart,
        end: hunk.newStart + hunk.newCount,
    })) {
        const newLine = getLineAt(state.newLines, newIndex);
        const rename = usedNewIndexes.includes(newIndex)
            ? undefined
            : findRenameBetween({
                  removed: oldLine,
                  added: newLine,
              });
        if (rename) {
            return {
                rename,
                pair: {
                    path: state.path,
                    oldIndex,
                    oldLine,
                    newIndex,
                    newLine,
                },
            };
        }
    }
    return undefined;
}

function collectRenames(states: ReadonlyArray<FileState>) {
    const found = states.flatMap((state) => {
        return state.hunks.flatMap((hunk) => {
            if (!hunk.oldCount || !hunk.newCount) {
                return [];
            }
            return getLineIndexes({
                start: hunk.oldStart,
                end: hunk.oldStart + hunk.oldCount,
            }).reduce<Array<{rename: Rename; pair: LinePair}>>((hunkFound, oldIndex) => {
                const match = findPairInHunk({
                    state,
                    hunk,
                    oldIndex,
                    usedNewIndexes: hunkFound.map(({pair}) => pair.newIndex),
                });
                return match
                    ? [
                          ...hunkFound,
                          match,
                      ]
                    : hunkFound;
            }, []);
        });
    });
    return found.reduce<RenameGroup[]>((groups, {rename, pair}) => {
        function isSameRename(group: Readonly<RenameGroup>) {
            return group.rename.from === rename.from && group.rename.to === rename.to;
        }
        return groups.some(isSameRename)
            ? groups.map((group) => {
                  return isSameRename(group)
                      ? {
                            rename,
                            pairs: [
                                ...group.pairs,
                                pair,
                            ],
                        }
                      : group;
              })
            : [
                  ...groups,
                  {
                      rename,
                      pairs: [
                          pair,
                      ],
                  },
              ];
    }, []);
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
    return pairs.find((pair) => introductions.some((pattern) => pattern.test(pair.newLine)));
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
                    const line = renameInLine(pair.oldLine, rename);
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

/** Counts the removed lines that mention the old name but aren't one of the rename's pure pairs. */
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
                return (
                    !pureOldIndexes.includes(index) &&
                    isWordMentioned([getLineAt(state.oldLines, index)], rename.from)
                );
            }).length
        );
    }, 0);
}

function commitRename({
    git,
    rename,
    excludePathspecs,
}: Readonly<{git: RepoGit; rename: Rename; excludePathspecs: ReadonlyArray<string>}>) {
    /**
     * Every commit this rule makes shifts the line numbers of the files it touched, so pairs from
     * before an earlier commit point at the wrong old lines. Recomputing per rename is what keeps
     * the later commits from dropping a neighboring line.
     */
    const states = loadTrackedStates({
        git,
        excludePathspecs,
    });
    const pairs = collectRenames(states)
        .filter((group) => group.rename.from === rename.from && group.rename.to === rename.to)
        .flatMap((group) => group.pairs);
    const mixedLineCount = countMixedLines({
        states,
        pairs,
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
        '--no-verify',
        '-m',
        `Rename ${rename.from} to ${rename.to}`,
        '-m',
        body,
    ]);
}

/**
 * Commits identifier renames, one commit per rename, for lines whose only change is one identifier
 * swapped for another.
 *
 * Within every hunk of every changed tracked file, each removed line is compared token by token
 * with each added line. When the two differ only in identifier tokens and every differing pair is
 * the same `old -> new`, that pair of lines is a rename candidate. A rename qualifies when `old`
 * appears nowhere as an identifier in the new content of any changed file (comments and strings do
 * not count) outside its own `export` declaration and `export {...}` statements, and `new` appeared
 * nowhere, in the review base, in a changed file or in a file a changed file imports, so it is a
 * complete rename of one thing rather than a swap to some other identifier already reachable there
 * (another export of an imported module, or a sibling property of an imported object) or a second
 * variable being introduced. The old name's export may stay because a change can add the new name
 * beside it rather than replace it, moving every use over while the old export lives on for code
 * outside the change; any other surviving read of the old name still rejects the rename. Unrelated
 * files may still use either word for something of their own: the old word for a local variable
 * elsewhere, and the new word for a property of some other element's state, which is why the base
 * check follows the changed files' own imports rather than the whole tree. A line that renamed the
 * identifier and changed something else stays for review; the commit body counts those.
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
        collectRenames(states)
            .filter(({rename}) => {
                const isStillUsed = states.some((state) => {
                    return usesIdentifier(
                        withoutExportsOf(state.newLines, rename.from),
                        rename.from,
                    );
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
            })
            .toSorted((left, right) => right.pairs.length - left.pairs.length)
            .forEach(({rename}) => {
                commitRename({
                    git,
                    rename,
                    excludePathspecs,
                });
            });
    },
};
