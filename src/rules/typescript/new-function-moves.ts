import {assert} from '@augment-vir/assert';
import {createArray, escapeStringForRegExp, type SelectFrom} from '@augment-vir/common';
import {dirname, join, relative} from 'node:path';
import {commitTargets} from '../../git/commit-targets.js';
import {
    getAddedLineIndexes,
    getRemovedLineIndexes,
    listChangedFiles,
    loadFileState,
    splitLines,
    type FileState,
    type Hunk,
} from '../../git/file-state.js';
import {type RepoGit} from '../../git/repo-git.js';
import {wordExistsAt} from '../../git/word-search.js';
import {findRegexEnd, isRegexStart} from '../engine/code-scanning.js';
import {
    findClosingBracket,
    flattenCode,
    isIdentifier as isIdentifierToken,
    splitTopLevel,
    stripComments,
    tokenizeCode,
} from '../engine/code-tokens.js';
import {
    declarationPattern,
    getLineIndexes,
    isWordMentioned,
    parseDeclarations,
    type Declaration,
} from '../engine/declarations.js';
import {
    HelperParamStyle,
    findFunctionBodyLineRange,
    parseCall,
    parseHelper,
    replaceArgumentsWithParams,
    type HelperSignature,
} from '../engine/extracted-helper.js';
import {
    getImportedNames,
    getOrphanedImportLines,
    parseImports,
    relatedImportLines,
    type ImportStatement,
} from '../engine/imports.js';
import {
    addNoteAbove,
    buildReviewNote,
    buildUsesPhrase,
    countUsages,
} from '../engine/review-note.js';
import {RulePhase, type Rule, type RuleContext} from '../rule-shapes.js';
import {
    addStagedIndexes,
    commitStagedLines,
    createStagedLines,
    describeLeftAlonePaths,
    getHunkNewIndexes,
    getIndent,
    getLineAt,
    setStagedLines,
    type StagedLines,
} from './staged-lines.js';

const indentUnit = '    ';

enum CommentKind {
    Line = 'line',
    Block = 'block',
}

const closers = new Set([
    ')',
    ']',
    '}',
]);
const openers = new Set([
    '(',
    '[',
    '{',
]);

const keywords = new Set(
    'abstract any as async await bigint boolean break case catch class const continue debugger declare default delete do else enum export extends false finally for from function get if implements import in infer instanceof interface is keyof let module namespace never new null number object of package private protected public readonly return satisfies set static string super switch symbol this throw true try type typeof undefined unique unknown var void while with yield'.split(
        ' ',
    ),
);

const globals = new Set(
    'globalThis window document console Promise Math JSON Object Array Error TypeError RangeError Number String Boolean Date Map Set WeakMap WeakSet Symbol BigInt RegExp Reflect Proxy Intl URL URLSearchParams setTimeout clearTimeout setInterval clearInterval queueMicrotask structuredClone fetch Request Response Headers FormData Blob File AbortController TextEncoder TextDecoder crypto performance navigator location history localStorage sessionStorage requestAnimationFrame cancelAnimationFrame process Buffer NaN Infinity isNaN isFinite parseInt parseFloat encodeURIComponent decodeURIComponent Partial Required Readonly Record Pick Omit Exclude Extract NonNullable ReturnType Parameters Awaited ReadonlyArray ArrayLike Iterable AsyncIterable PromiseLike'.split(
        ' ',
    ),
);

const forbiddenTokens = new Set([
    'break',
    'continue',
    'yield',
    'this',
    'arguments',
    'super',
]);

const delegationShareRatio = 0.5;
const delegationKeptRatio = 0.25;

type Candidate = {
    state: FileState;
    declaration: Declaration;
    codeStart: number;
    helper: HelperSignature;
};

type BlockAnalysis = {
    abstracted: string;
    isAsync: boolean;
    extras: string[];
    neededImports: string[];
    callPrefix?: string | undefined;
};

type Site = {
    state: FileState;
    regionStart: number;
    regionEnd: number;
    callText: string;
    analysis: BlockAnalysis;
};

/** An old `const x = <initializer>;` statement split at its `=`, ready for an initializer move. */
type DeclarationSplit = {
    endLine: number;
    analysisText: string;
    bodyText: string;
    callPrefix: string;
};

/**
 * What a run found, which is all the rule reports.
 *
 * @category Internal
 */
export type NewFunctionMovesResult = {
    report: string[];
    /** New functions whose code was not moved, with the reasons. */
    skipped: string[];
    /**
     * Paths left uncommitted because their diff couldn't be isolated or their rebuilt code didn't
     * parse.
     */
    leftAlonePaths: string[];
};

function isIdentifier(token: string | undefined): token is string {
    return isIdentifierToken(token) && !keywords.has(token);
}

function isBlank(line: string | undefined) {
    return (line || '').trim() === '';
}

/**
 * The token at `index`, or an empty string outside the tokens, so callers never branch on a missing
 * one.
 */
function tokenAt(tokens: ReadonlyArray<string>, index: number) {
    return tokens.slice(Math.max(index, 0), Math.max(index + 1, 0)).join('');
}

/** Character index of the bracket closing the one at `open`, skipping quoted text. */
function findClosingBracketInText(text: string, open: number) {
    let depth = 0;
    let quote: string | undefined;
    for (let index = open; index < text.length; index++) {
        const char = text.charAt(index);
        if (quote) {
            if (char === '\\') {
                index += 1;
            } else if (char === quote) {
                quote = undefined;
            }
            continue;
        }
        if (char === "'" || char === '"' || char === '`') {
            quote = char;
        } else if (openers.has(char)) {
            depth += 1;
        } else if (closers.has(char)) {
            depth -= 1;
            if (depth === 0) {
                return index;
            }
        }
    }
    return undefined;
}

/**
 * Bracket depth change of one line, ignoring quoted text and a trailing line comment. Undefined
 * when the line opens a block comment or ends inside a quote, since its depth can't be read alone.
 */
function getLineDepthDelta(line: string) {
    let depth = 0;
    let quote: string | undefined;
    for (let index = 0; index < line.length; index++) {
        const char = line.charAt(index);
        if (quote) {
            if (char === '\\') {
                index += 1;
            } else if (char === quote) {
                quote = undefined;
            }
            continue;
        }
        if (char === "'" || char === '"' || char === '`') {
            quote = char;
        } else if (char === '/' && line[index + 1] === '/') {
            break;
        } else if (char === '/' && line[index + 1] === '*') {
            return undefined;
        } else if (openers.has(char)) {
            depth += 1;
        } else if (closers.has(char)) {
            depth -= 1;
        }
    }
    return quote == undefined ? depth : undefined;
}

/**
 * Whether line `lineIndex` starts in a template literal's text, as opposed to code (which includes
 * the code inside a `${...}` interpolation). Regex literals are read as code.
 */
