import {assertWrap, check} from '@augment-vir/assert';
import {escapeStringForRegExp, type SelectFrom} from '@augment-vir/common';
import {
    dropTrailingCommas,
    findClosingBracket,
    indexOfTokenRun,
    isClosingBracket,
    isIdentifier,
    isOpeningBracket,
    splitTopLevel,
    squashCode,
    stripComments,
    tokenizeCode,
} from './code-tokens.js';

/**
 * How a helper takes its inputs: one destructured object, or separate positional parameters.
 *
 * @category Internal
 */
export enum HelperParamStyle {
    Object = 'object',
    Positional = 'positional',
}

/**
 * A plain `function name(...) {...}` declaration reduced to what matching needs. Detecting an
 * extracted helper is purely textual: a match is only reported when substituting a call's arguments
 * into the body exactly reproduces the code the call replaced.
 *
 * @category Internal
 */
export type HelperSignature = {
    name: string;
    style: HelperParamStyle;
    params: string[];
    /** Body tokens, without the outer braces, joined by single spaces. */
    body: string;
};

/** Whether the token at `index` reads `name` as a variable, not as a property access or object key. */
function isReadOfName(tokens: ReadonlyArray<string>, index: number, name: string) {
    return tokens[index] === name && tokens[index - 1] !== '.' && tokens[index + 1] !== ':';
}

/**
 * Parameters of a function whose parameters are all plain names, as the style they were written in.
 * Returns `undefined` for defaults, rest or nested destructuring, and anything else that isn't a
 * bare name with an optional type annotation.
 *
 * @category Internal
 */
export function parseParams(
    tokens: ReadonlyArray<string>,
): {style: HelperParamStyle; params: string[]} | undefined {
    if (!tokens.length) {
        return {
            style: HelperParamStyle.Positional,
            params: [],
        };
    } else if (tokens[0] === '{') {
        const close = findClosingBracket(tokens, 0);
        if (close == undefined) {
            return undefined;
        }
        const params = splitTopLevel(tokens.slice(1, close), ',').map((part) => {
            const [name] = part;
            return part.length === 1 && check.isString(name) && isIdentifier(name)
                ? name
                : undefined;
        });
        return params.every(check.isString)
            ? {
                  style: HelperParamStyle.Object,
                  params,
              }
            : undefined;
    } else {
        const params = splitTopLevel(tokens, ',').map((part) => {
            const [
                name,
                second,
            ] = part;
            const annotationOnly =
                part.length === 1 || second === ':' || (second === '?' && part[2] === ':');
            return name && isIdentifier(name) && annotationOnly && !part.includes('=')
                ? name
                : undefined;
        });
        return params.every(check.isString)
            ? {
                  style: HelperParamStyle.Positional,
                  params,
              }
            : undefined;
    }
}

/**
 * Signature and body of a plain `function name(...) {...}` declaration, with optional `export`,
 * `default`, and `async` modifiers and type parameters. Returns `undefined` when the declaration is
 * anything more complex than that.
 *
 * @category Internal
 */
export function parseHelper(declarationText: string): HelperSignature | undefined {
    const tokens = tokenizeCode(stripComments(declarationText));
    const index = tokens.findIndex((token) => {
        return ![
            'export',
            'default',
            'async',
        ].includes(token);
    });
    if (tokens[index] !== 'function') {
        return undefined;
    }
    const name = tokens[index + 1] || '';
    if (!isIdentifier(name)) {
        return undefined;
    }
    const genericClose = tokens[index + 2] === '<' ? tokens.indexOf('>', index + 2) : undefined;
    if (genericClose === -1) {
        return undefined;
    }
    const paramsOpen = genericClose == undefined ? index + 2 : genericClose + 1;
    if (tokens[paramsOpen] !== '(') {
        return undefined;
    }
    const paramsClose = findClosingBracket(tokens, paramsOpen);
    if (paramsClose == undefined) {
        return undefined;
    }
    const parsed = parseParams(tokens.slice(paramsOpen + 1, paramsClose));
    if (!parsed) {
        return undefined;
    }
    const bodyOpen = tokens.findIndex((token, tokenIndex) => {
        return (
            tokenIndex > paramsClose &&
            token === '{' &&
            findClosingBracket(tokens, tokenIndex) === tokens.length - 1
        );
    });
    if (bodyOpen === -1) {
        return undefined;
    }
    return {
        name,
        ...parsed,
        body: tokens.slice(bodyOpen + 1, -1).join(' '),
    };
}

