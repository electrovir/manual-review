import {assert, check} from '@augment-vir/assert';
import {createArray, escapeStringForRegExp} from '@augment-vir/common';
import {commitTargets} from '../../git/commit-targets.js';
import {
    getRemovedLineIndexes,
    listChangedFiles,
    loadFileState,
    type FileState,
} from '../../git/file-state.js';
import {type RepoGit} from '../../git/repo-git.js';
import {listFilesMentioning, wordExistsInWorkingTree} from '../../git/word-search.js';
import {findFreeName, stripComments, tokenizeLine} from '../engine/code-tokens.js';
import {parseDeclarations, type Declaration} from '../engine/declarations.js';
import {buildReviewNote} from '../engine/review-note.js';
import {RulePhase, type Rule} from '../rule-shapes.js';
import {getIndent, getLineAt} from './staged-lines.js';

/** Share of a body line's words an added line must hold for the line to count as carried over. */
const lineMatchShare = 0.6;
/** Share of the function's body lines that must be carried over to the call site. */
const bodyMatchShare = 0.5;
const minimumMatchedLines = 2;

const constDeclarationStart = String.raw`^const\s+[A-Za-z_$][\w$]*\s*(?::[^=]+)?=\s*(?:async\s+)?`;

const functionHeaderPatterns = [
    /^(?:async\s+)?function\b/,
    new RegExp(String.raw`${constDeclarationStart}(?:function\b|\()`),
    new RegExp(String.raw`${constDeclarationStart}[A-Za-z_$][\w$]*\s*=>`),
];

const keywords: ReadonlyArray<string> = [
    'as',
    'async',
    'await',
    'break',
    'case',
    'catch',
    'class',
    'const',
    'continue',
    'default',
    'delete',
    'do',
    'else',
    'export',
    'extends',
    'false',
    'finally',
    'for',
    'function',
    'if',
    'import',
    'in',
    'instanceof',
    'let',
    'new',
    'null',
    'of',
    'return',
    'super',
    'switch',
    'this',
    'throw',
    'true',
    'try',
    'typeof',
    'undefined',
    'var',
    'void',
    'while',
    'yield',
];

type Inline = {
    declaration: Declaration;
    callLine: number;
    insertAt: number;
    indent: string;
    movedName: string;
};