function startsInTemplateText(lines: ReadonlyArray<string>, lineIndex: number) {
    const text = lines.slice(0, lineIndex).join('');
    /** One entry per open template: -1 while in its text, else the brace depth inside its `${`. */
    const templates: number[] = [];
    let quote: string | undefined;
    let comment: CommentKind | undefined;
    for (let index = 0; index < text.length; index++) {
        const char = text.charAt(index);
        const next = text.charAt(index + 1);
        if (comment === CommentKind.Line) {
            if (char === '\n') {
                comment = undefined;
            }
            continue;
        }
        if (comment === CommentKind.Block) {
            if (char === '*' && next === '/') {
                comment = undefined;
                index += 1;
            }
            continue;
        }
        if (quote) {
            if (char === '\\') {
                index += 1;
            } else if (char === quote || char === '\n') {
                quote = undefined;
            }
            continue;
        }
        const depth = templates.at(-1);
        if (depth === -1) {
            if (char === '\\') {
                index += 1;
            } else if (char === '`') {
                templates.pop();
            } else if (char === '$' && next === '{') {
                templates[templates.length - 1] = 0;
                index += 1;
            }
            continue;
        }
        if (char === '/' && next === '/') {
            comment = CommentKind.Line;
        } else if (char === '/' && next === '*') {
            comment = CommentKind.Block;
            index += 1;
        } else if (char === "'" || char === '"') {
            quote = char;
        } else if (char === '`') {
            templates.push(-1);
        } else if (depth != undefined && char === '{') {
            templates[templates.length - 1] = depth + 1;
        } else if (depth != undefined && char === '}') {
            templates[templates.length - 1] = depth - 1;
        }
    }
    return templates.at(-1) === -1;
}

/** Character index of the `=` that assigns a declaration's initializer, outside brackets and quotes. */
function findAssignmentIndex(line: string) {
    let depth = 0;
    let quote: string | undefined;
    for (let index = 0; index < line.length; index++) {
        const char = line.charAt(index);
        if (quote) {
            if (char === '\\') {
                index += 1;
            } else if (char === quote) {
                quote = undefined;
            }
            continue;
        }
        if (char === "'" || char === '"' || char === '`') {
            quote = char;
        } else if (openers.has(char)) {
            depth += 1;
        } else if (closers.has(char)) {
            depth -= 1;
        } else if (char === '=' && depth === 0) {
            const next = line.charAt(index + 1);
            const previous = line.charAt(index - 1);
            return next === '=' || next === '>' || '=!<>+-*/%&|^'.includes(previous)
                ? undefined
                : index;
        }
    }
    return undefined;
}

/**
 * The `const x = <initializer>;` statement the removed lines start with, split at its `=`. Only the
 * initializer moves into the new function (as its `return`); the declaration stays where it was, so
 * everything the old scope did with `x` afterwards keeps working untouched. The `=` must be on the
 * first line and the statement must end a line with `;`, so the split is unambiguous. The statement
 * may run past the removed lines: a call that reuses the old block's own closing `});` line leaves
 * that line unchanged, and the move takes it along.
 */
function splitDeclaration({
    oldLines,
    start,
    limit,
}: Readonly<{oldLines: ReadonlyArray<string>; start: number; limit: number}>) {
    const first = getLineAt(oldLines, start);
    if (!/^\s*(?:const|let|var)\s/.test(first)) {
        return undefined;
    }
    const equals = findAssignmentIndex(first);
    if (equals == undefined) {
        return undefined;
    }
    const column = equals + 1 + getIndent(first.slice(equals + 1)).length;
    const head = first.slice(column);
    let depth = 0;
    for (let index = start; index < limit; index++) {
        const portion = index === start ? head : getLineAt(oldLines, index);
        const delta = getLineDepthDelta(portion);
        if (delta == undefined) {
            return undefined;
        }
        depth += delta;
        if (depth < 0) {
            return undefined;
        }
        if (depth > 0) {
            continue;
        }
        const trimmed = portion.trimEnd();
        if (!trimmed.endsWith(';') || trimmed.slice(0, -1).includes(';')) {
            return undefined;
        }
        const initializer = [
            head,
            ...oldLines.slice(start + 1, index + 1),
        ].join('');
        return {
            endLine: index + 1,
            analysisText: initializer,
            bodyText: `${getIndent(first)}return ${initializer}`,
            callPrefix: first.slice(0, column),
        };
    }
    return undefined;
}

/** Whether the added text uses `name(...)` as a value it assigns, rather than as a whole statement. */
function isCallInitializer({addedText, name}: Readonly<{addedText: string; name: string}>) {
    return new RegExp(String.raw`=\s*(?:await\s+)?${escapeStringForRegExp(name)}\s*\(`).test(
        stripComments(addedText),
    );
}

function findCandidates({
    git,
    states,
    reviewBase,
}: Readonly<{git: RepoGit; states: ReadonlyArray<FileState>; reviewBase: string}>) {
    return states.flatMap((state) => {
        const added = new Set(getAddedLineIndexes(state));
        return parseDeclarations(state.newLines).flatMap((declaration) => {
            if (!getLineIndexes(declaration).every((index) => added.has(index))) {
                return [];
            }
            const codeStart = state.newLines.findIndex(
                (line, index) => index >= declaration.start && declarationPattern.test(line),
            );
            const helper = parseHelper(state.newLines.slice(codeStart, declaration.end).join(''));
            if (
                !helper ||
                wordExistsAt({
                    git,
                    ref: reviewBase,
                    word: helper.name,
                })
            ) {
                return [];
            }
            return [
                {
                    state,
                    declaration,
                    codeStart,
                    helper,
                } satisfies Candidate,
            ];
        });
    });
}

/** Hunks touching `hunk` through gaps of blank lines only, as one old-line region. */
function findMergedRegion(state: Readonly<FileState>, hunk: Readonly<Hunk>) {
    const sorted = state.hunks.toSorted((left, right) => left.oldStart - right.oldStart);
    const position = sorted.indexOf(hunk);
    function isGapBlank({
        left,
        right,
    }: Readonly<{left: Hunk | undefined; right: Hunk | undefined}>) {
        if (!left || !right) {
            return false;
        }
        const lines = state.oldLines.slice(left.oldStart + left.oldCount, right.oldStart);
        return lines.length > 0 && lines.every((line) => isBlank(line));
    }
    let first = position;
    while (
        isGapBlank({
            left: sorted[first - 1],
            right: sorted[first],
        })
    ) {
        first -= 1;
    }
    let last = position;
    while (
        isGapBlank({
            left: sorted[last],
            right: sorted[last + 1],
        })
    ) {
        last += 1;
    }
    const hunks = sorted.slice(first, last + 1);
    return {
        start: Math.min(...hunks.map((merged) => merged.oldStart)),
        end: Math.max(...hunks.map((merged) => merged.oldStart + merged.oldCount)),
        hunks,
    };
}