/**
 * The argument text per parameter name for `helper(...)` when `callText` is that whole call
 * statement. Returns `undefined` when the call has another shape, the wrong arguments, or (for an
 * object-style helper) unrecognized or missing keys.
 *
 * @category Internal
 */
export function parseCall({
    callText,
    helper,
    allowOmittedParams = false,
}: Readonly<{
    callText: string;
    helper: Readonly<HelperSignature>;
    /** Accept an object-style call that leaves some parameters out. */
    allowOmittedParams?: boolean | undefined;
}>): Map<string, string> | undefined {
    const tokens = tokenizeCode(stripComments(callText));
    if (tokens[0] !== helper.name || tokens[1] !== '(') {
        return undefined;
    }
    const close = findClosingBracket(tokens, 1);
    if (close == undefined) {
        return undefined;
    }
    const rest = tokens.slice(close + 1);
    if (!(!rest.length || (rest.length === 1 && rest[0] === ';'))) {
        return undefined;
    }
    const argTokens = tokens.slice(2, close);
    if (helper.style === HelperParamStyle.Positional) {
        const parts = splitTopLevel(argTokens, ',');
        return parts.length === helper.params.length
            ? new Map(
                  parts.map((part, position) => {
                      return [
                          assertWrap.isDefined(helper.params[position]),
                          part.join(' '),
                      ];
                  }),
              )
            : undefined;
    } else if (argTokens[0] !== '{') {
        return undefined;
    }
    const objectClose = assertWrap.isDefined(findClosingBracket(argTokens, 0));
    const trailing = argTokens.slice(objectClose + 1);
    if (!(!trailing.length || (trailing.length === 1 && trailing[0] === ','))) {
        return undefined;
    }
    const entries = splitTopLevel(argTokens.slice(1, objectClose), ',');
    const args = new Map(
        entries.flatMap(
            (
                entry,
            ): [
                string,
                string,
            ][] => {
                const [
                    key,
                    colon,
                ] = entry;
                if (!key || !isIdentifier(key)) {
                    return [];
                } else if (entry.length === 1) {
                    return [
                        [
                            key,
                            key,
                        ],
                    ];
                } else {
                    return colon === ':'
                        ? [
                              [
                                  key,
                                  entry.slice(2).join(' '),
                              ],
                          ]
                        : [];
                }
            },
        ),
    );
    if (args.size !== entries.length) {
        return undefined;
    }
    const keys = [...args.keys()].toSorted();
    if (allowOmittedParams) {
        return keys.every((key) => helper.params.includes(key)) ? args : undefined;
    }
    return keys.join(',') === helper.params.toSorted().join(',') ? args : undefined;
}

/** The nearest bracket that is still open at `index`, scanning backwards. */
function findEnclosingOpener(tokens: ReadonlyArray<string>, index: number): string | undefined {
    for (let cursor = index - 1, depth = 0; cursor >= 0; cursor--) {
        const token = assertWrap.isDefined(tokens[cursor]);
        if (isClosingBracket(token)) {
            depth += 1;
        } else if (isOpeningBracket(token)) {
            if (depth === 0) {
                return token;
            }
            depth -= 1;
        }
    }
    return undefined;
}

/**
 * The helper's body with every parameter reference replaced by its argument text, as tokens joined
 * by spaces. An object property key or a member access that happens to share a parameter's name is
 * left alone, and a shorthand property such as `{id}` becomes `{id: argument}`.
 *
 * @category Internal
 */
export function substituteArguments(
    helper: Readonly<SelectFrom<HelperSignature, {body: true}>>,
    args: ReadonlyMap<string, string>,
): string {
    const tokens = tokenizeCode(helper.body);
    return tokens
        .map((token, index) => {
            const argument = args.get(token);
            if (argument == undefined || argument === token) {
                return token;
            }
            const previous = tokens[index - 1];
            const next = tokens[index + 1];
            if (previous === '.' || next === ':') {
                return token;
            }
            const shorthand =
                (previous === '{' || previous === ',') &&
                (next === ',' || next === '}') &&
                findEnclosingOpener(tokens, index) === '{';
            return shorthand ? `${token}: ${argument}` : argument;
        })
        .join(' ');
}

