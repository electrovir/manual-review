import {assertWrap} from '@augment-vir/assert';
import {createArray} from '@augment-vir/common';
import {findLeadingCommentStart, getBracketDelta} from './code-scanning.js';
import {buildWholeWordPattern} from './code-tokens.js';

/**
 * Matches the start of a top-level declaration and captures its name.
 *
 * @category Internal
 */
export const declarationPattern =
    // eslint-disable-next-line sonarjs/regex-complexity -- one optional modifier per keyword
    /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:const|let|var|function\*?|class|enum|type|interface)\s+([A-Za-z_$][\w$]*)/;

/**
 * A top-level declaration's 0-based line range, `end` exclusive, with its leading comment included.
 *
 * @category Internal
 */
export type Declaration = {
    name: string;
    start: number;
    end: number;
    /** The declaration's code as {@link toComparableDeclaration} returns it. */
    normalized: string;
};

/**
 * A declaration's code with `export`, whitespace, and trailing commas removed. The commas matter:
 * when a signature grows past the line limit the formatter wraps its parameters and adds a trailing
 * comma, so without this the same declaration reads as a different one and looks newly added.
 *
 * @category Internal
 */
export function toComparableDeclaration(lines: ReadonlyArray<string>): string {
    return lines
        .join('')
        .replace(/^\s*export\s+/, '')
        .replace(/\s+/g, '')
        .replace(/,(?=[)\]}>])/g, '');
}

/**
 * The indexes `start` up to, but not including, `end`.
 *
 * @category Internal
 */
export function getLineIndexes({
    start,
    end,
}: Readonly<{
    start: number;
    end: number;
}>): number[] {
    return createArray(end - start, (offset) => start + offset);
}

/**
 * Whether any line contains `word` as a whole identifier.
 *
 * @category Internal
 */
export function isWordMentioned(lines: ReadonlyArray<string>, word: string) {
    const pattern = buildWholeWordPattern(word);
    return lines.some((line) => pattern.test(line));
}

const continuationPattern = /^\s*[>)\].=?:|&]/;

/** True when the next non-blank line can only be the tail of an unfinished declaration. */
function continuesDeclaration(lines: ReadonlyArray<string>, index: number): boolean {
    const next = lines.slice(index).find((line) => line.trim() !== '');
    return next != undefined && continuationPattern.test(next);
}

/** Index just past the last line of the declaration that starts on the line at `start`. */
function findDeclarationEnd(lines: ReadonlyArray<string>, start: number): number {
    for (let index = start, depth = 0; index < lines.length; index++) {
        const line = assertWrap.isDefined(lines[index]);
        depth += getBracketDelta(line);
        const stripped = line.trimEnd();
        if (
            depth <= 0 &&
            (stripped.endsWith(';') || stripped.endsWith('}')) &&
            !continuesDeclaration(lines, index + 1)
        ) {
            return index + 1;
        }
    }
    return lines.length;
}

/**
 * Every declaration that starts in column 0, so declarations nested in a body are skipped. Each one
 * ends at the first line where its brackets balance and the statement is finished.
 *
 * @category Internal
 */
export function parseDeclarations(lines: ReadonlyArray<string>): Declaration[] {
    const declarations: Declaration[] = [];
    for (let index = 0; index < lines.length; ) {
        const line = assertWrap.isDefined(lines[index]);
        const match = declarationPattern.exec(line);
        if (!match || /^\s/.test(line)) {
            index += 1;
            continue;
        }
        const end = findDeclarationEnd(lines, index);
        declarations.push({
            name: assertWrap.isDefined(match[1]),
            start: findLeadingCommentStart(lines, index),
            end,
            normalized: toComparableDeclaration(lines.slice(index, end)),
        });
        index = end;
    }
    return declarations;
}
