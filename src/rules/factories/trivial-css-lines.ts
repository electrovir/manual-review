import {assertWrap} from '@augment-vir/assert';
import {createArray} from '@augment-vir/common';
import {type CssVocabulary} from './css-vocabulary.js';

const propertyPattern = /^[a-z][a-z-]*$/;
const declarationPattern = /^([a-z][a-z-]*)\s?:(.+);$/;
const declarationStart = /^[a-z][a-z-]*\s*:/;
const selectorFragment = /^[^{}:;]+,$/;
const commentLine = /^\/\*[\s\S]*\*\/$/;
const bareWordPattern = /^-?[A-Za-z_][\w-]*$/;

const identifierPath = String.raw`[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*|\['[^']*'\]|\["[^"]*"\])*`;

/** An interpolation that only reads a value: identifiers, dots, and bracketed string keys. */
const readOnlyInterpolation = new RegExp(String.raw`^\$\{\s*${identifierPath}\s*\}$`);

/** An interpolation that calls one helper. Whether its arguments are plain data is checked after. */
const callInterpolation = new RegExp(String.raw`^\$\{\s*${identifierPath}\(([\s\S]*)\)\s*\}$`);

const unsafeInArguments = /`|=>|=|;|\?|&|\||\$\{|\bfunction\b|\bawait\b|\bnew\b|\breturn\b/;
const plainArgumentCharacters = /^[\w\s$.,:'"[\](){}%#/+-]*$/;

/** Everything a value may contain once its interpolations are taken out. */
const plainValueCharacters = /^[A-Za-z0-9\s\-.,%#/()'"_+*]*$/;

/**
 * How many interpolations are still open at the end of `text`, starting from `startDepth`. Braces
 * outside an interpolation don't count.
 */
function getInterpolationDepth(text: string, startDepth: number) {
    return [
        ...text.matchAll(/\$\{|\{|\}/g),
    ].reduce((depth, [token]) => {
        if (depth === 0) {
            return token === '${' ? 1 : 0;
        }
        return token === '}' ? depth - 1 : depth + 1;
    }, startDepth);
}

/** Index of the `}` closing the `{` at `open`, or `undefined` when it never closes. */
function findInterpolationEnd(text: string, open: number) {
    return createArray(text.length - open, (offset) => open + offset).reduce<{
        depth: number;
        end: number | undefined;
    }>(
        (state, index) => {
            if (state.end != undefined) {
                return state;
            }
            const depth = state.depth + (text[index] === '{' ? 1 : text[index] === '}' ? -1 : 0);
            return {
                depth,
                end: depth === 0 ? index : undefined,
            };
        },
        {
            depth: 0,
            end: undefined,
        },
    ).end;
}

/** The `${...}` spans of a line, brace-matched so a call with an object literal stays whole. */
function findInterpolations(text: string, from = 0): string[] {
    const start = text.indexOf('${', from);
    const end = start < 0 ? undefined : findInterpolationEnd(text, start + 1);
    return end == undefined
        ? []
        : [
              text.slice(start, end + 1),
              ...findInterpolations(text, end + 1),
          ];
}

/**
 * The line without its interpolations.
 *
 * @category Internal
 */
export function removeInterpolations(text: string) {
    return findInterpolations(text).reduce(
        (stripped, interpolation) => stripped.split(interpolation).join(' '),
        text,
    );
}

function isSafeCallInterpolation(text: string) {
    const argumentsText = callInterpolation.exec(text)?.[1];
    if (argumentsText == undefined) {
        return false;
    }
    const literalFree = argumentsText.replaceAll(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g, ' ');
    return !unsafeInArguments.test(literalFree) && plainArgumentCharacters.test(literalFree);
}

function areInterpolationsReadOnly(text: string) {
    return findInterpolations(text).every((interpolation) => {
        return readOnlyInterpolation.test(interpolation);
    });
}

/**
 * A rule's opening line: a selector, an at-rule, or one built from a read-only interpolation.
 *
 * @category Internal
 */
export function isSelectorLine(line: string) {
    if (!line.endsWith('{')) {
        return false;
    }
    const head = line.slice(0, -1);
    return areInterpolationsReadOnly(head) && !/[{}]/.test(removeInterpolations(head));
}

/**
 * A whole-line interpolation that mixes in shared styles, such as `${font.smallBody}` or
 * `${borderCss({...})}`. It rides along inside a rule that is already staging, but never qualifies
 * a run on its own: a line that pulls a whole style bundle into an existing rule is a change worth
 * seeing.
 */
function isStyleMixinLine(line: string) {
    return readOnlyInterpolation.test(line) || isSafeCallInterpolation(line);
}

/** Whether `text` is still waiting on a following line to finish it. */
function isIncomplete(text: string) {
    return (
        getInterpolationDepth(text, 0) > 0 ||
        (text.includes('/*') && !text.includes('*/')) ||
        selectorFragment.test(text) ||
        (declarationStart.test(text) && !text.endsWith(';') && !text.endsWith('{'))
    );
}

/**
 * The lines with every wrapped construct joined into the one line it means. Undefined when
 * something never finishes, which leaves the run for review rather than guessing at it.
 *
 * @category Internal
 */
export function joinLogicalLines(lines: ReadonlyArray<string>): string[] | undefined {
    const {grouped, pending} = lines.reduce<{
        grouped: string[];
        pending: string | undefined;
    }>(
        (state, line) => {
            const text =
                state.pending == undefined ? line.trim() : `${state.pending} ${line.trim()}`;
            return isIncomplete(text)
                ? {
                      grouped: state.grouped,
                      pending: text,
                  }
                : {
                      grouped: [
                          ...state.grouped,
                          text,
                      ],
                      pending: undefined,
                  };
        },
        {
            grouped: [],
            pending: undefined,
        },
    );
    return pending == undefined ? grouped : undefined;
}

/**
 * How many braces the lines open beyond those they close, outside interpolations.
 *
 * @category Internal
 */
export function getBraceBalance(lines: ReadonlyArray<string>) {
    return lines.reduce((balance, line) => {
        const code = removeInterpolations(line);
        return balance + (code.match(/\{/g)?.length ?? 0) - (code.match(/\}/g)?.length ?? 0);
    }, 0);
}

/**
 * Decides which logical CSS lines are trivial.
 *
 * @category Internal
 */
export type CssLineJudge = {
    /**
     * True for a plain declaration, and also for a blank line, a closing brace, a comment, a
     * selector, or a style mixin.
     */
    isTrivialLine: (line: string) => boolean;
    /** True only for a `property: value;` line whose value is plain. */
    isPlainDeclaration: (line: string) => boolean;
};

/**
 * "Plain" is a shape rather than a list of properties: `property: value;` where the value is made
 * of measurements, functions from the vocabulary, interpolations that only read a value, and bare
 * words from the vocabulary. A value that calls something inside an interpolation, reaches outside
 * CSS (`url(...)`), or fights with `!important` is not plain.
 *
 * A trivial line is a plain declaration, a selector, a whole-line style mixin, a comment, a closing
 * brace, or blank. A whole-line mixin may call, since that is how shared style helpers are written,
 * but its arguments must be plain data, so nothing carrying a function body, an assignment, or a
 * nested interpolation rides along.
 *
 * @category Internal
 */
export function createCssLineJudge(vocabulary: Readonly<CssVocabulary>): CssLineJudge {
    function isPlainValue(value: string) {
        if (value === '' || value.includes('!important') || !areInterpolationsReadOnly(value)) {
            return false;
        }
        const literal = removeInterpolations(value);
        const words = literal.split(/[\s,()]+/).filter((part) => bareWordPattern.test(part));
        return (
            plainValueCharacters.test(literal) &&
            literal
                .split('(')
                .slice(0, -1)
                .map((beforeCall) => assertWrap.isDefined(beforeCall.split(/[^A-Za-z-]/).at(-1)))
                .filter((name) => name !== '')
                .every((name) => {
                    return vocabulary.safeValueFunctions.includes(name);
                }) &&
            words.every((word) => {
                return (
                    vocabulary.knownKeywords.includes(word) ||
                    vocabulary.safeValueFunctions.includes(word)
                );
            })
        );
    }

    function isPlainDeclaration(line: string) {
        const match = declarationPattern.exec(line.trim());
        return (
            match != undefined &&
            propertyPattern.test(assertWrap.isDefined(match[1])) &&
            isPlainValue(assertWrap.isDefined(match[2]).trim())
        );
    }

    return {
        isPlainDeclaration,
        isTrivialLine(line) {
            return (
                line === '' ||
                line === '}' ||
                commentLine.test(line) ||
                isSelectorLine(line) ||
                isStyleMixinLine(line) ||
                isPlainDeclaration(line)
            );
        },
    };
}