/**
 * Initializer tokens of a `const name = <expression>;` declaration, without the semicolon. Returns
 * `undefined` when the text isn't that declaration, or has no initializer.
 *
 * @category Internal
 */
export function parseConstInitializer({
    declarationText,
    name,
}: Readonly<{declarationText: string; name: string}>): string[] | undefined {
    const tokens = tokenizeCode(stripComments(declarationText));
    const index = tokens.findIndex((token) => {
        return ![
            'export',
            'declare',
        ].includes(token);
    });
    if (tokens[index] !== 'const' || tokens[index + 1] !== name) {
        return undefined;
    }
    const equals = findTopLevelEquals(tokens, index + 2);
    if (equals === -1) {
        return undefined;
    }
    const end = tokens.at(-1) === ';' ? tokens.length - 1 : tokens.length;
    const initializer = tokens.slice(equals + 1, end);
    return initializer.length ? initializer : undefined;
}

/** Index of the first `=` outside brackets and type-argument angle brackets, or -1. */
function findTopLevelEquals(tokens: ReadonlyArray<string>, from: number): number {
    for (let cursor = from, depth = 0; cursor < tokens.length; cursor++) {
        const token = assertWrap.isDefined(tokens[cursor]);
        if (isOpeningBracket(token) || token === '<') {
            depth += 1;
        } else if (isClosingBracket(token) || token === '>') {
            depth -= 1;
        } else if (token === '=' && depth === 0) {
            return cursor;
        }
    }
    return -1;
}

/**
 * `text` with every standalone reference to `name` (not a property access, not an object key)
 * replaced by `replacement`, as squashed comparison text. `undefined` when `name` never occurs.
 *
 * @category Internal
 */
export function inlineReferences({
    text,
    name,
    replacement,
}: Readonly<{text: string; name: string; replacement: ReadonlyArray<string>}>): string | undefined {
    const tokens = tokenizeCode(stripComments(text));
    const references = tokens.filter((unused, index) => isReadOfName(tokens, index, name));
    if (!references.length) {
        return undefined;
    }
    return tokens
        .map((token, index) => (isReadOfName(tokens, index, name) ? replacement.join('') : token))
        .join('');
}

/** `lines` without the blank lines at either end. */
function trimBlankLines(lines: ReadonlyArray<string>): string[] {
    const first = lines.findIndex((line) => line.trim() !== '');
    return first === -1
        ? []
        : lines.slice(first, lines.findLastIndex((line) => line.trim() !== '') + 1);
}

/**
 * A zero-parameter local function that a pure-removal hunk deleted whole: its name, and its body
 * lines (between the `function name() {` line and the closing `}` line). The body must have at
 * least one line.
 *
 * @category Internal
 */
export function parseRemovedLocalFunction(
    lines: ReadonlyArray<string>,
): {name: string; bodyLines: string[]} | undefined {
    const trimmed = trimBlankLines(lines);
    const head = /^\s*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(\s*\)\s*\{\s*$/.exec(
        trimmed[0] || '',
    );
    const hasTail = /^\s*\}\s*$/.test(trimmed.at(-1) || '');
    if (!head || !hasTail || trimmed.length < 3) {
        return undefined;
    }
    return {
        name: assertWrap.isDefined(head[1]),
        bodyLines: trimmed.slice(1, -1),
    };
}

/**
 * An indented local `const name = <expression>;` that a pure-removal hunk deleted whole (blank
 * lines aside): its name and its lines. A hunk holding anything after that one statement does not
 * qualify.
 *
 * @category Internal
 */
export function parseRemovedLocalConst(
    lines: ReadonlyArray<string>,
): {name: string; lines: string[]} | undefined {
    const trimmed = trimBlankLines(lines);
    const head = /^\s+const\s+([A-Za-z_$][\w$]*)\b/.exec(trimmed[0] || '');
    if (!head || !/;\s*$/.test(assertWrap.isDefined(trimmed.at(-1)))) {
        return undefined;
    }
    const name = assertWrap.isDefined(head[1]);
    const initializer = parseConstInitializer({
        declarationText: trimmed.join(''),
        name,
    });
    if (!initializer || splitTopLevel(initializer, ';').length !== 1) {
        return undefined;
    }
    return {
        name,
        lines: trimmed,
    };
}