/**
 * Whether the call at `index` in `code` is a statement of its own (`await name(...)`, the
 * initializer in `const x = await name(...)`, or a returned value) rather than part of a larger
 * expression, such as an argument to another call. Only a statement call can take the place of a
 * removed block.
 */
function isStatementCall(code: string, index: number) {
    const opened: {char: string; at: number; isSwitch?: boolean | undefined}[] = [];
    let statementStart = 0;
    let lastClose = -1;
    let lastParenOpen = -1;
    let skipUntil = -1;
    let quote: string | undefined;
    for (let at = 0; at < index; at++) {
        const char = code.charAt(at);
        if (!quote && char === '/' && isRegexStart(code, at)) {
            skipUntil = findRegexEnd(code, at);
        }
        if (at <= skipUntil) {
            continue;
        }
        if (quote) {
            if (char === '\\') {
                at += 1;
            } else if (char === quote) {
                quote = undefined;
            } else if (quote === '`' && char === '$' && code[at + 1] === '{') {
                quote = undefined;
                at += 1;
                opened.push({
                    char: '${',
                    at,
                });
                statementStart = at + 1;
                lastClose = -1;
            }
            continue;
        }
        if (char === "'" || char === '"' || char === '`') {
            quote = char;
        } else if (openers.has(char)) {
            const isSwitch =
                char === '{' &&
                lastClose !== -1 &&
                code[lastClose] === ')' &&
                isBlank(code.slice(lastClose + 1, at)) &&
                /\bswitch\s*$/.test(code.slice(Math.max(0, lastParenOpen - 20), lastParenOpen));
            opened.push({
                char,
                at,
                isSwitch,
            });
            statementStart = at + 1;
            lastClose = -1;
        } else if (closers.has(char)) {
            const closed = opened.pop();
            if (closed?.char === '${') {
                quote = '`';
            } else if (closed?.char === '(') {
                lastParenOpen = closed.at;
            }
            lastClose = at;
        } else if (char === ';') {
            statementStart = at + 1;
            lastClose = -1;
        }
    }
    const enclosing = opened.at(-1);
    if (quote || (enclosing && enclosing.char !== '{')) {
        return false;
    }
    /**
     * A `}` ends the previous statement unless it closes a destructuring pattern (`const {a} =
     * ...`).
     */
    if (lastClose >= statementStart && !/^\s*=/.test(code.slice(lastClose + 1, index))) {
        statementStart = lastClose + 1;
    }
    /** Inside a switch body, the statement may sit under `case x:` / `default:` labels. */
    const labels = enclosing?.isSwitch ? String.raw`(?:(?:case\s[^:]*|default\s*):\s*)*` : '';
    return new RegExp(
        String.raw`^\s*${labels}(?:return\s+|(?:(?:export\s+)?(?:const|let|var)\s+)?[^;=()]*=\s*)?(?:await\s+)?$`,
    ).test(code.slice(statementStart, index));
}

/**
 * Raw `(...)` text of the first `name(` call the added lines start as a statement of its own,
 * comments stripped. `lead` is the file above the hunk, read only to tell whether a call sits
 * inside a larger expression. The arguments may close in `tail` (the new lines after the hunk),
 * since a call that reuses the old block's own closing `});` line leaves that line as unchanged
 * context.
 */
function findRawCallArguments({
    lead,
    added,
    tail,
    name,
}: Readonly<{lead: string; added: string; tail: string; name: string}>) {
    const leadLength = stripComments(lead).length;
    const code = stripComments(lead + added + tail);
    const addedEnd = stripComments(lead + added).length;
    const pattern = new RegExp(String.raw`(?<![\w$.])${escapeStringForRegExp(name)}\s*\(`, 'g');
    for (
        let match = pattern.exec(code);
        match && match.index < addedEnd;
        match = pattern.exec(code)
    ) {
        if (match.index < leadLength || !isStatementCall(code, match.index)) {
            continue;
        }
        const open = match.index + match[0].length - 1;
        const close = findClosingBracketInText(code, open);
        return close == undefined ? undefined : code.slice(open, close + 1);
    }
    return undefined;
}

/**
 * Whether a bare `return;` inside a block that ends at old line `regionEnd` exits the same way a
 * call falling through would: the block closes its braces, optionally followed by `catch`/`finally`
 * clauses, then the enclosing function itself closes as an expression (`)`, `,`, or `;` follows).
 */
function doesBlockEndFunction(oldLines: ReadonlyArray<string>, regionEnd: number) {
    const tokens = tokenizeCode(stripComments(oldLines.slice(regionEnd, regionEnd + 200).join('')));
    if (tokens[0] !== '}') {
        return false;
    }
    let index = 1;
    while (tokens[index] === 'catch' || tokens[index] === 'finally') {
        index += 1;
        if (tokens[index] === '(') {
            const close = findClosingBracket(tokens, index);
            if (close == undefined) {
                return false;
            }
            index = close + 1;
        }
        if (tokens[index] !== '{') {
            return false;
        }
        const close = findClosingBracket(tokens, index);
        if (close == undefined) {
            return false;
        }
        index = close + 1;
    }
    return (
        tokens[index] === '}' &&
        [
            ')',
            ',',
            ';',
        ].includes(tokenAt(tokens, index + 1))
    );
}

/**
 * Identifiers a block's own `const`/`let`/`var`, functions, catch clauses, and arrow params
 * declare.
 */
function findDeclaredNames(tokens: ReadonlyArray<string>) {
    const declared = new Set<string>();
    /**
     * Declares the names of the destructuring pattern, or the lone identifier, `pattern` starts
     * with.
     */
    function addPattern(pattern: ReadonlyArray<string>) {
        const opener = tokenAt(pattern, 0);
        if (opener === '{' || opener === '[') {
            pattern.slice(1, findClosingBracket(pattern, 0)).forEach((token, offset) => {
                if (isIdentifier(token) && tokenAt(pattern, offset + 2) !== ':') {
                    declared.add(token);
                }
            });
        } else if (isIdentifier(opener)) {
            declared.add(opener);
        }
    }
    tokens.forEach((token, index) => {
        const nextToken = tokens[index + 1];
        if (token === 'const' || token === 'let' || token === 'var') {
            addPattern(tokens.slice(index + 1));
        } else if (token === 'function' && isIdentifier(nextToken)) {
            declared.add(nextToken);
        } else if (token === 'catch' && nextToken === '(') {
            addPattern(tokens.slice(index + 2));
        } else if (token === '=>') {
            const previous = tokens[index - 1];
            if (previous === ')') {
                [...tokens.keys()]
                    .filter((candidate) => {
                        return (
                            candidate < index && findClosingBracket(tokens, candidate) === index - 1
                        );
                    })
                    .forEach((open) => {
                        splitTopLevel(tokens.slice(open + 1, index - 1), ',').forEach(addPattern);
                    });
            } else if (isIdentifier(previous)) {
                declared.add(previous);
            }
        }
    });
    return declared;
}

