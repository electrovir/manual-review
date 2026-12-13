import {assertWrap} from '@augment-vir/assert';
import {escapeStringForRegExp} from '@augment-vir/common';
import {getBracketDelta} from './code-scanning.js';
import {flattenCode, splitTopLevel, stripComments, tokenizeCode} from './code-tokens.js';
import {isWordMentioned} from './declarations.js';
import {parseLocalConst} from './extracted-helper.js';

/**
 * A `const name = <initializer>;` statement inside a block of added lines. `start` and `end` are
 * 0-based line indexes, `end` exclusive.
 *
 * @category Internal
 */
export type ConstSpan = {
    name: string;
    initializer: string;
    start: number;
    end: number;
};

const localConstStart = /^\s*const\s+([A-Za-z_$][\w$]*)\s*=/;

/**
 * Index just past the line that finishes the statement starting at `start`, if it stays inside
 * `added`.
 */
function findAddedStatementEnd(
    lines: ReadonlyArray<string>,
    added: ReadonlySet<number>,
    start: number,
): number | undefined {
    for (let cursor = start, depth = 0; cursor < lines.length && added.has(cursor); cursor++) {
        const line = assertWrap.isDefined(lines[cursor]);
        depth += getBracketDelta(line);
        if (depth <= 0 && stripComments(line).trim().endsWith(';')) {
            return cursor + 1;
        }
    }
    return undefined;
}

/**
 * Every `const name = ...;` that lives entirely inside `added`, at any indentation. This is
 * `parseDeclarations` without its column-0 rule, so a const declared inside a function body
 * counts.
 *
 * @category Internal
 */
export function findAddedConstSpans(
    lines: ReadonlyArray<string>,
    added: ReadonlySet<number>,
): ConstSpan[] {
    const spans: ConstSpan[] = [];
    for (let index = 0; index < lines.length; ) {
        const end =
            added.has(index) && localConstStart.test(assertWrap.isDefined(lines[index]))
                ? findAddedStatementEnd(lines, added, index)
                : undefined;
        const local = end == undefined ? undefined : parseLocalConst(lines.slice(index, end));
        if (end == undefined || !local) {
            index += 1;
            continue;
        }
        spans.push({
            ...local,
            start: index,
            end,
        });
        index = end;
    }
    return spans;
}

/**
 * How a removed expression was wrapped at its old spot.
 *
 * @category Internal
 */
export type UseSite = {
    /** What stood in front of the expression at its old spot, such as `tasks:`. */
    prefix: string;
    /** What stood behind it, `,` or `;` or nothing. */
    suffix: string;
    /** True when the old spot was a template interpolation rather than plain code. */
    interpolated: boolean;
    /** How closely the old expression matches the const's initializer; 1 when they are the same. */
    ratio: number;
};

const propertyKeyPrefix = /^([A-Za-z_$][\w$]*):/;

/**
 * Whether one text is a strict start or end of the other. That is what a diff looks like when it
 * split the expression across a hunk boundary and left the rest as context, and it reads as a very
 * close edit, so it has to be told apart from one.
 */
function isPartOf({part, whole}: Readonly<{part: string; whole: string}>): boolean {
    return part.length < whole.length && (whole.startsWith(part) || whole.endsWith(part));
}

/**
 * How many expressions sit side by side in `code`. More than one means the diff cut array elements
 * or call arguments out of their brackets.
 */
function countListItems(code: string) {
    return splitTopLevel(tokenizeCode(code), ',').length;
}

/**
 * How the removed text wraps the expression, when it wraps exactly one expression that the const's
 * initializer could have come from. Returns `undefined` when it doesn't.
 *
 * @category Internal
 */
export function findUseSite({
    removedText,
    initializer,
    scoreSimilarity,
}: Readonly<{
    removedText: string;
    initializer: string;
    /**
     * Scores two whitespace-free texts from 0 to 1. It is used for anything short of a
     * character-for-character match, so a move whose body the PR also edited is still accepted.
     */
    scoreSimilarity: (left: string, right: string) => number;
}>): UseSite | undefined {
    const removed = flattenCode(removedText);
    const wanted = flattenCode(initializer);
    if (removed === flattenCode(`\${${initializer}}`)) {
        return {
            prefix: '',
            suffix: '',
            interpolated: true,
            ratio: 1,
        };
    }
    const suffix = removed.endsWith(',') || removed.endsWith(';') ? removed.slice(-1) : '';
    const withoutSuffix = suffix ? removed.slice(0, -1) : removed;
    const prefix = propertyKeyPrefix.exec(withoutSuffix)?.[0] || '';
    const body = withoutSuffix.slice(prefix.length);
    if (body === '' || countListItems(body) !== countListItems(wanted)) {
        return undefined;
    } else if (
        body !== wanted &&
        (isPartOf({
            part: body,
            whole: wanted,
        }) ||
            isPartOf({
                part: wanted,
                whole: body,
            }))
    ) {
        return undefined;
    } else {
        return {
            prefix,
            suffix,
            interpolated: false,
            ratio: body === wanted ? 1 : scoreSimilarity(body, wanted),
        };
    }
}