/**
 * How many times `text` reads `name` as a variable: not as a property access and not as an object
 * key.
 *
 * @category Internal
 */
export function countNameReads({text, name}: Readonly<{text: string; name: string}>): number {
    const tokens = tokenizeCode(stripComments(text));
    return tokens.filter((unused, index) => isReadOfName(tokens, index, name)).length;
}

/**
 * `const name: Type = <expression>` on its first line rewritten as `return <expression>`, keeping
 * the indentation. Returns `undefined` when the line doesn't declare `name` or has no top-level
 * `=`.
 *
 * @category Internal
 */
export function toReturnLine({
    line,
    name,
}: Readonly<{line: string; name: string}>): string | undefined {
    const head = new RegExp(String.raw`^(\s*)const\s+${escapeStringForRegExp(name)}\b`).exec(line);
    if (!head) {
        return undefined;
    }
    for (let index = head[0].length, depth = 0; index < line.length; index++) {
        const char = line.charAt(index);
        if ('([{<'.includes(char)) {
            depth += 1;
        } else if (')]}>'.includes(char) && !(char === '>' && line[index - 1] === '=')) {
            depth -= 1;
        } else if (
            char === '=' &&
            depth === 0 &&
            line[index + 1] !== '>' &&
            line[index + 1] !== '='
        ) {
            return `${assertWrap.isDefined(head[1])}return ${line.slice(index + 1).trimStart()}`;
        }
    }
    return undefined;
}

/** Index of the token that closes the parameter list, or -1. */
function findParamsEnd(tokens: ReadonlyArray<{token: string}>): number {
    for (let index = 0, depth = 0; index < tokens.length; index++) {
        const token = tokens[index]?.token;
        if (token === '(') {
            depth += 1;
        } else if (token === ')') {
            depth -= 1;
            if (depth === 0) {
                return index;
            }
        }
    }
    return -1;
}

/**
 * Line offsets (within `lines`) of the line that opens a function's body and the line that closes
 * it. The closing line is the last line that holds only `}`.
 *
 * @category Internal
 */
export function findFunctionBodyLineRange(
    lines: ReadonlyArray<string>,
): {open: number; close: number} | undefined {
    const tokens = lines.flatMap((line, index) => {
        return tokenizeCode(stripComments(line)).map((token) => {
            return {
                token,
                index,
            };
        });
    });
    const paramsEnd = findParamsEnd(tokens);
    const bodyOpen = tokens.slice(paramsEnd + 1).find(({token}) => token === '{');
    if (paramsEnd === -1 || !bodyOpen) {
        return undefined;
    }
    const close = lines.findLastIndex((line) => /^\s*\}\s*$/.test(line));
    return close === -1 || close <= bodyOpen.index
        ? undefined
        : {
              open: bodyOpen.index,
              close,
          };
}

/**
 * The token span in `addedTokens` that stands in for a callback: `helper(...)` itself, or that call
 * wrapped as `() => helper(...)` or `() => { helper(...); }`. `start` and `end` bound the whole
 * span, the wrapper included, and `callStart` and `callEnd` bound just the call, all inclusive.
 *
 * @category Internal
 */
export function findCallbackSpan(
    addedTokens: ReadonlyArray<string>,
    helperName: string,
): {start: number; end: number; callStart: number; callEnd: number} | undefined {
    const callStart = addedTokens.findIndex((token, index) => {
        return (
            token === helperName && addedTokens[index + 1] === '(' && addedTokens[index - 1] !== '.'
        );
    });
    if (callStart === -1) {
        return undefined;
    }
    const callEnd = findClosingBracket(addedTokens, callStart + 1);
    if (callEnd == undefined) {
        return undefined;
    }
    function before(count: number) {
        return addedTokens.slice(Math.max(0, callStart - count), callStart).join(' ');
    }
    if (before(4) === '( ) => {') {
        const afterCall = addedTokens.slice(callEnd + 1, callEnd + 3).join(' ');
        if (afterCall === '; }') {
            return {
                start: callStart - 4,
                end: callEnd + 2,
                callStart,
                callEnd,
            };
        }
        return addedTokens[callEnd + 1] === '}'
            ? {
                  start: callStart - 4,
                  end: callEnd + 1,
                  callStart,
                  callEnd,
              }
            : undefined;
    }
    return {
        start: before(3) === '( ) =>' ? callStart - 3 : callStart,
        end: callEnd,
        callStart,
        callEnd,
    };
}

