// cspell:words parameterless

import {assertWrap, check} from '@augment-vir/assert';
import {createArray, escapeStringForRegExp, removeDuplicates} from '@augment-vir/common';
import {commitTargets} from '../../git/commit-targets.js';
import {listChangedFiles, loadFileState, splitLines, type FileState} from '../../git/file-state.js';
import {findRegexEnd, isRegexStart} from '../engine/code-scanning.js';
import {
    findClosingBracket,
    findFreeName,
    isClosingBracket,
    isIdentifier,
    isOpeningBracket,
    splitTopLevel,
} from '../engine/code-tokens.js';
import {HelperParamStyle, parseParams} from '../engine/extracted-helper.js';
import {RulePhase, type Rule} from '../rule-shapes.js';
import {getIndent, getLineAt} from './staged-lines.js';

type Token = {
    text: string;
    at: number;
};

type Rewrite = {
    start: number;
    end: number;
    text: string;
};

type ParameterList = {
    style: HelperParamStyle;
    params: string[];
};

type Header = ParameterList & {
    name: string;
    isAsync: boolean;
    /** Whether the function is a `const name = (...) => {...}`. */
    isArrow: boolean;
    signatureStart: number;
    signatureEnd: number;
    bodyOpen: number;
};

type Substitution = {
    rewrites: Rewrite[];
    parametersClause: string;
    renameSentences: string[];
    /** Names given to inner locals, so nothing else is renamed to them. */
    claimedNames: string[];
};

type ConversionContext = {
    text: string;
    tokens: ReadonlyArray<Token>;
    texts: ReadonlyArray<string>;
    notedName: string;
    indent: string;
    noteAt: number;
    noteEnd: number;
    header: Header;
    headerIndex: number;
    headerToken: Token;
    bodyClose: number;
    declarationEnd: number;
    body: ReadonlyArray<string>;
    firstBody: number;
    blockOpen: number;
    callIndex: number;
    callClose: number | undefined;
    statementIndex: number;
    statementToken: Token;
    /** Or why the body can't be written without its parameters. */
    substitution: Substitution | string;
};

enum ObjectKeyKind {
    Key = 'key',
    Shorthand = 'shorthand',
}

type Scope = [
    start: number,
    end: number,
];

const stringLiteralPatterns = [
    String.raw`'(?:[^'\\\n]|\\.)*'`,
    String.raw`"(?:[^"\\\n]|\\.)*"`,
    String.raw`\`(?:[^\`\\]|\\.)*\``,
];

const tokenPattern = new RegExp(
    [
        ...stringLiteralPatterns,
        String.raw`[A-Za-z_$][\w$]*`,
        String.raw`\d+(?:\.\d+)?`,
        String.raw`\.\.\.`,
        '=>',
        String.raw`\S`,
    ].join('|'),
    'g',
);
const inlineSentence = ' The rest of the diff inlines it into its one call below.';
const calledInPlaceSentence = ' It is now a function called right where it is declared';
const unfinishedStatementReason =
    'the code above it does not end its statement, so a leading ( would continue it';
const statementEndTokens = [
    ';',
    '{',
    '}',
    undefined,
];

function getTokenStart(tokens: ReadonlyArray<Token>, index: number) {
    return tokens.slice(index, index + 1).reduce((sum, token) => sum + token.at, 0);
}

function getLineStart(text: string, at: number) {
    return text.lastIndexOf('\n', at - 1) + 1;
}

/** `text` with comments and regex literals blanked out, every offset and newline kept in place. */
function maskCode(text: string) {
    const ranges = [
        ...text.matchAll(
            new RegExp(
                [
                    ...stringLiteralPatterns,
                    String.raw`//[^\n]*`,
                    String.raw`/\*[\s\S]*?\*/`,
                    '/',
                ].join('|'),
                'g',
            ),
        ),
    ].reduce<
        Array<
            [
                start: number,
                end: number,
            ]
        >
    >((accumulator, match) => {
        const start = match.index;
        const lastEnd = accumulator.at(-1)?.[1] ?? 0;
        if (start < lastEnd) {
            return accumulator;
        }
        const isComment = match[0].startsWith('//') || match[0].startsWith('/*');
        const isRegex = match[0] === '/' && isRegexStart(text, start);
        return isComment || isRegex
            ? [
                  ...accumulator,
                  [
                      start,
                      isRegex ? findRegexEnd(text, start) + 1 : start + match[0].length,
                  ],
              ]
            : accumulator;
    }, []);
    return ranges.reduceRight(
        (
            current,
            [
                start,
                end,
            ],
        ) => {
            const blanked = current.slice(start, end).replaceAll(/[^\n]/g, ' ');
            /** A regex literal leaves a number behind so the tokens around it still read as a value. */
            const filler =
                current[start] === '/' && current[start + 1] !== '/' && current[start + 1] !== '*'
                    ? `0${blanked.slice(1)}`
                    : blanked;
            return `${current.slice(0, start)}${filler}${current.slice(end)}`;
        },
        text,
    );
}

/** The index where the return type annotation that starts after `afterParams` ends. */
function findBodyStart({
    texts,
    afterParams,
    isArrow,
}: Readonly<{texts: ReadonlyArray<string>; afterParams: number; isArrow: boolean}>) {
    if (texts[afterParams] !== ':') {
        return afterParams;
    }
    for (let cursor = afterParams + 1, depth = 0; cursor < texts.length; cursor++) {
        const current = getLineAt(texts, cursor);
        if (depth === 0 && (isArrow ? current === '=>' : current === '{')) {
            return cursor;
        }
        if (isOpeningBracket(current) || current === '<') {
            depth += 1;
        } else if (isClosingBracket(current) || current === '>') {
            depth -= 1;
        }
    }
    return texts.length;
}