function toWords(line: string) {
    return new Set(tokenizeLine(line).filter((token) => /^[\w$'"`]/.test(token)));
}

function buildMentionPattern(name: string, flags = '') {
    return new RegExp(String.raw`(?<![\w$.])${escapeStringForRegExp(name)}(?![\w$])`, flags);
}

function countMentions({line, name}: Readonly<{line: string; name: string}>) {
    return line.match(buildMentionPattern(name, 'g'))?.length ?? 0;
}

function declarationIndexes(declaration: Declaration) {
    return createArray(declaration.end - declaration.start, (offset) => declaration.start + offset);
}

/** New-file indexes of the lines the PR added within a function's length of its old call. */
function findAddedNearCall({
    state,
    declaration,
    callLine,
}: Readonly<{state: FileState; declaration: Declaration; callLine: number}>) {
    const callHunk = state.hunks.find((hunk) => {
        return hunk.oldStart <= callLine && callLine < hunk.oldStart + hunk.oldCount;
    });
    assert.isDefined(callHunk, 'The call line is a removed line, so a hunk holds it.');
    const span = declaration.end - declaration.start;
    const windowStart = callHunk.newStart - span;
    const windowEnd = callHunk.newStart + callHunk.newCount + span;
    return state.hunks
        .filter((hunk) => {
            return (
                hunk.newCount > 0 &&
                hunk.newStart < windowEnd &&
                hunk.newStart + hunk.newCount > windowStart
            );
        })
        .flatMap((hunk) => createArray(hunk.newCount, (offset) => hunk.newStart + offset));
}

/**
 * Whether enough of the function's body reappears among the lines the PR added around its call: a
 * body line is carried over when one added line holds most of its words. Lines of fewer than two
 * words (braces, `return (`) say nothing either way and are not counted.
 */
function isBodyCarriedOver({
    state,
    declaration,
    callLine,
}: Readonly<{state: FileState; declaration: Declaration; callLine: number}>) {
    const added = findAddedNearCall({
        state,
        declaration,
        callLine,
    }).map((index) => toWords(getLineAt(state.newLines, index)));
    const bodyLines = stripComments(
        state.oldLines.slice(declaration.start, declaration.end).join(''),
    )
        .split('\n')
        .map(toWords)
        .filter((lineWords) => lineWords.size >= 2);
    const matched = bodyLines.filter((lineWords) => {
        return added.some((addedWords) => {
            return (
                [...lineWords].filter((word) => addedWords.has(word)).length / lineWords.size >=
                lineMatchShare
            );
        });
    }).length;
    return matched >= minimumMatchedLines && matched >= bodyLines.length * bodyMatchShare;
}

/**
 * Names `lines` declare: `const`/`let`/`var`/`function`/`class` names and every word inside a
 * parameter list.
 */
function findDeclaredNames(lines: ReadonlyArray<string>) {
    const text = lines.join('');
    function findWords(match: RegExpMatchArray) {
        return Array.from(String(match[1]).matchAll(/[A-Za-z_$][\w$]*/g), ([word]) => word);
    }
    return [
        ...[
            ...text.matchAll(/\b(?:const|let|var|function\*?|class)\s+([A-Za-z_$][\w$]*)/g),
        ].flatMap((match) => match.slice(1, 2)),
        ...[...text.matchAll(/\b(?:const|let|var)\s*[{[]([^=;]*?)[}\]]\s*=/g)].flatMap(findWords),
        ...[...text.matchAll(/\(([^()]*)\)\s*(?::[^={]*?)?(?:=>|\{)/g)].flatMap(findWords),
    ].filter((name) => !keywords.includes(name));
}

/**
 * The first line of the statement holding `callLine`, skipping blank lines on the way up. A
 * statement can start after a line ending in `;` or `}`, or in a `{` that opens a block (`) {`, `=>
 * {`, `else {`); a `{` that opens an object literal (`= {`, `: {`, `({`) leaves the call inside an
 * expression, where a declaration cannot go.
 */
function findStatementStart({
    lines,
    callLine,
    floor,
}: Readonly<{lines: ReadonlyArray<string>; callLine: number; floor: number}>) {
    const aboveIndexes = createArray(
        Math.max(callLine - floor, 0),
        (offset) => callLine - 1 - offset,
    ).filter((index) => getLineAt(lines, index).trim() !== '');
    const boundaryOffset = aboveIndexes.findIndex((index) => {
        const trimmed = getLineAt(lines, index).trim();
        return (
            trimmed.endsWith(';') ||
            trimmed.endsWith('}') ||
            /(?:\)|=>|\belse|\btry|\bfinally|\bdo|^)\s*\{$/.test(trimmed)
        );
    });
    return (
        (boundaryOffset < 0 ? aboveIndexes : aboveIndexes.slice(0, boundaryOffset)).at(-1) ??
        callLine
    );
}

/**
 * Whether the PR's tree mentions `name` only on the lines it added at the call, and declares it
 * there: the inlined code reuses the function's name for a local, as in `const isLegacy = ...; if
 * (isLegacy)`.
 */
function isNameDeclaredByInline({
    git,
    state,
    declaration,
    callLine,
}: Readonly<{
    git: RepoGit;
    state: FileState;
    declaration: Declaration;
    callLine: number;
}>) {
    const files = listFilesMentioning(git, declaration.name);
    if (files.length !== 1 || files[0] !== state.path) {
        return false;
    }
    const near = findAddedNearCall({
        state,
        declaration,
        callLine,
    });
    const mentioned = state.newLines.flatMap((line, index) => {
        return countMentions({
            line,
            name: declaration.name,
        }) > 0
            ? [index]
            : [];
    });
    return (
        mentioned.every((index) => near.includes(index)) &&
        findDeclaredNames(mentioned.map((index) => getLineAt(state.newLines, index))).includes(
            declaration.name,
        )
    );
}

/**
 * Scope isn't analyzed: when the call site declares a name that the function reads from outside
 * itself, the moved function reads the call site's one.
 */
function findInline({
    git,
    state,
    declaration,
    declarations,
}: Readonly<{
    git: RepoGit;
    state: FileState;
    declaration: Declaration;
    declarations: ReadonlyArray<Declaration>;
}>): Inline | undefined {
    const removed = getRemovedLineIndexes(state);
    const declarationLines = state.oldLines.slice(declaration.start, declaration.end);
    if (
        !declarationLines.some((line) => {
            return functionHeaderPatterns.some((pattern) => pattern.test(line));
        }) ||
        !declarationLines.every((line, offset) => removed.has(declaration.start + offset))
    ) {
        return undefined;
    }
    const oldCode = stripComments(
        state.oldLines.join('').replace(/\/\*[\s\S]*?\*\//g, (comment) => {
            return comment.replace(/[^\n]/g, '');
        }),
    ).split('\n');
    const references = oldCode.flatMap((line, index) => {
        return index >= declaration.start && index < declaration.end
            ? []
            : createArray(
                  countMentions({
                      line,
                      name: declaration.name,
                  }),
                  () => index,
              );
    });
    const [callLine] = references;
    if (
        references.length !== 1 ||
        callLine == undefined ||
        !new RegExp(String.raw`(?<![\w$.])${escapeStringForRegExp(declaration.name)}\s*\(`).test(
            getLineAt(oldCode, callLine),
        ) ||
        !removed.has(callLine) ||
        getLineAt(state.oldLines, callLine).trimStart().startsWith('}')
    ) {
        return undefined;
    }
    const nameTaken = wordExistsInWorkingTree(git, declaration.name);
    if (
        (nameTaken &&
            !isNameDeclaredByInline({
                git,
                state,
                declaration,
                callLine,
            })) ||
        !isBodyCarriedOver({
            state,
            declaration,
            callLine,
        }) ||
        declarationLines.some((line) => (line.match(/(?<!\\)`/g)?.length ?? 0) % 2 === 1)
    ) {
        return undefined;
    }
    const enclosing = declarations.find((other) => other.start <= callLine && callLine < other.end);
    if (!enclosing) {
        return undefined;
    }
    const insertAt = findStatementStart({
        lines: state.oldLines,
        callLine,
        floor: enclosing.start + 1,
    });
    return {
        declaration,
        callLine,
        insertAt,
        indent: getIndent(state.oldLines[insertAt]),
        movedName: nameTaken
            ? findFreeName({
                  name: declaration.name,
                  isTaken(candidate) {
                      return (
                          state.oldLines.some((line) => {
                              return (
                                  countMentions({
                                      line,
                                      name: candidate,
                                  }) > 0
                              );
                          }) || wordExistsInWorkingTree(git, candidate)
                      );
                  },
              })
            : declaration.name,
    };
}

function buildMoveTarget({
    state,
    inlines,
}: Readonly<{state: FileState; inlines: ReadonlyArray<Inline>}>) {
    const dropped = inlines.flatMap(({declaration}) => {
        return state.oldLines[declaration.end]?.trim() === ''
            ? [
                  ...declarationIndexes(declaration),
                  declaration.end,
              ]
            : declarationIndexes(declaration);
    });
    const renamedLines = new Map(
        inlines.flatMap(({declaration, callLine, movedName}) => {
            return movedName === declaration.name
                ? []
                : [
                      ...declarationIndexes(declaration),
                      callLine,
                  ].map((index) => {
                      return [
                          index,
                          getLineAt(state.oldLines, index).replace(
                              buildMentionPattern(declaration.name, 'g'),
                              movedName,
                          ),
                      ] as const;
                  });
        }),
    );
    function getOldLine(index: number) {
        return renamedLines.get(index) ?? getLineAt(state.oldLines, index);
    }
    const inserts = inlines.reduce((blocks, {declaration, insertAt, indent, movedName}) => {
        return new Map([
            ...blocks,
            [
                insertAt,
                [
                    ...(blocks.get(insertAt) ?? []),
                    buildReviewNote(
                        `${declaration.name} was moved here from its top-level declaration.${
                            movedName === declaration.name
                                ? ''
                                : ` It is renamed to ${movedName} because the inlined code declares ${declaration.name}.`
                        } The rest of the diff inlines it into its one call below.`,
                        indent,
                    ),
                    ...declarationIndexes(declaration).map((index) => {
                        const line = getOldLine(index);
                        return line.trim() === '' ? line : `${indent}${line}`;
                    }),
                ],
            ],
        ]);
    }, new Map<number, string[]>());
    return state.oldLines.flatMap((line, index) => {
        return [
            ...(inserts.get(index) ?? []),
            ...(dropped.includes(index) ? [] : [getOldLine(index)]),
        ];
    });
}

/**
 * Commits a function the PR inlined as a move to its one call site. The PR deletes a top-level
 * `function name(...)` and writes its body out where the one call was, usually reshaped (an early
 * `return` turned into a condition, a doc comment turned into a body comment), so no line of it
 * survives verbatim and no move rule can lift it out. The commit carries the declaration unchanged,
 * re-indented to sit directly above the statement that calls it, with a review note on it. What is
 * left for review is the inline itself: the old declaration and the new code side by side at the
 * call site.
 *
 * A function is only treated as inlined when the lines the PR added around its call carry most of
 * its body, so one deleted and replaced by unrelated code stays for review as it is.
 *
 * A function is moved when it is a top-level, non-exported `function` or `const name = (...) =>
 * ...` whose every line the PR removed, whose one code reference in its file is a call on a line
 * the PR changed (mentions in comments do not count), and which holds no multi-line template
 * literal (re-indenting one changes the string). Its name must be gone from the PR's tree, except
 * on the lines the PR added at the call when they declare it (`const isLegacy = ...` in place of a
 * call to `isLegacy`): the moved function then takes the next free numbered name, at its
 * declaration and its call, and its review note says so.
 *
 * @category Util
 */
export const inlinedFunctionsRule: Rule = {
    name: 'typescript/inlined-functions',
    phase: RulePhase.PartialFiles,
    run({git, excludePathspecs}) {
        const targets = listChangedFiles({
            git,
            excludePathspecs,
        }).flatMap((path) => {
            const state = loadFileState(git, path);
            if (!state || check.isUndefined(state.blobHash)) {
                return [];
            }
            const declarations = parseDeclarations(state.oldLines);
            const inlines = declarations.flatMap((declaration) => {
                return (
                    findInline({
                        git,
                        state,
                        declaration,
                        declarations,
                    }) || []
                );
            });
            return inlines.length
                ? [
                      {
                          state,
                          target: buildMoveTarget({
                              state,
                              inlines,
                          }),
                      },
                  ]
                : [];
        });
        if (targets.length) {
            commitTargets({
                git,
                targets,
                message: 'Commit inlined functions moved to their call site',
            });
        }
    },
};
