import {assertWrap} from '@augment-vir/assert';
import {escapeStringForRegExp, type SelectFrom} from '@augment-vir/common';
import {splitLines, type FileState} from '../../git/file-state.js';
import {type RepoGit} from '../../git/repo-git.js';
import {listFilesMentioning} from '../../git/word-search.js';
import {stripComments} from './code-tokens.js';
import {getLineIndexes} from './declarations.js';
import {parseImports} from './imports.js';

const declarationKeywords = [
    'const',
    'let',
    'var',
    'function',
    'class',
    'enum',
    'type',
    'interface',
];

/**
 * The `// REVIEW NOTE:` line the move and rename rules commit above a declaration they created or
 * renamed. The note lives only in the mechanical commit: the working tree stays equal to the PR, so
 * the remaining diff shows the note as a removed line right above the declaration, where the
 * reviewer reads it. The line ends in `\n`.
 *
 * @category Internal
 */
export function buildReviewNote(text: string, indent = '') {
    return `${indent}// REVIEW NOTE: ${text}\n`;
}

/**
 * Whether `line` is a note an earlier rule wrote, at any indentation.
 *
 * @category Internal
 */
export function isReviewNote(line: string | undefined) {
    return /^\s*\/\/ REVIEW NOTE:/.test(line || '');
}

/**
 * `function`, `const`, `class`, ... as the word a note uses for the declaration on `codeLine`.
 * `let` and `var` read as `variable`, and a line that declares nothing reads as `declaration`.
 *
 * @category Internal
 */
export function getDeclarationKind(codeLine: string) {
    const keyword =
        new RegExp(String.raw`\b(${declarationKeywords.join('|')})\s+[A-Za-z_$]`).exec(
            codeLine,
        )?.[1] || 'declaration';
    return keyword === 'let' || keyword === 'var' ? 'variable' : keyword;
}

/**
 * The sentence a note uses to report a usage count, such as `1 location uses this function.`
 *
 * @category Internal
 */
export function buildUsesPhrase(count: number, kind: string) {
    return `${count} location${count === 1 ? '' : 's'} use${count === 1 ? 's' : ''} this ${kind}.`;
}

/**
 * `count` followed by `noun`, with an `s` added unless the count is exactly one.
 *
 * @category Internal
 */
export function pluralize(count: number, noun: string) {
    return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function countReferences({text, name}: Readonly<{text: string; name: string}>): number {
    const lines = splitLines(text);
    const importLines = new Set(
        parseImports(lines).flatMap((statement) => getLineIndexes(statement)),
    );
    const code = stripComments(lines.filter((line, index) => !importLines.has(index)).join(''));
    const escaped = escapeStringForRegExp(name);
    const mentions =
        code.match(new RegExp(String.raw`(?<![\w$.])${escaped}(?![\w$])`, 'g'))?.length || 0;
    const declarations =
        code.match(
            new RegExp(
                String.raw`\b(?:${declarationKeywords.join('|')})\s+${escaped}(?![\w$])`,
                'g',
            ),
        )?.length || 0;
    return mentions - declarations;
}

/**
 * Code references to `name` in the working tree: whole-word mentions outside comments and import
 * statements that are neither its declaration nor a property access (`x.name`). Template literals
 * count, since element templates hold most call sites.
 *
 * @category Internal
 */
export function countUsages({
    git,
    name,
    onlyPath,
}: Readonly<{
    git: RepoGit;
    name: string;
    /** Count only in this repo-relative file, for a name that is local to it. */
    onlyPath?: string | undefined;
}>): number {
    const paths = onlyPath == undefined ? listFilesMentioning(git, name) : [onlyPath];
    return paths.reduce((sum, path) => {
        return (
            sum +
            countReferences({
                text: git.readFile(path) || '',
                name,
            })
        );
    }, 0);
}

/**
 * Replacement lines for added lines, by file path and then index into `newLines`.
 *
 * @category Internal
 */
export type ReplacedAddedLines = Map<string, Map<number, string[]>>;

/**
 * Registers a note above the new line at `index` (which the caller keeps), on top of any
 * replacement already registered for that line, indented like the line itself. Mutates
 * `replaceAdded`.
 *
 * @category Internal
 */
export function addNoteAbove({
    replaceAdded,
    state,
    index,
    text,
}: Readonly<{
    replaceAdded: ReplacedAddedLines;
    state: Readonly<SelectFrom<FileState, {path: true; newLines: true}>>;
    index: number;
    text: string;
}>) {
    const line = assertWrap.isDefined(state.newLines[index]);
    const perFile = replaceAdded.get(state.path) || new Map<number, string[]>();
    perFile.set(index, [
        buildReviewNote(text, /^\s*/.exec(line)?.[0] || ''),
        ...(perFile.get(index) || [line]),
    ]);
    replaceAdded.set(state.path, perFile);
}