/**
 * The function declared at `tokens[start]`, as `async function name(...) {` or `const name = async
 * (...) => {`, or why it isn't one this rule can rewrite.
 */
function parseHeader({
    texts,
    start,
}: Readonly<{texts: ReadonlyArray<string>; start: number}>): Header | string {
    function getText(index: number) {
        return getLineAt(texts, index);
    }
    const isArrow = getText(start) === 'const';
    const asyncStart = isArrow ? start + 3 : start;
    const isAsync = getText(asyncStart) === 'async';
    const nameStart = isAsync ? asyncStart + 1 : asyncStart;
    if (isArrow && getText(start + 2) === ':') {
        return 'it is a typed const';
    } else if (isArrow ? getText(start + 2) !== '=' : getText(nameStart) !== 'function') {
        return 'it is not a function';
    } else if (!isArrow && getText(nameStart + 1) === '*') {
        return 'it is a generator';
    }
    const name = isArrow ? getText(start + 1) : getText(nameStart + 1);
    const signatureStart = isArrow ? nameStart : nameStart + 2;
    if (!isIdentifier(name)) {
        return 'it has no plain name';
    } else if (getText(signatureStart) === '<') {
        return 'it is generic';
    }
    const params = parseSignature({
        texts,
        signatureStart,
        isArrow,
    });
    if (check.isString(params)) {
        return params;
    }
    const bodyStart = findBodyStart({
        texts,
        afterParams: params.afterParams,
        isArrow,
    });
    const bodyOpen = isArrow ? bodyStart + 1 : bodyStart;
    if (isArrow && getText(bodyStart) !== '=>') {
        return 'it is not an arrow function';
    } else if (getText(bodyOpen) === '{') {
        return {
            style: params.style,
            params: params.params,
            name,
            isAsync,
            isArrow,
            signatureStart,
            signatureEnd: params.afterParams - 1,
            bodyOpen,
        };
    } else {
        return 'its body is not a block';
    }
}

function parseSignature({
    texts,
    signatureStart,
    isArrow,
}: Readonly<{texts: ReadonlyArray<string>; signatureStart: number; isArrow: boolean}>):
    | (ParameterList & {afterParams: number})
    | string {
    if (texts[signatureStart] === '(') {
        const close = findClosingBracket(texts, signatureStart);
        if (close == undefined) {
            return 'its parameter list does not close';
        }
        const params = parseParams(texts.slice(signatureStart + 1, close));
        return params
            ? {
                  ...params,
                  afterParams: close + 1,
              }
            : 'its parameters are not plain names';
    }
    return isArrow && isIdentifier(texts[signatureStart]) && texts[signatureStart + 1] === '=>'
        ? {
              style: HelperParamStyle.Positional,
              params: [getLineAt(texts, signatureStart)],
              afterParams: signatureStart + 1,
          }
        : 'it is not a function';
}

function assignsTo(tokens: ReadonlyArray<string>, name: string) {
    return tokens.some((token, index) => {
        if (token !== name || tokens[index - 1] === '.') {
            return false;
        }
        const before = tokens.slice(Math.max(0, index - 2), index).join('');
        if (before === '++' || before === '--') {
            return true;
        }
        const operator = tokens
            .slice(index + 1, index + 4)
            .join('')
            .split(/[^-+*/%&|^?<>]/, 1)
            .join('');
        if (operator === '++' || operator === '--') {
            return true;
        }
        const cursor = index + 1 + operator.length;
        const isAssignment =
            tokens[cursor] === '=' && tokens[cursor + 1] !== '=' && tokens[cursor + 1] !== '>';
        return isAssignment && operator !== '<' && operator !== '>';
    });
}

/**
 * Whether the call is the first thing its statement evaluates and runs every time the statement
 * does, judged by the tokens before it. A call with nothing before it but `await` is the whole
 * statement. Gives the reason when the function cannot be called in place of its declaration.
 */
function findCallPlacement({
    prefix,
    isAsync,
    params,
}: Readonly<{
    prefix: ReadonlyArray<string>;
    isAsync: boolean;
    params: ReadonlyArray<string>;
}>): {asStatement: boolean} | string {
    const first = getLineAt(prefix, 0);
    const isDeclaration = [
        'const',
        'let',
        'var',
    ].includes(first);
    if (isDeclaration && (!isIdentifier(prefix[1]) || prefix[2] !== '=')) {
        return 'its statement declares more than one plain name';
    } else if (isDeclaration && params.includes(getLineAt(prefix, 1))) {
        return 'its statement declares one of its arguments';
    }
    const isAssignment = !isDeclaration && isIdentifier(first) && prefix[1] === '=';
    const index = isDeclaration ? 3 : isAssignment ? 2 : 0;
    const rest = prefix.slice(index);
    const awaitAt = rest.indexOf('await');
    if (awaitAt !== -1 && awaitAt !== rest.length - 1) {
        return 'something else is awaited before its call';
    } else if (index === 0 && rest.every((token) => token === 'await')) {
        return {
            asStatement: true,
        };
    } else if (isAsync && awaitAt === -1) {
        return 'its async call is not awaited';
    } else {
        return rest.every((token, position) => {
            return (
                [
                    'if',
                    'switch',
                    'return',
                    'throw',
                    'void',
                    '(',
                    '!',
                ].includes(token) ||
                (token === 'await' && position === awaitAt)
            );
        })
            ? {
                  asStatement: false,
              }
            : 'its call is not the first thing its statement evaluates, or it runs conditionally, in a loop, or in a callback';
    }
}