/**
 * `text` with each argument expression replaced by its parameter name, matching whole tokens only.
 * Longer arguments are replaced first so one that contains another isn't split.
 *
 * @category Internal
 */
export function replaceArgumentsWithParams(
    text: string,
    args: ReadonlyMap<string, string>,
): string {
    return [...args.entries()]
        .filter(
            ([
                param,
                argument,
            ]) => squashCode(argument) !== param,
        )
        .toSorted((left, right) => right[1].length - left[1].length)
        .reduce(
            (
                current,
                [
                    param,
                    argument,
                ],
            ) => {
                const pattern = tokenizeCode(argument)
                    .map(escapeStringForRegExp)
                    .join(String.raw`\s*`);
                return current.replace(
                    new RegExp(String.raw`(?<![\w$.])${pattern}(?![\w$])`, 'g'),
                    param,
                );
            },
            text,
        );
}

/**
 * A local `const name = <initializer>;` occupying `lines` whole. Returns `undefined` for anything
 * else, and for an initializer that is an arrow function with a parenthesized parameter list.
 *
 * @category Internal
 */
export function parseLocalConst(
    lines: ReadonlyArray<string>,
): {name: string; initializer: string} | undefined {
    const text = stripComments(lines.join('')).trim();
    // eslint-disable-next-line sonarjs/super-linear-regex -- `text` is trimmed, so the lazy group never backtracks
    const match = /^const\s+([A-Za-z_$][\w$]*)\s*=\s*([\s\S]*?);?$/.exec(text);
    if (!match || !match[2]) {
        return undefined;
    }
    const tokens = tokenizeCode(match[2]);
    if (tokens.includes('=>') && tokens[0] === '(') {
        return undefined;
    }
    return {
        name: assertWrap.isDefined(match[1]),
        initializer: match[2],
    };
}

/**
 * Whether the hunk's added text is its removed text with the helper body (arguments substituted)
 * swapped for the call the PR wrote: `helper(...)`, `return helper(...)`, or the call wrapped in an
 * arrow function, statement semicolon included. The only other difference tolerated is a single
 * dropped `async` keyword on the enclosing function, which returning the async helper's promise
 * makes redundant. Returns the parsed arguments on a match.
 *
 * @category Internal
 */
export function findBodyReplacementArguments({
    removedText,
    addedText,
    helper,
}: Readonly<{
    removedText: string;
    addedText: string;
    helper: Readonly<HelperSignature>;
}>): ReadonlyMap<string, string> | undefined {
    const added = dropTrailingCommas(tokenizeCode(stripComments(addedText)));
    const removed = dropTrailingCommas(tokenizeCode(stripComments(removedText)));
    const span = findCallbackSpan(added, helper.name);
    if (!span) {
        return undefined;
    }
    const args = parseCall({
        callText: added.slice(span.callStart, span.callEnd + 1).join(' '),
        helper,
    });
    if (!args) {
        return undefined;
    }
    const start =
        span.start === span.callStart && added[span.start - 1] === 'return'
            ? span.start - 1
            : span.start;
    const end = added[span.end + 1] === ';' ? span.end + 1 : span.end;
    const body = dropTrailingCommas(tokenizeCode(substituteArguments(helper, args)));
    const bodyAt = indexOfTokenRun({
        haystack: removed,
        needle: body,
    });
    if (bodyAt === -1) {
        return undefined;
    }
    const rewired = [
        ...removed.slice(0, bodyAt),
        ...added.slice(start, end + 1),
        ...removed.slice(bodyAt + body.length),
    ];
    const addedJoined = added.join('');
    if (rewired.join('') === addedJoined) {
        return args;
    }
    const asyncAt = rewired.indexOf('async');
    if (asyncAt !== -1 && rewired.toSpliced(asyncAt, 1).join('') === addedJoined) {
        return args;
    }
    return undefined;
}