/**
 * The line that replaces the old spot once the expression lives in a const. An object property
 * whose key is the const's own name collapses to shorthand, because that is what a formatter writes
 * and anything else would put a line back into the review diff.
 *
 * @category Internal
 */
export function buildReplacementLine({
    site,
    name,
    indent,
}: Readonly<{
    site: Readonly<UseSite>;
    name: string;
    indent: string;
}>): string {
    if (site.interpolated) {
        return `${indent}\${${name}}\n`;
    } else if (site.prefix === `${name}:`) {
        return `${indent}${name}${site.suffix}\n`;
    } else {
        return `${indent}${site.prefix}${site.prefix ? ' ' : ''}${name}${site.suffix}\n`;
    }
}

const declarationStart = String.raw`^\s*(?:const|let|var|function\*?|class)\s+`;

/**
 * Whether these lines declare `name` themselves (`const`, `let`, `var`, `function`, or `class`), as
 * opposed to merely mentioning it.
 *
 * @category Internal
 */
export function isNameDeclared(lines: ReadonlyArray<string>, name: string) {
    const pattern = new RegExp(String.raw`${declarationStart}${escapeStringForRegExp(name)}\b`);
    return lines.some((line) => pattern.test(line));
}

const anyDeclaration = new RegExp(String.raw`${declarationStart}([A-Za-z_$][\w$]*)`);

/**
 * Whether hoisting the expression above `from` would move it past a declaration it reads, which
 * would turn a working reference into a temporal-dead-zone crash. Checks the declarations on lines
 * `from` up to, but not including, `to`.
 *
 * @category Internal
 */
export function isHoistedPastDeclaration({
    lines,
    from,
    to,
    initializer,
}: Readonly<{
    lines: ReadonlyArray<string>;
    from: number;
    to: number;
    initializer: string;
}>): boolean {
    const code = stripComments(initializer);
    return lines.slice(from, to).some((line) => {
        const declared = anyDeclaration.exec(line)?.[1];
        return declared != undefined && isWordMentioned([code], declared);
    });
}

const evaluationSensitive = /\bawait\b|\+\+|--|(?<![=!])(?<!(?:^|[^<>])[<>])=(?![=>])/;

/**
 * Whether running the expression earlier than the PR wrote it could mean something different.
 * Hoisting always moves evaluation earlier, so anything that writes or waits stays for a human to
 * read.
 *
 * @category Internal
 */
export function isEvaluationSensitive(initializer: string) {
    return evaluationSensitive.test(stripComments(initializer));
}

/**
 * The old spot's lines rewritten as `const name = <expression>;` at `indent`. The expression keeps
 * the shape the base file gave it, so an edit the PR made inside it stays as a reviewable diff.
 * Every returned line ends in `\n`.
 *
 * @category Internal
 */
export function buildHoistedConstLines({
    oldLines,
    site,
    name,
    indent,
}: Readonly<{
    oldLines: ReadonlyArray<string>;
    site: Readonly<UseSite>;
    name: string;
    indent: string;
}>): string[] {
    const first = assertWrap.isDefined(oldLines[0]).replace(/\n$/, '');
    const oldIndent = first.length - first.trimStart().length;
    const shift = oldIndent - indent.length;
    const head = site.prefix
        ? first.replace(/^\s*[A-Za-z_$][\w$]*\s*:\s*/, '')
        : first.slice(oldIndent);
    const rest = oldLines.slice(1).map((line) => {
        const text = line.replace(/\n$/, '');
        const available = text.length - text.trimStart().length;
        return shift > 0 ? text.slice(Math.min(shift, available)) : `${' '.repeat(-shift)}${text}`;
    });
    const body = [
        `${indent}const ${name} = ${head}`,
        ...rest,
    ];
    return [
        ...body.slice(0, -1),
        `${assertWrap.isDefined(body.at(-1)).replace(/[,;]\s*$/, '')};`,
    ].map((line) => `${line}\n`);
}