function readPlainArgument(part: ReadonlyArray<string>) {
    const read = part.join('');
    return /^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*$/.test(read) &&
        ![
            'await',
            'new',
            'typeof',
            'void',
            'delete',
            'yield',
        ].includes(getLineAt(part, 0))
        ? read
        : undefined;
}

/**
 * The argument text per parameter when every argument is a plain read: a name, or a name followed
 * by property accesses (`warrantyPolicy.id`). Anything that calls, awaits, assigns, or builds a
 * value could act differently when read more than once, so it gives undefined.
 */
function findPlainArguments({
    callArgs,
    style,
    params,
}: Readonly<{callArgs: ReadonlyArray<string>} & ParameterList>): Map<string, string> | undefined {
    if (style === HelperParamStyle.Positional) {
        const parts = splitTopLevel(callArgs, ',');
        const reads = parts.map(readPlainArgument);
        return parts.length !== params.length || reads.includes(undefined)
            ? undefined
            : new Map(
                  params.map((param, position) => {
                      return [
                          param,
                          assertWrap.isDefined(reads[position]),
                      ];
                  }),
              );
    } else if (callArgs[0] !== '{') {
        return undefined;
    }
    const close = assertWrap.isDefined(findClosingBracket(callArgs, 0));
    const trailing = callArgs.slice(close + 1);
    if (!(trailing.length === 0 || (trailing.length === 1 && trailing[0] === ','))) {
        return undefined;
    }
    const entries = splitTopLevel(callArgs.slice(1, close), ',').map((entry) => {
        const key = getLineAt(entry, 0);
        const colon = getLineAt(entry, 1);
        if (entry.length === 1 && isIdentifier(key)) {
            return [
                key,
                key,
            ] as const;
        }
        const read = colon === ':' ? readPlainArgument(entry.slice(2)) : undefined;
        return read && isIdentifier(key)
            ? ([
                  key,
                  read,
              ] as const)
            : undefined;
    });
    if (entries.includes(undefined) || entries.length !== params.length) {
        return undefined;
    }
    const byParam = new Map(entries.filter((entry) => entry != undefined));
    return params.every((param) => byParam.has(param)) ? byParam : undefined;
}

/**
 * Whether the `{` at `index` opens an object literal rather than a block, judged by the token
 * before it.
 */
function opensObject(tokens: ReadonlyArray<string>, index: number) {
    return [
        '(',
        '=',
        ',',
        ':',
        '[',
        '?',
        'return',
        'const',
        'let',
        'var',
    ].includes(getLineAt(tokens, index - 1));
}

/** Index of the bracket that encloses `tokens[index]`, if any. */
function findEnclosingOpener(tokens: ReadonlyArray<string>, index: number) {
    for (let cursor = index - 1, depth = 0; cursor >= 0; cursor--) {
        const current = getLineAt(tokens, cursor);
        if (isClosingBracket(current)) {
            depth += 1;
        } else if (isOpeningBracket(current)) {
            if (depth === 0) {
                return cursor;
            }
            depth -= 1;
        }
    }
    return undefined;
}

/** The range of the block (or `for` loop) that a declaration keyword at `keyword` is visible in. */
function findBlockScope(texts: ReadonlyArray<string>, keyword: number): Scope | undefined {
    const open = findEnclosingOpener(texts, keyword);
    if (open == undefined) {
        return undefined;
    }
    const close = findClosingBracket(texts, open);
    if (texts[open] === '{') {
        return close == undefined
            ? undefined
            : [
                  open,
                  close,
              ];
    } else if (
        texts[open] === '(' &&
        texts[open - 1] === 'for' &&
        close != undefined &&
        texts[close + 1] === '{'
    ) {
        const bodyClose = findClosingBracket(texts, close + 1);
        return bodyClose == undefined
            ? undefined
            : [
                  open,
                  bodyClose,
              ];
    } else {
        return undefined;
    }
}

/**
 * The scopes of a name at `index` that is declared as a parameter: none when it is not a parameter,
 * one, or `[undefined]` when its reach cannot be told.
 */
function findParameterScope({
    texts,
    from,
    index,
}: Readonly<{texts: ReadonlyArray<string>; from: number; index: number}>): Array<
    Scope | undefined
> {
    for (
        let cursor = findEnclosingOpener(texts, index);
        cursor != undefined && cursor > from;
        cursor = findEnclosingOpener(texts, cursor)
    ) {
        const opener = getLineAt(texts, cursor);
        const close = findClosingBracket(texts, cursor) ?? cursor;
        const owner = getLineAt(texts, cursor - 1);
        if (
            opener !== '(' &&
            [
                'const',
                'let',
                'var',
            ].includes(owner)
        ) {
            return owner === 'var' ? [undefined] : [findBlockScope(texts, cursor - 1)];
        }
        const after = texts[close + 1];
        const namedBlock =
            after === '{' &&
            isIdentifier(owner) &&
            ![
                'if',
                'while',
                'for',
                'switch',
                'with',
            ].includes(owner);
        if (opener === '(' && (after === '=>' || owner === 'catch' || namedBlock)) {
            const bodyOpen = after === '=>' ? close + 2 : close + 1;
            const bodyClose =
                texts[bodyOpen] === '{' ? findClosingBracket(texts, bodyOpen) : undefined;
            return [
                bodyClose == undefined
                    ? undefined
                    : [
                          cursor,
                          bodyClose,
                      ],
            ];
        } else if (
            opener === '(' ||
            opener === '[' ||
            (opener === '{' && !opensObject(texts, cursor))
        ) {
            return [];
        }
    }
    return [];
}