function doesAssignTo(tokens: ReadonlyArray<string>, index: number) {
    const previous = tokenAt(tokens, index - 1);
    const next = tokenAt(tokens, index + 1);
    const afterNext = tokenAt(tokens, index + 2);
    const beforePrevious = tokenAt(tokens, index - 2);
    return (
        (next === '=' &&
            afterNext !== '=' &&
            ![
                '=',
                '!',
                '<',
                '>',
            ].includes(previous)) ||
        (next !== '' && '+-*/%&|^'.includes(next) && afterNext === '=') ||
        (next === '+' && afterNext === '+') ||
        (next === '-' && afterNext === '-') ||
        (previous === '+' && beforePrevious === '+') ||
        (previous === '-' && beforePrevious === '-')
    );
}

function isObjectKey(tokens: ReadonlyArray<string>, index: number) {
    if (tokens[index + 1] !== ':') {
        return false;
    }
    let depth = 0;
    let hasPassedComma = false;
    for (let cursor = index - 1; cursor >= 0; cursor--) {
        const token = tokenAt(tokens, cursor);
        if (closers.has(token)) {
            depth += 1;
        } else if (openers.has(token)) {
            if (depth === 0) {
                return token === '{';
            }
            depth -= 1;
        } else if (depth === 0) {
            /**
             * A `case` label or the true branch of a ternary, not a key: both put a colon after an
             * identifier.
             */
            if (token === 'case' || (token === '?' && !hasPassedComma)) {
                return false;
            }
            hasPassedComma ||= token === ',';
        }
    }
    return false;
}

function mapImportsByName(lines: ReadonlyArray<string>) {
    const byName = new Map<string, ImportStatement>();
    parseImports(lines).forEach((statement) => {
        getImportedNames(statement).forEach((name) => byName.set(name, statement));
    });
    return byName;
}

/**
 * Whether the old block can leave its scope unchanged in meaning, and what it needs to take along:
 * the abstracted text, whether it awaits, the outer-scope variables it reads (extras), and the
 * imported names it uses. A rejection explains why moving it could change behavior.
 */
function analyzeBlock({
    site,
    helper,
    args,
    split,
}: Readonly<{
    site: Readonly<{state: FileState; regionStart: number; regionEnd: number}>;
    helper: Readonly<HelperSignature>;
    args: ReadonlyMap<string, string>;
    split?: DeclarationSplit | undefined;
}>): BlockAnalysis | {rejected: string} {
    const oldLines = site.state.oldLines;
    const blockLines = oldLines.slice(site.regionStart, site.regionEnd);
    const text = split ? split.analysisText : blockLines.join('');
    const rawTokens = tokenizeCode(stripComments(text));
    if (!rawTokens.length) {
        return {
            rejected: 'no code removed',
        };
    } else if (startsInTemplateText(oldLines, site.regionStart)) {
        return {
            rejected: 'removed lines are inside a template literal',
        };
    }
    let depth = 0;
    for (const token of rawTokens) {
        if (openers.has(token)) {
            depth += 1;
        } else if (closers.has(token)) {
            depth -= 1;
            if (depth < 0) {
                return {
                    rejected: 'removed lines are not whole statements',
                };
            }
        }
    }
    const first = tokenAt(rawTokens, 0);
    const last = tokenAt(rawTokens, rawTokens.length - 1);
    if (
        depth !== 0 ||
        closers.has(first) ||
        [
            ',',
            '.',
            ';',
            ':',
        ].includes(first) ||
        ![
            ';',
            '}',
        ].includes(last)
    ) {
        return {
            rejected: 'removed lines are not whole statements',
        };
    }
    const forbidden = rawTokens.find((token) => forbiddenTokens.has(token));
    if (forbidden) {
        return {
            rejected: `uses \`${forbidden}\``,
        };
    }
    const returns = rawTokens.flatMap((token, index) => (token === 'return' ? [index] : []));
    if (returns.some((index) => rawTokens[index + 1] !== ';')) {
        return {
            rejected: 'returns a value',
        };
    } else if (returns.length && !doesBlockEndFunction(oldLines, site.regionEnd)) {
        return {
            rejected: 'contains an early return but does not end its function',
        };
    }

    const abstracted = replaceArgumentsWithParams(split ? split.bodyText : text, args).replace(
        /(?<![\w$.])([A-Za-z_$][\w$]*): \1(?=\s*[,}\n])/g,
        '$1',
    );
    const tokens = tokenizeCode(stripComments(abstracted));
    const declared = findDeclaredNames(tokens);
    const params = new Set(helper.params);
    const imports = mapImportsByName(oldLines);
    const topLevel = new Set(parseDeclarations(oldLines).map((declaration) => declaration.name));
    const extras: string[] = [];
    const neededImports: string[] = [];
    for (let index = 0; index < tokens.length; index++) {
        const token = tokenAt(tokens, index);
        if (!isIdentifier(token) || tokens[index - 1] === '.' || isObjectKey(tokens, index)) {
            continue;
        }
        if (declared.has(token) || globals.has(token) || params.has(token)) {
            continue;
        }
        if (imports.has(token)) {
            if (!neededImports.includes(token)) {
                neededImports.push(token);
            }
            continue;
        }
        if (topLevel.has(token)) {
            return {
                rejected: `uses \`${token}\` declared at the top of its old file`,
            };
        } else if (doesAssignTo(tokens, index)) {
            return {
                rejected: `assigns to \`${token}\` from the enclosing scope`,
            };
        }
        if (!extras.includes(token)) {
            extras.push(token);
        }
    }

    const blockIndent = getIndent(blockLines.find((line) => !isBlank(line))).length;
    const scopeTail: string[] = [];
    for (let index = site.regionEnd; index < oldLines.length; index++) {
        const line = getLineAt(oldLines, index);
        if (!isBlank(line) && getIndent(line).length < blockIndent) {
            break;
        }
        scopeTail.push(line);
    }
    const leaked = [...declared].find((name) => isWordMentioned(scopeTail, name));
    if (leaked) {
        return {
            rejected: `declares \`${leaked}\`, which the old scope keeps using`,
        };
    }

    return {
        abstracted,
        isAsync: tokens.includes('await'),
        extras,
        neededImports,
        callPrefix: split?.callPrefix,
    };
}

/**
 * Insert `entries` before the closing bracket at `close` in `text`, matching its one-line or
 * multi-line style.
 */
