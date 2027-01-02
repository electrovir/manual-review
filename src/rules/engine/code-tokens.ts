import {escapeStringForRegExp} from '@augment-vir/common';

/**
 * Matches the tokens of one line of code. A quoted string is one token, so a changed literal never
 * reads as a token swap.
 *
 * @category Internal
 */
export const codeTokenPattern =
    // eslint-disable-next-line sonarjs/regex-complexity -- one alternation per token kind
    /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`|[A-Za-z_$][\w$]*|\d+|\S/g;

/**
 * Tokens of a single line, using {@link codeTokenPattern}.
 *
 * @category Internal
 */
export function tokenizeLine(line: string): string[] {
    return line.match(codeTokenPattern) || [];
}

const multiLineTokenPattern =
    // eslint-disable-next-line sonarjs/regex-complexity -- one alternation per token kind
    /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`|[A-Za-z_$][\w$]*|\d+(?:\.\d+)?|\.\.\.|=>|\S/g;

/**
 * Tokens of a multi-line block of code. Unlike {@link tokenizeLine}, a string literal must close on
 * its own line (a template literal may span lines), and `...` and `=>` are single tokens, so the
 * tokens are fit for structural comparison.
 *
 * @category Internal
 */
export function tokenizeCode(text: string): string[] {
    return text.match(multiLineTokenPattern) || [];
}

const commentPattern =
    // eslint-disable-next-line sonarjs/regex-complexity, sonarjs/super-linear-regex -- one alternation per literal kind; a line comment ends at the line end
    /('(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`)|\/\*[\s\S]*?\*\/|(?:\/\/.*$)/gm;

/**
 * `text` without block comments and line comments. Comment markers inside a string or template
 * literal are kept, so `'src/*.ts'` and URLs survive.
 *
 * @category Internal
 */
export function stripComments(text: string): string {
    return text.replace(commentPattern, (unused, literal: string | undefined) => {
        return literal || '';
    });
}

/**
 * Same as {@link stripComments} but each comment turns into spaces, keeping its line breaks, so
 * everything else stays at the same line and column.
 *
 * @category Internal
 */
export function blankComments(text: string): string {
    return text.replace(commentPattern, (comment, literal: string | undefined) => {
        return literal || comment.replaceAll(/[^\n]/g, ' ');
    });
}

/**
 * All whitespace removed, comments removed first. Unlike {@link squashCode}, this also removes the
 * whitespace inside string literals.
 *
 * @category Internal
 */
export function flattenCode(text: string): string {
    return stripComments(text).replace(/\s+/g, '');
}

/**
 * The tokens of `text`, comments removed, joined with nothing between them. Two texts that differ
 * only in whitespace, comments, or line wrapping squash to the same string.
 *
 * @category Internal
 */
export function squashCode(text: string): string {
    return tokenizeCode(stripComments(text)).join('');
}

const openingBracketTokens = [
    '(',
    '[',
    '{',
];
const closingBracketTokens = [
    ')',
    ']',
    '}',
];

/**
 * Whether the token is `(`, `[`, or `{`.
 *
 * @category Internal
 */
export function isOpeningBracket(token: string) {
    return openingBracketTokens.includes(token);
}

/**
 * Whether the token is `)`, `]`, or `}`.
 *
 * @category Internal
 */
export function isClosingBracket(token: string) {
    return closingBracketTokens.includes(token);
}

/**
 * Whether the token is a plain ASCII identifier. Reserved words count as identifiers.
 *
 * @category Internal
 */
export function isIdentifier(token: string | undefined): token is string {
    return token != undefined && /^[A-Za-z_$][\w$]*$/.test(token);
}

/**
 * `name` with the lowest number from 2 up appended that `isTaken` does not reject. The return type
 * is annotated because the function is recursive.
 *
 * @category Internal
 */
export function findFreeName({
    name,
    isTaken,
    suffix = 2,
}: Readonly<{name: string; isTaken: (candidate: string) => boolean; suffix?: number}>): string {
    const candidate = `${name}${suffix}`;
    return isTaken(candidate)
        ? findFreeName({
              name,
              isTaken,
              suffix: suffix + 1,
          })
        : candidate;
}

/**
 * Index of the token that closes the bracket opened at `openIndex`, or `undefined` when it never
 * closes. Counts every bracket kind together, so it assumes balanced code.
 *
 * @category Internal
 */
export function findClosingBracket(
    tokens: ReadonlyArray<string>,
    openIndex: number,
): number | undefined {
    for (let index = openIndex, depth = 0; index < tokens.length; index++) {
        const token = tokens[index] || '';
        if (isOpeningBracket(token)) {
            depth += 1;
        } else if (isClosingBracket(token)) {
            depth -= 1;
            if (depth === 0) {
                return index;
            }
        }
    }
    return undefined;
}

/**
 * Splits tokens on `separator` where it sits outside every bracket. Empty parts are dropped.
 *
 * @category Internal
 */
export function splitTopLevel(tokens: ReadonlyArray<string>, separator: string): string[][] {
    /**
     * Filled in place: a copy of the parts per token is quadratic, and one array literal can hold
     * many thousands of tokens.
     */
    const parts: string[][] = [[]];
    tokens.reduce((outerDepth, token) => {
        const depth = outerDepth + (isOpeningBracket(token) ? 1 : isClosingBracket(token) ? -1 : 0);
        if (token === separator && depth === 0) {
            parts.push([]);
        } else {
            parts.at(-1)?.push(token);
        }
        return depth;
    }, 0);
    return parts.filter((part) => part.length > 0);
}

/**
 * Tokens without the commas that directly precede a closing bracket, which formatters add and drop.
 *
 * @category Internal
 */
export function dropTrailingCommas(tokens: ReadonlyArray<string>): string[] {
    return tokens.filter(
        (token, index) => !(token === ',' && isClosingBracket(tokens[index + 1] || '')),
    );
}

/**
 * Index at which `needle` occurs as a contiguous run inside `haystack`, or -1.
 *
 * @category Internal
 */
export function indexOfTokenRun({
    haystack,
    needle,
}: Readonly<{haystack: ReadonlyArray<string>; needle: ReadonlyArray<string>}>): number {
    if (!needle.length) {
        return -1;
    }
    return haystack.findIndex((unused, start) => {
        return needle.every((token, offset) => haystack[start + offset] === token);
    });
}

/**
 * Pattern for the identifier `name` standing alone: not part of a longer identifier.
 *
 * @category Internal
 */
export function buildWholeWordPattern(name: string) {
    return new RegExp(String.raw`(^|[^\w$])${escapeStringForRegExp(name)}([^\w$]|$)`);
}