/** The scopes of the declaration of `name` at `index`: none, one, or one that cannot be told. */
function findDeclarationScope({
    texts,
    from,
    index,
}: Readonly<{texts: ReadonlyArray<string>; from: number; index: number}>): Array<
    Scope | undefined
> {
    const before = getLineAt(texts, index - 1);
    if (before === 'var') {
        return [undefined];
    } else if (
        [
            'const',
            'let',
            'class',
            'function',
        ].includes(before)
    ) {
        return [findBlockScope(texts, index - 1)];
    } else if (texts[index + 1] === '=>') {
        const close = texts[index + 2] === '{' ? findClosingBracket(texts, index + 2) : undefined;
        return [
            close == undefined
                ? undefined
                : [
                      index,
                      close,
                  ],
        ];
    } else {
        return findParameterScope({
            texts,
            from,
            index,
        });
    }
}

/**
 * The token range each declaration of `name` between `from` and `to` is visible in: a `const`,
 * `let`, `class`, or `function` in its block (or its `for` loop), a destructured name in its
 * pattern's block, and a nested function's, arrow's, or `catch`'s parameter in that function or
 * block. A `var`, an arrow with an expression body, or anything else whose reach is not a bracketed
 * range gives undefined.
 */
function findDeclarationScopes({
    texts,
    from,
    to,
    name,
}: Readonly<{texts: ReadonlyArray<string>; from: number; to: number; name: string}>):
    | Scope[]
    | undefined {
    const scopes = createArray(Math.max(to - from, 0), (offset) => from + offset)
        .filter((index) => texts[index] === name && texts[index - 1] !== '.')
        .flatMap((index) => {
            return findDeclarationScope({
                texts,
                from,
                index,
            });
        });
    return scopes.includes(undefined) ? undefined : scopes.filter((scope) => scope != undefined);
}

/**
 * Whether `index` is an object key (left alone) or a shorthand property (rewritten as `name:
 * value`).
 */
function findObjectKeyKind(texts: ReadonlyArray<string>, index: number) {
    const enclosing = findEnclosingOpener(texts, index);
    const isInObject =
        enclosing != undefined && texts[enclosing] === '{' && opensObject(texts, enclosing);
    const isAfterKeyStart = texts[index - 1] === '{' || texts[index - 1] === ',';
    if (!isInObject || !isAfterKeyStart) {
        return undefined;
    }
    return texts[index + 1] === ':'
        ? ObjectKeyKind.Key
        : texts[index + 1] === ',' || texts[index + 1] === '}'
          ? ObjectKeyKind.Shorthand
          : undefined;
}

function buildRenameRewrites({
    tokens,
    texts,
    indexes,
    name,
    replacement,
}: Readonly<{
    tokens: ReadonlyArray<Token>;
    texts: ReadonlyArray<string>;
    indexes: ReadonlyArray<number>;
    name: string;
    replacement: string;
}>): Rewrite[] {
    return indexes.flatMap((index) => {
        const kind = findObjectKeyKind(texts, index);
        const at = getTokenStart(tokens, index);
        return kind === ObjectKeyKind.Key
            ? []
            : [
                  {
                      start: at,
                      end: at + name.length,
                      text:
                          kind === ObjectKeyKind.Shorthand
                              ? `${name}: ${replacement}`
                              : replacement,
                  },
              ];
    });
}

function buildParametersClause({
    header,
    substituted,
}: Readonly<{
    header: Header;
    substituted: ReadonlyArray<
        readonly [
            string,
            string,
        ]
    >;
}>) {
    if (!header.params.length) {
        return '';
    }
    return substituted.length
        ? `, with its parameters dropped and what its one call passed written in their place (${substituted
              .map(
                  ([
                      param,
                      read,
                  ]) => read + ' for ' + param,
              )
              .join(', ')})`
        : ', with its parameters dropped because its one call passed variables of the same names';
}

/**
 * What it takes to write the body without its parameters: each argument read in place of its
 * parameter, and every inner local that would hide what an argument reads renamed. Gives the reason
 * when an argument is more than a plain read, or the body's names cannot be safely told apart.
 */
