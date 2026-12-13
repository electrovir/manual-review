/**
 * Whether the `/` at `at` opens a regex literal rather than dividing, judged by what precedes it.
 *
 * @category Internal
 */
export function isRegexStart(code: string, at: number) {
    const before = code.slice(0, at).trimEnd();
    return before === '' || /[(,=:[!&|?;{}]$/.test(before) || /(?:^|[^\w$])return$/.test(before);
}

/**
 * Index of the `/` closing the regex literal opened at `at`, skipping escapes and `[...]` classes.
 * Stops at a newline, and returns `code.length` when nothing closes it.
 *
 * @category Internal
 */
export function findRegexEnd(code: string, at: number) {
    for (let end = at + 1, inClass = false; end < code.length; end++) {
        const char = code[end];
        if (char === '\\') {
            end += 1;
        } else if (char === '\n') {
            return end;
        } else if (inClass) {
            inClass = char !== ']';
        } else if (char === '[') {
            inClass = true;
        } else if (char === '/') {
            return end;
        }
    }
    return code.length;
}

function findQuoteEnd(line: string, open: number): number | undefined {
    for (let index = open + 1; index < line.length; index++) {
        if (line[index] === '\\') {
            index += 1;
        } else if (line[index] === line[open]) {
            return index;
        }
    }
    return undefined;
}

/**
 * How many brackets deeper a line leaves the reader, ignoring strings, regex literals, and line
 * comments. A line that closes more than it opens is negative.
 *
 * @category Internal
 */
export function getBracketDelta(line: string) {
    let depth = 0;
    let index = 0;
    while (index < line.length) {
        const char = line.charAt(index);
        if (char === "'" || char === '"' || char === '`') {
            index = (findQuoteEnd(line, index) ?? index) + 1;
        } else if (char === '/' && line[index + 1] === '/') {
            break;
        } else if (char === '/' && isRegexStart(line, index)) {
            index = findRegexEnd(line, index) + 1;
        } else {
            depth += '{[('.includes(char) ? 1 : '}])'.includes(char) ? -1 : 0;
            index += 1;
        }
    }
    return depth;
}

/**
 * Index of the first line of the comment block directly above the line at `index`, or `index`
 * itself when no comment sits there.
 *
 * @category Internal
 */
export function findLeadingCommentStart(lines: ReadonlyArray<string>, index: number): number {
    const lineCount = lines
        .slice(0, index)
        .toReversed()
        .findIndex((line) => !/^(?:\/\*|\*|\/\/)/.test(line.trim()));
    return lineCount === -1 ? 0 : index - lineCount;
}