function insertBeforeClose({
    text,
    close,
    entries,
    separator = ',',
}: Readonly<{
    text: string;
    close: number;
    entries: ReadonlyArray<string>;
    separator?: string | undefined;
}>) {
    const before = text.slice(0, close);
    const after = text.slice(close);
    const open = before.lastIndexOf(text[close] === '}' ? '{' : '(');
    const inner = before.slice(open + 1);
    const lineStart = before.lastIndexOf('\n') + 1;
    /** A close alone on its line gets one entry per line. */
    if (inner.includes('\n') && isBlank(before.slice(lineStart))) {
        const closeIndent = before.slice(lineStart);
        const innerLine = inner.split('\n').find((line) => !isBlank(line));
        const entryIndent = getIndent(innerLine) || `${closeIndent}${indentUnit}`;
        return `${before.slice(0, lineStart)}${entries
            .map((entry) => `${entryIndent}${entry}${separator}\n`)
            .join('')}${closeIndent}${after}`;
    }
    /**
     * A close that shares its line with other code (`})` ending a multi-line object argument) takes
     * the entries inline after that code.
     */
    const joiner = inner.trim() === '' ? '' : `${separator} `;
    return `${before.replace(/[,;]\s*$/, '')}${joiner}${entries.join(separator + ' ')}${after}`;
}

/**
 * The PR's own signature (comment through the body-opening brace) with the return type dropped,
 * `async` matching the block, and the extras added as `any`-typed parameters.
 */
function synthesizeHead(candidate: Readonly<Candidate>, analysis: Readonly<BlockAnalysis>) {
    const lines = candidate.state.newLines.slice(candidate.codeStart, candidate.declaration.end);
    const range = findFunctionBodyLineRange(lines);
    if (!range) {
        return undefined;
    }
    const headText = lines.slice(0, range.open + 1).join('');
    const signature = headText.slice(0, headText.lastIndexOf('{'));
    const nameAt = signature.search(
        new RegExp(
            String.raw`\bfunction\s+${escapeStringForRegExp(candidate.helper.name)}(?![\w$])`,
        ),
    );
    const paramsOpen = signature.indexOf('(', nameAt);
    const paramsClose = findClosingBracketInText(signature, paramsOpen);
    if (paramsClose == undefined) {
        return undefined;
    }
    const originalParams = signature.slice(paramsOpen, paramsClose + 1);
    const params = analysis.extras.length
        ? addExtraParams({
              params: originalParams,
              extras: analysis.extras,
              style: candidate.helper.style,
          })
        : originalParams;
    if (params == undefined) {
        return undefined;
    }
    const prefix = signature
        .slice(0, paramsOpen)
        .replace(/\basync\s+/, '')
        .replace(/\bfunction\b/, analysis.isAsync ? 'async function' : 'function');
    return splitLines(`${prefix}${params} {\n`);
}

function addExtraParams({
    params,
    extras,
    style,
}: Readonly<{params: string; extras: ReadonlyArray<string>; style: HelperParamStyle}>) {
    if (style === HelperParamStyle.Positional) {
        return insertBeforeClose({
            text: params,
            close: params.length - 1,
            entries: extras.map((extra) => `${extra}: any`),
        });
    }
    const destructureOpen = params.indexOf('{');
    const destructureClose = findClosingBracketInText(params, destructureOpen);
    assert.isDefined(destructureClose, 'object-style params open with a destructuring pattern');
    const typeOpen = params.indexOf('{', destructureClose + 1);
    const typeClose = typeOpen === -1 ? undefined : findClosingBracketInText(params, typeOpen);
    if (typeClose == undefined) {
        return undefined;
    }
    return insertBeforeClose({
        text: insertBeforeClose({
            text: params,
            close: typeClose,
            entries: extras.map((extra) => `${extra}: any`),
            separator: ';',
        }),
        close: destructureClose,
        entries: extras,
    });
}

function reindent(lines: ReadonlyArray<string>, targetIndent: string) {
    const common = Math.min(
        ...lines.filter((line) => !isBlank(line)).map((line) => getIndent(line).length),
    );
    return lines.map((line) => {
        return isBlank(line) ? '\n' : `${targetIndent}${line.slice(common)}`;
    });
}

function getImportSpecifier({
    statement,
    fromPath,
    toPath,
}: Readonly<{statement: ImportStatement; fromPath: string; toPath: string}>) {
    const specifier = statement.specifier.slice(1, -1);
    if (!specifier.startsWith('.')) {
        return specifier;
    }
    const rewritten = relative(dirname(toPath), join(dirname(fromPath), specifier));
    return rewritten.startsWith('.') ? rewritten : `./${rewritten}`;
}

/** The import clause that brings `name` in as `statement` does: default, namespace, or braced. */
function buildImportClause({
    name,
    statement,
}: Readonly<{name: string; statement: Readonly<ImportStatement>}>) {
    const typeKeyword = /^import\s+type\s/.test(statement.text) ? 'type ' : '';
    const braced = (statement.text.split('{')[1]?.split('}')[0] || '')
        .split(',')
        .map((entry) => entry.trim())
        .find((entry) => entry.split(/\s+/).at(-1) === name);
    if (
        new RegExp(String.raw`\*\s+as\s+${escapeStringForRegExp(name)}(?![\w$])`).test(
            statement.text,
        )
    ) {
        return `${typeKeyword}* as ${name}`;
    } else if (braced == undefined) {
        return `${typeKeyword}${name}`;
    } else {
        return `{${braced.startsWith('type ') ? '' : typeKeyword}${braced}}`;
    }
}

function buildImport({
    name,
    statement,
    fromPath,
    toPath,
}: Readonly<{name: string; statement: ImportStatement; fromPath: string; toPath: string}>) {
    return `import ${buildImportClause({
        name,
        statement,
    })} from '${getImportSpecifier({
        statement,
        fromPath,
        toPath,
    })}';\n`;
}

function buildCallStatement(site: Readonly<Site>, helper: Readonly<HelperSignature>) {
    const blockLines = site.state.oldLines.slice(site.regionStart, site.regionEnd);
    const indent = getIndent(blockLines.find((line) => !isBlank(line)));
    const args = site.analysis.extras.length
        ? insertBeforeClose({
              text: site.callText,
              close:
                  helper.style === HelperParamStyle.Object
                      ? site.callText.lastIndexOf('}')
                      : site.callText.length - 1,
              entries: site.analysis.extras,
          })
        : site.callText;
    const rawLines = args.split('\n');
    const original = getIndent(rawLines.at(-1));
    const adjusted = rawLines.map((line, index) => {
        if (index === 0) {
            return line;
        }
        return `${indent}${line.slice(Math.min(getIndent(line).length, original.length))}`;
    });
    return splitLines(
        `${site.analysis.callPrefix || indent}${site.analysis.isAsync ? 'await ' : ''}${helper.name}${adjusted.join('\n')};\n`,
    );
}