function buildSubstitution({
    tokens,
    texts,
    header,
    body,
    firstBody,
    bodyClose,
    args,
}: Readonly<{
    tokens: ReadonlyArray<Token>;
    texts: ReadonlyArray<string>;
    header: Header;
    body: ReadonlyArray<string>;
    firstBody: number;
    bodyClose: number;
    args: Map<string, string> | undefined;
}>): Substitution | string {
    if (!args) {
        return 'an argument at its call is not a plain read of a variable or its properties';
    }
    const substituted = [...args].filter(
        ([
            param,
            read,
        ]) => param !== read,
    );
    const innerRenames = removeDuplicates(
        substituted.flatMap(
            ([
                param,
                read,
            ]) => {
                return [
                    param,
                    ...read.split(/\??\./).slice(0, 1),
                ];
            },
        ),
    ).map((name) => {
        return {
            name,
            scopes: findDeclarationScopes({
                texts,
                from: firstBody,
                to: bodyClose,
                name,
            }),
        };
    });
    if (innerRenames.some(({scopes}) => !scopes)) {
        return 'its body declares a name an argument needs where its reach cannot be told (a var, or an arrow without braces)';
    } else if (
        substituted.some(([param]) => {
            return body.some((token) => {
                return (
                    token.startsWith('`') &&
                    new RegExp(
                        String.raw`\$\{[^}]*(?<![\w$.])${escapeStringForRegExp(param)}(?![\w$])`,
                    ).test(token)
                );
            });
        })
    ) {
        return 'its body reads a parameter inside a template literal';
    }
    const renamedLocals = innerRenames
        .flatMap(({name, scopes}) => {
            return scopes?.length
                ? [
                      {
                          name,
                          scopes,
                      },
                  ]
                : [];
        })
        .reduce<{
            taken: string[];
            locals: Array<{name: string; renamed: string; indexes: number[]}>;
        }>(
            (accumulator, {name, scopes}) => {
                const renamed = findFreeName({
                    name,
                    isTaken(candidate) {
                        return texts.includes(candidate) || accumulator.taken.includes(candidate);
                    },
                });
                return {
                    taken: [
                        ...accumulator.taken,
                        renamed,
                    ],
                    locals: [
                        ...accumulator.locals,
                        {
                            name,
                            renamed,
                            indexes: removeDuplicates(
                                scopes.flatMap(
                                    ([
                                        start,
                                        end,
                                    ]) => {
                                        return texts
                                            .slice(start, end + 1)
                                            .flatMap((token, offset) => {
                                                return token === name &&
                                                    texts[start + offset - 1] !== '.'
                                                    ? [start + offset]
                                                    : [];
                                            });
                                    },
                                ),
                            ),
                        },
                    ],
                };
            },
            {
                taken: [],
                locals: [],
            },
        );
    const renamedIndexes = renamedLocals.locals.flatMap(({indexes}) => indexes);
    return {
        rewrites: [
            ...renamedLocals.locals.flatMap(({name, renamed, indexes}) => {
                return buildRenameRewrites({
                    tokens,
                    texts,
                    indexes,
                    name,
                    replacement: renamed,
                });
            }),
            ...substituted.flatMap(
                ([
                    param,
                    read,
                ]) => {
                    return buildRenameRewrites({
                        tokens,
                        texts,
                        name: param,
                        replacement: read,
                        indexes: body.flatMap((token, offset) => {
                            const index = firstBody + offset;
                            return token !== param ||
                                texts[index - 1] === '.' ||
                                renamedIndexes.includes(index)
                                ? []
                                : [index];
                        }),
                    });
                },
            ),
        ],
        parametersClause: buildParametersClause({
            header,
            substituted,
        }),
        renameSentences: renamedLocals.locals.map(({name, renamed}) => {
            return ` Inside it, ${name} is renamed to ${renamed} so it does not hide what its call passed.`;
        }),
        claimedNames: renamedLocals.taken,
    };
}

/**
 * The rewrites that turn the function into a value, called right where it is declared, or why it
 * can't be one.
 */
function buildCallInPlace({
    text,
    tokens,
    texts,
    noteAt,
    noteEnd,
    header,
    headerIndex,
    headerToken,
    bodyClose,
    declarationEnd,
    body,
    blockOpen,
    callIndex,
    callClose,
    statementIndex,
    statementToken,
    substitution,
}: Readonly<ConversionContext>): Rewrite[] | string {
    if (callClose == undefined) {
        return 'its one reference is not a call';
    }
    const placement = findCallPlacement({
        prefix: texts.slice(statementIndex, callIndex),
        isAsync: header.isAsync,
        params: header.params,
    });
    if (check.isString(placement)) {
        return placement;
    } else if (check.isString(substitution)) {
        return substitution;
    }
    const ownerClose = texts[blockOpen - 1] === '=>' ? blockOpen - 2 : blockOpen - 1;
    const ownerParams =
        texts[ownerClose] === ')'
            ? texts.slice(texts.lastIndexOf('(', ownerClose), ownerClose)
            : [];
    const constName =
        !placement.asStatement && ownerParams.includes(header.name)
            ? findFreeName({
                  name: header.name,
                  isTaken(candidate) {
                      return (
                          texts.includes(candidate) || substitution.claimedNames.includes(candidate)
                      );
                  },
              })
            : header.name;
    if (placement.asStatement && texts[callClose + 1] !== ';') {
        return 'its call statement does not end with a semicolon';
    }
    const statementEnd = getTokenStart(tokens, callClose + 1) + 1;
    const lineEnd = text.indexOf('\n', statementEnd);
    if (
        placement.asStatement &&
        text.slice(statementEnd, lineEnd === -1 ? text.length : lineEnd).trim() !== ''
    ) {
        return 'something follows its call statement on the same line';
    }
    const bodyAwaits = header.isAsync && body.includes('await');
    const awaited = texts[callIndex - 1] === 'await';
    const opener = placement.asStatement
        ? `${awaited ? 'await ' : ''}(${header.isAsync && (bodyAwaits || !awaited) ? 'async ' : ''}() => `
        : header.isAsync
          ? 'await (async () => '
          : '(() => ';
    if (
        placement.asStatement &&
        opener.startsWith('(') &&
        !statementEndTokens.includes(texts[headerIndex - 1])
    ) {
        return unfinishedStatementReason;
    }
    const renameSentences = [
        constName === header.name
            ? ''
            : ` It is named ${constName} because ${header.name} already names a parameter of the function it sits in.`,
        ...substitution.renameSentences,
    ].join('');
    const added = placement.asStatement
        ? `${calledInPlaceSentence}${substitution.parametersClause}, in place of its one call.${renameSentences} The rest of the diff inlines it here.`
        : `${calledInPlaceSentence}${substitution.parametersClause}.${renameSentences} The rest of the diff inlines it into its one use below.`;
    const noteText = text.slice(noteAt, noteEnd);
    return [
        {
            start: noteAt,
            end: noteEnd,
            text: noteText.includes(inlineSentence)
                ? noteText.replace(inlineSentence, added)
                : `${noteText}${added}`,
        },
        {
            start: headerToken.at,
            end: getTokenStart(tokens, header.bodyOpen),
            text: placement.asStatement ? opener : `const ${constName} = ${opener}`,
        },
        ...substitution.rewrites,
        {
            start: getTokenStart(tokens, bodyClose) + 1,
            end: getTokenStart(tokens, declarationEnd) + 1,
            text: ')();',
        },
        placement.asStatement
            ? {
                  start: getLineStart(text, statementToken.at),
                  end: lineEnd === -1 ? text.length : lineEnd + 1,
                  text: '',
              }
            : {
                  start: getTokenStart(
                      tokens,
                      awaited && header.isAsync ? callIndex - 1 : callIndex,
                  ),
                  end: getTokenStart(tokens, callClose) + 1,
                  text: constName,
              },
    ];
}

