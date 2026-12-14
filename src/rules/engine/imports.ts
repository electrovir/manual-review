import {assertWrap} from '@augment-vir/assert';
import {escapeStringForRegExp, type SelectFrom} from '@augment-vir/common';
import {getRemovedLineIndexes, type FileState} from '../../git/file-state.js';
import {getLineIndexes, isWordMentioned} from './declarations.js';

/**
 * One `import ... ;` statement, which may span several lines. `start` and `end` are 0-based line
 * indexes, `end` exclusive.
 *
 * @category Internal
 */
export type ImportStatement = {
    start: number;
    end: number;
    /** The quoted module specifier, quotes included. Empty for a bare side-effect import. */
    specifier: string;
    text: string;
};

const importEndPattern = /['"](?: (?:with|assert) ?\{[^{}]*\})?;?(?:\s*\/\/.*)?$/;

/**
 * Every statement that starts with `import` in column 0. A statement ends at the first line that
 * ends with a quoted module specifier, with or without single-line import attributes, a semicolon,
 * and a trailing line comment.
 *
 * @category Internal
 */
export function parseImports(lines: ReadonlyArray<string>): ImportStatement[] {
    const statements: ImportStatement[] = [];
    for (let index = 0; index < lines.length; ) {
        if (!/^import\s/.test(assertWrap.isDefined(lines[index]))) {
            index += 1;
            continue;
        }
        const terminator = lines.findIndex(
            (line, lineIndex) => lineIndex >= index && importEndPattern.test(line.trimEnd()),
        );
        const end = terminator === -1 ? lines.length : terminator + 1;
        const text = lines.slice(index, end).join('');
        statements.push({
            start: index,
            end,
            specifier: /from\s+(['"][^'"]+['"])/.exec(text)?.[1] || '',
            text,
        });
        index = end;
    }
    return statements;
}

/**
 * Whether the statement's `{ ... }` list names `name`, with or without a `type` modifier. Default
 * and namespace imports don't count.
 *
 * @category Internal
 */
export function importsIdentifier(statement: Readonly<ImportStatement>, name: string): boolean {
    // eslint-disable-next-line sonarjs/super-linear-regex -- one import statement
    const braces = /\{([^}]*)\}/.exec(statement.text)?.[1] || '';
    return new RegExp(
        String.raw`(^|[\s,{])(type\s+)?${escapeStringForRegExp(name)}([\s,}]|$)`,
    ).test(braces);
}

/**
 * Every name the statement mentions in its clause: default, namespace, and braced names. An aliased
 * import yields both the original name and the alias.
 *
 * @category Internal
 */
export function getImportedNames(statement: Readonly<ImportStatement>): string[] {
    const clause = assertWrap.isDefined(
        statement.text.replace(/^import\s+(type\s+)?/, '').split(/\sfrom\s/)[0],
    );
    // eslint-disable-next-line sonarjs/super-linear-regex -- one import statement
    return [...clause.matchAll(/(?:^|[\s,{*]\s*(?:as\s+)?)([A-Za-z_$][\w$]*)/g)]
        .map((match) => assertWrap.isDefined(match[1]))
        .filter((name) => name !== 'type' && name !== 'as');
}

/**
 * Import-statement lines that belong with a change involving `names`: every changed import
 * statement (old lines removed, new lines added) that imports one of the names, plus every changed
 * import statement for the same module specifier as one of those, so a rewritten import is staged
 * as a whole old-to-new replacement.
 *
 * @category Internal
 */
export function relatedImportLines({
    state,
    names,
    added,
    removed,
}: Readonly<{
    state: Readonly<SelectFrom<FileState, {oldLines: true; newLines: true}>>;
    names: ReadonlyArray<string>;
    /** Indexes into `newLines`. */
    added: ReadonlySet<number>;
    /** Indexes into `oldLines`. */
    removed: ReadonlySet<number>;
}>): {keepAdded: number[]; dropRemoved: number[]} {
    const changedOld = parseImports(state.oldLines).filter((statement) => {
        return getLineIndexes(statement).some((index) => removed.has(index));
    });
    const changedNew = parseImports(state.newLines).filter((statement) => {
        return getLineIndexes(statement).some((index) => added.has(index));
    });
    const specifiers = new Set(
        [
            ...changedOld,
            ...changedNew,
        ]
            .filter((statement) => names.some((name) => importsIdentifier(statement, name)))
            .map((statement) => statement.specifier),
    );
    return {
        keepAdded: changedNew
            .filter((statement) => specifiers.has(statement.specifier))
            .flatMap((statement) => getLineIndexes(statement).filter((index) => added.has(index))),
        dropRemoved: changedOld
            .filter((statement) => specifiers.has(statement.specifier))
            .flatMap((statement) => {
                return getLineIndexes(statement).filter((index) => removed.has(index));
            }),
    };
}

/**
 * Import statements the diff removed from `state` that nothing left in the file after the move
 * still uses, so they leave with the moved declarations instead of lingering as dead imports.
 * Returns their line indexes into `oldLines`.
 *
 * @category Internal
 */
export function getOrphanedImportLines(
    state: Readonly<SelectFrom<FileState, {oldLines: true; hunks: true}>>,
    dropRemoved: ReadonlySet<number>,
): number[] {
    const removed = getRemovedLineIndexes(state);
    const imports = parseImports(state.oldLines);
    const importLines = new Set(imports.flatMap((statement) => getLineIndexes(statement)));
    const remaining = state.oldLines.filter(
        (unused, index) => !dropRemoved.has(index) && !importLines.has(index),
    );
    return imports
        .filter((statement) => getLineIndexes(statement).every((index) => removed.has(index)))
        .filter((statement) => {
            return getImportedNames(statement).every((name) => !isWordMentioned(remaining, name));
        })
        .flatMap((statement) => getLineIndexes(statement));
}