/** `path:12-20, 40-48` for sites in one file, one `path:range` per file otherwise. */
function describeSites(sites: ReadonlyArray<Site>) {
    const byPath = new Map<string, string[]>();
    sites.forEach((site) => {
        byPath.set(site.state.path, [
            ...(byPath.get(site.state.path) || []),
            `${site.regionStart + 1}-${site.regionEnd}`,
        ]);
    });
    return [...byPath.entries()]
        .map(
            ([
                path,
                ranges,
            ]) => `${path}:${ranges.join(', ')}`,
        )
        .join('; ');
}

/** Whether `ref` declares `name` as a function anywhere, as opposed to only mentioning it. */
function isFunctionDeclaredAt({
    git,
    ref,
    name,
}: Readonly<{git: RepoGit; ref: string; name: string}>) {
    return git.isSuccess([
        'grep',
        '-q',
        '-E',
        '-e',
        String.raw`function\*?\s+${escapeStringForRegExp(name)}\b`,
        ref,
        '--',
        '.',
    ]);
}

/** Non-blank code lines of a function body, indentation kept, for counting what two bodies share. */
function getBodyCodeLines(lines: ReadonlyArray<string>) {
    const range = findFunctionBodyLineRange(lines);
    if (!range) {
        return [];
    }
    return lines
        .slice(range.open + 1, range.close)
        .map((line) => line.trimEnd())
        .filter((line) => line.trim() !== '' && !/^[)\]}]+[;,]?$/.test(line.trim()));
}

function countSharedLines({
    left,
    right,
    ignoreIndent = true,
}: Readonly<{
    left: ReadonlyArray<string>;
    right: ReadonlyArray<string>;
    ignoreIndent?: boolean | undefined;
}>) {
    function toKey(line: string) {
        return ignoreIndent ? line.trim() : line;
    }
    const counts = right.reduce((map, line) => {
        map.set(toKey(line), (map.get(toKey(line)) || 0) + 1);
        return map;
    }, new Map<string, number>());
    return left.filter((line) => {
        const count = counts.get(toKey(line)) || 0;
        counts.set(toKey(line), count - 1);
        return count > 0;
    }).length;
}

function buildForwardingCall(helper: Readonly<HelperSignature>, target: string) {
    const args = helper.params.join(', ');
    return helper.style === HelperParamStyle.Object ? `${target}({${args}})` : `${target}(${args})`;
}

/**
 * A function that kept its name while the PR moved its old body into a brand-new function it now
 * calls. Git pairs the old body with the new function, so the old function reads as rewritten and
 * the new one as edited old code. The commit renames the old function to the new name, verbatim,
 * and puts a forwarding function with the old name and signature right after it, so the remaining
 * diff shows the new function's edits in place and the old function's new body as its real change.
 */