/**
 * The rewrites that write the function as an arrow at its one use, called in place or passed by
 * name, or why it can't be written there.
 */
function buildArrowAtUse({
    text,
    tokens,
    texts,
    notedName,
    indent,
    noteAt,
    noteEnd,
    header,
    headerIndex,
    headerToken,
    bodyClose,
    declarationEnd,
    body,
    firstBody,
    blockOpen,
    callIndex,
    callClose,
    statementIndex,
    substitution,
}: Readonly<ConversionContext>): Rewrite[] | string {
    const isCall = callClose != undefined;
    if (
        !isCall &&
        !(
            [
                '(',
                ',',
            ].includes(getLineAt(texts, callIndex - 1)) &&
            [
                ')',
                ',',
            ].includes(getLineAt(texts, callIndex + 1))
        )
    ) {
        return 'its one reference is neither a call nor a callback passed by name';
    }
    const activeSubstitution = isCall && !check.isString(substitution) ? substitution : undefined;
    const declaredInBody = body.filter((token) => {
        return (
            isIdentifier(token) &&
            (
                findDeclarationScopes({
                    texts,
                    from: firstBody,
                    to: bodyClose,
                    name: token,
                }) ?? [
                    [
                        0,
                        0,
                    ],
                ]
            ).length > 0
        );
    });
    const hidden = removeDuplicates(body).find((name) => {
        if (
            !isIdentifier(name) ||
            declaredInBody.includes(name) ||
            (!activeSubstitution && header.params.includes(name))
        ) {
            return false;
        }
        const scopes = findDeclarationScopes({
            texts,
            from: declarationEnd + 1,
            to: callIndex,
            name,
        });
        return (
            !scopes ||
            scopes.some(
                ([
                    start,
                    end,
                ]) => start > blockOpen && start < callIndex && end > callIndex,
            )
        );
    });
    if (hidden) {
        return `${hidden}, which its body reads, is declared again between its declaration and its use`;
    }
    const useLineStart = getLineStart(text, getTokenStart(tokens, callIndex));
    const useIndent = getIndent(text.slice(useLineStart));
    const shift = useIndent.length - indent.length;
    function reindent(block: string) {
        return block.split('\n').map((line, position) => {
            if (position === 0 || line.trim() === '') {
                return line;
            }
            return shift >= 0
                ? `${' '.repeat(shift)}${line}`
                : line.startsWith(' '.repeat(-shift))
                  ? line.slice(-shift)
                  : undefined;
        });
    }
    const bodyStartAt = getTokenStart(tokens, header.bodyOpen);
    const bodyEndAt = getTokenStart(tokens, bodyClose) + 1;
    const bodyText = (activeSubstitution?.rewrites || [])
        .toSorted((left, right) => right.start - left.start)
        .reduce(
            (current, rewrite) => {
                return `${current.slice(0, rewrite.start - bodyStartAt)}${rewrite.text}${current.slice(rewrite.end - bodyStartAt)}`;
            },
            text.slice(bodyStartAt, bodyEndAt),
        );
    const signatureEndAt =
        getTokenStart(tokens, header.signatureEnd) + getLineAt(texts, header.signatureEnd).length;
    const returnType = text
        .slice(
            signatureEndAt,
            getTokenStart(tokens, header.isArrow ? header.bodyOpen - 1 : header.bodyOpen),
        )
        .trim();
    const parameterText = activeSubstitution
        ? '()'
        : text.slice(getTokenStart(tokens, header.signatureStart), signatureEndAt);
    const arrowLines = reindent(
        `${header.isAsync ? 'async ' : ''}${parameterText}${returnType} => ${bodyText}`,
    );
    const docLines = reindent(
        `\n${text.slice(noteEnd + 1, getLineStart(text, headerToken.at))}`,
    ).slice(1);
    const declarationLineEnd = text.indexOf('\n', getTokenStart(tokens, declarationEnd) + 1);
    if (
        [
            ...arrowLines,
            ...docLines,
        ].includes(undefined)
    ) {
        return 'one of its lines is indented too little to shift left to the indentation of its use';
    } else if (
        text.slice(getTokenStart(tokens, declarationEnd) + 1, declarationLineEnd).trim() !== ''
    ) {
        return 'something follows its declaration on the same line';
    } else if (
        callIndex === statementIndex &&
        !statementEndTokens.includes(texts[headerIndex - 1])
    ) {
        return unfinishedStatementReason;
    }
    const arrow = arrowLines.join('\n');
    const note = `${useIndent}// REVIEW NOTE: ${notedName} was moved here from its top-level declaration and is now an arrow ${isCall ? 'called in place' : 'passed'} at its use${activeSubstitution?.parametersClause || ''}.${activeSubstitution?.renameSentences.join('') || ''} The rest of the diff inlines it here.\n`;
    return [
        {
            start: getLineStart(text, noteAt),
            end: declarationLineEnd + 1,
            text: '',
        },
        {
            start: useLineStart,
            end: useLineStart,
            text: `${note}${docLines.join('\n')}`,
        },
        isCall
            ? {
                  start: getTokenStart(tokens, callIndex),
                  end: getTokenStart(tokens, callClose) + 1,
                  text: `(${arrow})(${activeSubstitution ? '' : text.slice(getTokenStart(tokens, callIndex + 1) + 1, getTokenStart(tokens, callClose))})`,
              }
            : {
                  start: getTokenStart(tokens, callIndex),
                  end: getTokenStart(tokens, callIndex) + header.name.length,
                  text: arrow,
              },
    ];
}

/**
 * The rewrites that turn the function under the note at `noteAt` into an immediately-called one, or
 * why it stays a function.
 */
function convert({
    text,
    tokens,
    texts,
    noteAt,
    noteEnd,
    indent,
    notedName,
}: Readonly<{
    text: string;
    tokens: ReadonlyArray<Token>;
    texts: ReadonlyArray<string>;
    noteAt: number;
    noteEnd: number;
    indent: string;
    notedName: string;
}>): Rewrite[] | string {
    const headerIndex = tokens.findIndex((token) => token.at > noteEnd);
    const headerToken = tokens[headerIndex];
    if (
        !headerToken ||
        text.slice(getLineStart(text, headerToken.at), headerToken.at) !== indent ||
        ![
            'function',
            'async',
            'const',
        ].includes(headerToken.text)
    ) {
        return 'no function declaration sits right under its note';
    }
    const header = parseHeader({
        texts,
        start: headerIndex,
    });
    if (check.isString(header)) {
        return header;
    } else if (
        header.name !== notedName &&
        !text.slice(noteAt, noteEnd).includes(`renamed to ${header.name} `)
    ) {
        return `the declaration under its note is ${header.name}, not the function the note names`;
    }
    const nameIndex = headerIndex + (texts[headerIndex] === 'async' ? 2 : 1);
    const bodyClose = findClosingBracket(texts, header.bodyOpen);
    if (bodyClose == undefined) {
        return 'its body does not close';
    }
    const declarationEnd = texts[bodyClose + 1] === ';' ? bodyClose + 1 : bodyClose;
    const body = texts.slice(header.bodyOpen + 1, bodyClose);
    function bodyReads(word: string) {
        return body.some((token, index) => token === word && body[index - 1] !== '.');
    }
    if (bodyReads('this') || bodyReads('arguments')) {
        return 'its body reads this or arguments';
    } else if (header.params.some((name) => assignsTo(body, name))) {
        return 'its body assigns a parameter';
    }
    const blockOpen = findEnclosingOpener(texts, headerIndex) ?? -1;
    const blockClose =
        blockOpen === -1 ? texts.length : (findClosingBracket(texts, blockOpen) ?? texts.length);
    const references = texts.flatMap((token, index) => {
        return token === header.name &&
            texts[index - 1] !== '.' &&
            index !== nameIndex &&
            index > blockOpen &&
            index < blockClose
            ? [index]
            : [];
    });
    const [
        callIndex,
        ...otherReferences
    ] = references;
    const statementIndex = declarationEnd + 1;
    if (callIndex == undefined || otherReferences.length) {
        return `it has ${references.length} references in its block, not one`;
    } else if (callIndex <= declarationEnd) {
        return 'its one reference is not below its declaration';
    }
    const statementToken = assertWrap.isDefined(tokens[statementIndex]);
    if (text.slice(getLineStart(text, statementToken.at), statementToken.at).trim() !== '') {
        return 'its use is not in the statement right below it';
    }
    const callClose =
        texts[callIndex + 1] === '(' ? findClosingBracket(texts, callIndex + 1) : undefined;
    if (texts[callIndex + 1] === '(' && callClose == undefined) {
        return 'its call does not close';
    }
    const firstBody = header.bodyOpen + 1;
    const context: ConversionContext = {
        text,
        tokens,
        texts,
        notedName,
        indent,
        noteAt,
        noteEnd,
        header,
        headerIndex,
        headerToken,
        bodyClose,
        declarationEnd,
        body,
        firstBody,
        blockOpen,
        callIndex,
        callClose,
        statementIndex,
        statementToken,
        substitution: buildSubstitution({
            tokens,
            texts,
            header,
            body,
            firstBody,
            bodyClose,
            args:
                callClose == undefined
                    ? undefined
                    : findPlainArguments({
                          callArgs: texts.slice(callIndex + 2, callClose),
                          style: header.style,
                          params: header.params,
                      }),
        }),
    };
    const calledInPlace = buildCallInPlace(context);
    if (!check.isString(calledInPlace)) {
        return calledInPlace;
    }
    const arrowAtUse = buildArrowAtUse(context);
    if (!check.isString(arrowAtUse)) {
        return arrowAtUse;
    }
    return calledInPlace === arrowAtUse
        ? calledInPlace
        : `${calledInPlace}, and it can't be written as an arrow at its use because ${arrowAtUse}`;
}