function findDelegationTargets({
    git,
    states,
    reviewBase,
}: Readonly<{git: RepoGit; states: ReadonlyArray<FileState>; reviewBase: string}>) {
    const report: string[] = [];
    const targets = states.flatMap((state) => {
        if (state.blobHash == undefined) {
            return [];
        }
        const oldDeclarations = parseDeclarations(state.oldLines);
        const newDeclarations = parseDeclarations(state.newLines);
        const oldNames = new Set(oldDeclarations.map((declaration) => declaration.name));
        const newFunctions = newDeclarations.flatMap((declaration) => {
            const lines = state.newLines.slice(declaration.start, declaration.end);
            const codeStart = lines.findIndex((line) => declarationPattern.test(line));
            const helper = parseHelper(lines.slice(codeStart).join(''));
            return helper &&
                !oldNames.has(helper.name) &&
                !isFunctionDeclaredAt({
                    git,
                    ref: reviewBase,
                    name: helper.name,
                })
                ? [
                      {
                          declaration,
                          helper,
                          body: getBodyCodeLines(lines.slice(codeStart)),
                      },
                  ]
                : [];
        });
        if (!newFunctions.length) {
            return [];
        }
        const replacements = oldDeclarations.flatMap((oldDeclaration) => {
            const kept = newDeclarations.find(
                (declaration) => declaration.name === oldDeclaration.name,
            );
            if (!kept) {
                return [];
            }
            const oldAll = state.oldLines.slice(oldDeclaration.start, oldDeclaration.end);
            const codeStart = oldAll.findIndex((line) => declarationPattern.test(line));
            const oldCode = oldAll.slice(codeStart);
            const oldHelper = parseHelper(oldCode.join(''));
            const range = findFunctionBodyLineRange(oldCode);
            if (
                !oldHelper ||
                !range ||
                /function\s*\*/.test(getLineAt(oldCode, 0)) ||
                !/\{\s*$/.test(getLineAt(oldCode, range.open))
            ) {
                return [];
            }
            const keptLines = state.newLines.slice(kept.start, kept.end);
            const keptBody = getBodyCodeLines(
                keptLines.slice(keptLines.findIndex((line) => declarationPattern.test(line))),
            );
            const oldBody = getBodyCodeLines(oldCode);
            const best = newFunctions
                .filter((entry) => isWordMentioned(keptBody, entry.helper.name))
                .map((entry) => {
                    return {
                        ...entry,
                        shared: countSharedLines({
                            left: oldBody,
                            right: entry.body,
                        }),
                    };
                })
                .toSorted((left, right) => right.shared - left.shared)[0];
            if (
                !best ||
                !oldBody.length ||
                countSharedLines({
                    left: oldBody,
                    right: newFunctions.flatMap((entry) => entry.body),
                }) <
                    oldBody.length * delegationShareRatio ||
                countSharedLines({
                    left: oldBody,
                    right: best.body,
                    ignoreIndent: false,
                }) <
                    best.shared * delegationShareRatio ||
                countSharedLines({
                    left: oldBody,
                    right: keptBody,
                }) >
                    oldBody.length * delegationKeptRatio
            ) {
                return [];
            }
            const renamedHead = getLineAt(oldCode, 0).replace(
                new RegExp(
                    String.raw`\bfunction(\s+)${escapeStringForRegExp(oldHelper.name)}(?![\w$])`,
                ),
                `function$1${best.helper.name}`,
            );
            report.push(
                `${best.helper.name}: body of ${oldHelper.name} (${state.path}:${oldDeclaration.start + 1}-${oldDeclaration.end}) moved into it unchanged; ${oldHelper.name} forwards to it; the PR's edits are left for review`,
            );
            return [
                {
                    start: oldDeclaration.start,
                    end: oldDeclaration.end,
                    lines: [
                        buildReviewNote(
                            `${buildUsesPhrase(
                                countUsages({
                                    git,
                                    name: best.helper.name,
                                }),
                                'function',
                            )} Body moved unchanged from ${oldHelper.name}, which now forwards to it.`,
                        ),
                        renamedHead,
                        ...oldCode.slice(1),
                        '\n',
                        ...oldAll.slice(0, codeStart),
                        ...oldCode.slice(0, range.open + 1),
                        `${indentUnit}return ${buildForwardingCall(oldHelper, best.helper.name)};\n`,
                        '}\n',
                    ],
                },
            ];
        });
        if (!replacements.length) {
            return [];
        }
        return [
            {
                state,
                target: replacements
                    .toSorted((left, right) => right.start - left.start)
                    .reduce((lines, {start, end, lines: replacement}) => {
                        return lines.toSpliced(start, end - start, ...replacement);
                    }, state.oldLines),
            },
        ];
    });
    return {
        targets,
        report,
    };
}

type StagingContext = {
    git: RepoGit;
    states: ReadonlyArray<FileState>;
    staged: StagedLines;
    claimedOld: Map<string, Set<number>>;
    report: string[];
    skipped: string[];
};

/** The call sites of the new function whose old code can move into it, and why others can't. */
function findSites({
    candidate,
    states,
    claimedOld,
}: Readonly<{
    candidate: Readonly<Candidate>;
    states: ReadonlyArray<FileState>;
    claimedOld: ReadonlyMap<string, ReadonlySet<number>>;
}>) {
    const {helper, declaration} = candidate;
    const declarationLines = new Set(getLineIndexes(declaration));
    const sites: Site[] = [];
    const rejections: string[] = [];
    states.forEach((state) => {
        state.hunks.forEach((hunk) => {
            if (hunk.newCount === 0) {
                return;
            }
            const addedIndexes = getHunkNewIndexes(hunk);
            if (
                state.path === candidate.state.path &&
                addedIndexes.some((index) => declarationLines.has(index))
            ) {
                return;
            }
            const addedText = addedIndexes
                .map((index) => getLineAt(state.newLines, index))
                .join('');
            const callText = findRawCallArguments({
                lead: state.newLines.slice(0, hunk.newStart).join(''),
                added: addedText,
                tail: state.newLines.slice(hunk.newStart + hunk.newCount).join(''),
                name: helper.name,
            });
            if (!callText) {
                return;
            }
            const region = findMergedRegion(state, hunk);
            if (
                sites.some(
                    (site) => site.state.path === state.path && site.regionStart === region.start,
                )
            ) {
                return;
            }
            const args = parseCall({
                callText: `${helper.name}${callText}`,
                helper,
            });
            if (!args) {
                rejections.push(
                    `${state.path}:${hunk.newStart + 1}: call arguments do not match the parameters`,
                );
                return;
            }
            const firstWithOld = region.hunks.find((candidateHunk) => candidateHunk.oldCount > 0);
            if (!firstWithOld) {
                rejections.push(`${state.path}:${hunk.newStart + 1}: nothing removed at the call`);
                return;
            }
            const split = isCallInitializer({
                addedText,
                name: helper.name,
            })
                ? splitDeclaration({
                      oldLines: state.oldLines,
                      start: firstWithOld.oldStart,
                      limit: state.oldLines.length,
                  })
                : undefined;
            const regionStart = split ? firstWithOld.oldStart : region.start;
            const regionEnd = split ? split.endLine : region.end;
            const claimed = claimedOld.get(state.path) || new Set<number>();
            if (
                createArray(regionEnd - regionStart, (offset) => regionStart + offset).some(
                    (index) => claimed.has(index),
                )
            ) {
                rejections.push(
                    `${state.path}:${hunk.newStart + 1}: removed lines already moved elsewhere`,
                );
                return;
            }
            const analysis = analyzeBlock({
                site: {
                    state,
                    regionStart,
                    regionEnd,
                },
                helper,
                args,
                split,
            });
            if ('rejected' in analysis) {
                rejections.push(
                    `${state.path}:${regionStart + 1}-${regionEnd}: ${analysis.rejected}`,
                );
                return;
            }
            sites.push({
                state,
                regionStart,
                regionEnd,
                callText,
                analysis,
            });
        });
    });
    return {
        sites,
        rejections,
    };
}

function stageCandidate({
    context,
    candidate,
}: Readonly<{context: StagingContext; candidate: Readonly<Candidate>}>) {
    const {git, states, staged, claimedOld, report, skipped} = context;
    const {helper, declaration} = candidate;
    const {sites, rejections} = findSites({
        candidate,
        states,
        claimedOld,
    });
    if (!sites.length) {
        if (rejections.length) {
            skipped.push(`${helper.name}: ${rejections.join('; ')}`);
        }
        return;
    }
    const bodies = new Set(sites.map((site) => flattenCode(site.analysis.abstracted)));
    const chosen =
        bodies.size === 1
            ? sites
            : sites
                  .toSorted((left, right) => {
                      return (
                          right.regionEnd - right.regionStart - (left.regionEnd - left.regionStart)
                      );
                  })
                  .slice(0, 1);
    const primary = chosen[0];
    assert.isDefined(primary, 'Sites are not empty, so a chosen one exists.');
    const head = synthesizeHead(candidate, primary.analysis);
    if (!head) {
        skipped.push(`${helper.name}: could not rebuild its signature`);
        return;
    }
    const body = reindent(splitLines(primary.analysis.abstracted), indentUnit);
    const helperState = candidate.state;
    const helperImports = mapImportsByName(helperState.newLines);
    const oldImports = mapImportsByName(primary.state.oldLines);
    const addedInHelper = new Set(getAddedLineIndexes(helperState));
    const synthesizedImports: string[] = [];
    new Set(tokenizeCode(head.join('')).filter((token) => isIdentifier(token))).forEach((name) => {
        const existing = helperImports.get(name);
        if (existing && getLineIndexes(existing).every((index) => addedInHelper.has(index))) {
            addStagedIndexes(staged.keepAdded, helperState.path, getLineIndexes(existing));
        }
    });
    primary.analysis.neededImports.forEach((name) => {
        const existing = helperImports.get(name);
        if (existing) {
            const range = getLineIndexes(existing);
            if (range.every((index) => addedInHelper.has(index))) {
                addStagedIndexes(staged.keepAdded, helperState.path, range);
            }
            return;
        }
        const source = oldImports.get(name);
        if (source) {
            synthesizedImports.push(
                buildImport({
                    name,
                    statement: source,
                    fromPath: primary.state.path,
                    toPath: helperState.path,
                }),
            );
        }
    });
    const firstImportLine = [...(staged.keepAdded.get(helperState.path) || [])]
        .filter((index) => addedInHelper.has(index))
        .toSorted((left, right) => left - right)[0];
    const noteText = `${buildUsesPhrase(
        countUsages({
            git,
            name: helper.name,
        }),
        'function',
    )} Body moved unchanged from ${describeSites(chosen)}.`;
    const hasLeadingComment = candidate.codeStart > declaration.start;
    if (hasLeadingComment) {
        addNoteAbove({
            replaceAdded: staged.replaceAdded,
            state: helperState,
            index: declaration.start,
            text: noteText,
        });
    }
    const declarationText = [
        ...(hasLeadingComment ? [] : [buildReviewNote(noteText)]),
        ...head,
        ...body,
        '}\n',
    ];
    if (synthesizedImports.length) {
        if (firstImportLine == undefined) {
            declarationText.unshift(...synthesizedImports, '\n');
        } else {
            setStagedLines({
                map: staged.replaceAdded,
                path: helperState.path,
                index: firstImportLine,
                lines: [
                    ...synthesizedImports,
                    getLineAt(helperState.newLines, firstImportLine),
                ],
            });
        }
    }
    addStagedIndexes(
        staged.keepAdded,
        helperState.path,
        createArray(
            candidate.codeStart - declaration.start,
            (offset) => declaration.start + offset,
        ),
    );
    if (
        declaration.start > 0 &&
        isBlank(helperState.newLines[declaration.start - 1]) &&
        addedInHelper.has(declaration.start - 1)
    ) {
        addStagedIndexes(staged.keepAdded, helperState.path, [declaration.start - 1]);
    }
    if (isBlank(helperState.newLines[declaration.end]) && addedInHelper.has(declaration.end)) {
        addStagedIndexes(staged.keepAdded, helperState.path, [declaration.end]);
    }
    addStagedIndexes(staged.keepAdded, helperState.path, [candidate.codeStart]);
    setStagedLines({
        map: staged.replaceAdded,
        path: helperState.path,
        index: candidate.codeStart,
        lines: declarationText,
    });

    chosen.forEach((site) => {
        const oldIndexes = createArray(
            site.regionEnd - site.regionStart,
            (offset) => site.regionStart + offset,
        );
        addStagedIndexes(staged.dropRemoved, site.state.path, oldIndexes);
        addStagedIndexes(claimedOld, site.state.path, oldIndexes);
        setStagedLines({
            map: staged.insertAtRemoved,
            path: site.state.path,
            index: site.regionStart,
            lines: buildCallStatement(site, helper),
        });
        const imports = relatedImportLines({
            state: site.state,
            names: [helper.name],
            added: new Set(getAddedLineIndexes(site.state)),
            removed: getRemovedLineIndexes(site.state),
        });
        addStagedIndexes(staged.keepAdded, site.state.path, imports.keepAdded);
        addStagedIndexes(staged.dropRemoved, site.state.path, imports.dropRemoved);
    });
    const extrasNote = primary.analysis.extras.length
        ? `; outer-scope ${primary.analysis.extras.map((extra) => '`' + extra + '`').join(', ')} passed as extra parameter${primary.analysis.extras.length === 1 ? '' : 's'}`
        : '';
    const leftCount = sites.length - chosen.length;
    const leftNote = leftCount
        ? `; ${leftCount} differing call site${leftCount === 1 ? '' : 's'} left for review`
        : '';
    report.push(
        `${helper.name}: ${primary.regionEnd - primary.regionStart} old lines from ${describeSites(chosen)} moved into ${helperState.path} with the PR's signature${extrasNote}${leftNote}; the PR's body and call-site edits are left for review`,
    );
}

/**
 * Commits code the PR moved into a brand-new function as a pure move.
 *
 * For every `function name(...)` the PR added (name absent from the review base, declaration still
 * unstaged), every added call `name(...)` is a candidate move site. The removed lines of the call's
 * hunk (merged with neighboring hunks separated only by blank lines) are the old block. The move
 * commit holds the new function with the PR's signature wrapped around that old block verbatim
 * (call arguments abstracted back to parameter names), and the old block's place taken by a plain
 * call. Any outer-scope variable the block still needs becomes an extra parameter typed `any`, so
 * the block keeps its exact meaning; the PR's own body, return type, and call-site edits all stay
 * as the reviewable diff.
 *
 * When the new call takes the place of a declaration's initializer (`const x = await name(...)`),
 * the old block is narrowed to that one `const x = <initializer>;` statement and only the
 * initializer moves, as the new function's `return`; the declaration itself stays put, so whatever
 * the old scope did with `x` afterwards is untouched and the PR's real return shape stays
 * reviewable.
 *
 * A block is only moved when moving it cannot change behavior: complete statements, no
 * `break`/`continue`/`yield`/`this`, no valued `return`, a bare `return;` only when the block ends
 * its function, no assignment to a variable from outside the block, and nothing the block declares
 * used later in the old scope. With several call sites, all move when their old blocks are the same
 * code; otherwise only the largest.
 *
 * @category Internal
 * @returns What was found, which is also all the rule reports.
 */
export function stageNewFunctionMoves({
    git,
    reviewBase,
    excludePathspecs,
}: Readonly<
    SelectFrom<RuleContext, {git: true; reviewBase: true; excludePathspecs: true}>
>): NewFunctionMovesResult {
    const states = listChangedFiles({
        git,
        excludePathspecs,
    })
        .map((path) => loadFileState(git, path))
        .filter((state) => state != undefined);
    const delegations = findDelegationTargets({
        git,
        states,
        reviewBase,
    });
    if (delegations.targets.length) {
        commitTargets({
            git,
            targets: delegations.targets,
            message: 'Commit function bodies moved into new functions',
        });
        return {
            report: delegations.report,
            skipped: [],
            leftAlonePaths: [],
        };
    }
    const candidates = findCandidates({
        git,
        states,
        reviewBase,
    });
    const context: StagingContext = {
        git,
        states,
        staged: createStagedLines(),
        claimedOld: new Map(),
        report: [],
        skipped: [],
    };
    candidates.forEach((candidate) => {
        return stageCandidate({
            context,
            candidate,
        });
    });

    states
        .filter((state) => context.staged.dropRemoved.has(state.path))
        .forEach((state) => {
            addStagedIndexes(
                context.staged.dropRemoved,
                state.path,
                getOrphanedImportLines(state, new Set(context.staged.dropRemoved.get(state.path))),
            );
        });

    if (!context.report.length) {
        return {
            report: [],
            skipped: context.skipped,
            leftAlonePaths: [],
        };
    }
    return {
        report: context.report,
        skipped: context.skipped,
        leftAlonePaths: commitStagedLines({
            git,
            states,
            staged: context.staged,
            message: 'Commit code moved into new functions',
        }),
    };
}

/**
 * Commits code the PR moved into a brand-new function as a pure move: the new function's signature
 * around the old block verbatim, and a plain call in its old place.
 *
 * @category Util
 */
export const newFunctionMovesRule: Rule = {
    name: 'typescript/new-function-moves',
    phase: RulePhase.PartialFiles,
    run(context) {
        const result = stageNewFunctionMoves(context);
        return [
            ...result.skipped,
            ...describeLeftAlonePaths(result.leftAlonePaths),
        ];
    },
};