/**
 * The file's lines with every function that can be converted rewritten, and a note for each one
 * that stays a function.
 */
function rewriteFile(state: FileState) {
    const text = state.oldLines.join('');
    const tokens = [
        ...maskCode(text).matchAll(tokenPattern),
    ].map((match) => {
        return {
            text: match[0],
            at: match.index,
        };
    });
    const texts = tokens.map((token) => token.text);
    const conversions = [
        ...text.matchAll(
            /^([ \t]*)\/\/ REVIEW NOTE: ([A-Za-z_$][\w$]*) was moved here from its top-level declaration\..*$/gm,
        ),
    ]
        .filter((match) => !match[0].includes(calledInPlaceSentence))
        .reduce<{
            claimed: Array<
                [
                    number,
                    number,
                ]
            >;
            rewrites: Rewrite[];
            notes: string[];
        }>(
            (accumulator, match) => {
                const notedName = assertWrap.isDefined(match[2]);
                const converted = convert({
                    text,
                    tokens,
                    texts,
                    noteAt: match.index,
                    noteEnd: match.index + match[0].length,
                    indent: assertWrap.isDefined(match[1]),
                    notedName,
                });
                if (check.isString(converted)) {
                    return {
                        ...accumulator,
                        notes: [
                            ...accumulator.notes,
                            `${state.path}: ${notedName} left as a function: ${converted}.`,
                        ],
                    };
                }
                const start = Math.min(...converted.map((rewrite) => rewrite.start));
                const end = Math.max(...converted.map((rewrite) => rewrite.end));
                /** A conversion inside code another one rewrites waits for the next run. */
                return accumulator.claimed.some(
                    ([
                        claimedStart,
                        claimedEnd,
                    ]) => {
                        return start < claimedEnd && claimedStart < end;
                    },
                )
                    ? accumulator
                    : {
                          ...accumulator,
                          claimed: [
                              ...accumulator.claimed,
                              [
                                  start,
                                  end,
                              ],
                          ],
                          rewrites: [
                              ...accumulator.rewrites,
                              ...converted,
                          ],
                      };
            },
            {
                claimed: [],
                rewrites: [],
                notes: [],
            },
        );
    return {
        notes: conversions.notes,
        target: conversions.rewrites.length
            ? splitLines(
                  conversions.rewrites
                      .toSorted((left, right) => right.start - left.start)
                      .reduce((current, rewrite) => {
                          return `${current.slice(0, rewrite.start)}${rewrite.text}${current.slice(rewrite.end)}`;
                      }, text),
              )
            : undefined,
    };
}

/**
 * Turns a function the inlined-functions rule moved to its one call site into a parameterless
 * function called right where it is declared, so the review diff compares the inline against a
 * value instead of against a function definition and a call:
 *
 *     async function isLegacy({policy}: {policy: Policy}) {...}
 *     if (await isLegacy({policy})) {
 *
 * Becomes
 *
 *     const isLegacy = await (async () => {...})();
 *     if (isLegacy) {
 *
 * The body, its doc comment, and its returns stay as they are. Only a function the
 * inlined-functions rule placed is touched (found by its review note), and only when the rewrite
 * cannot change behavior:
 *
 * - Every argument at the call is a plain read of a variable, or its properties, so the body can read
 *   the same values without its parameters;
 * - The call is the first thing its statement evaluates and is not behind `&&`, `||`, `??`, `?:`, a
 *   loop, or a nested callback, since the function now runs at its declaration;
 * - The body does not assign a parameter or read `this` or `arguments`, and does not call itself.
 *
 * The arrow of an async function is `async` and awaited where the call's value is used. As a call
 * statement it keeps the call's `await`, and is `async` when the body awaits or the call was not
 * awaited. A function that cannot be called at its declaration is instead written as an arrow at
 * its use, and anything else stays as it was, with a note saying why.
 *
 * @category Util
 */
export const inlinedFunctionsAsValuesRule: Rule = {
    name: 'typescript/inlined-functions-as-values',
    phase: RulePhase.PartialFiles,
    run({git, excludePathspecs}) {
        const files = listChangedFiles({
            git,
            excludePathspecs,
        }).flatMap((path) => {
            const state = loadFileState(git, path);
            return state?.blobHash == undefined
                ? []
                : [
                      {
                          state,
                          ...rewriteFile(state),
                      },
                  ];
        });
        const targets = files.flatMap(({state, target}) => {
            return target
                ? [
                      {
                          state,
                          target,
                      },
                  ]
                : [];
        });
        if (targets.length) {
            commitTargets({
                git,
                targets,
                message: 'Commit inlined functions called where they are declared',
            });
        }
        return files.flatMap((file) => file.notes);
    },
};
