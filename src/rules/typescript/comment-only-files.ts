import {check, checkWrap} from '@augment-vir/assert';
import {
    buildTarget,
    getAddedLineIndexes,
    getRemovedLineIndexes,
    listChangedFiles,
    type FileState,
} from '../../git/file-state.js';
import {stageRebuiltFile} from '../../git/stage-rebuilt-file.js';
import {loadTrackedFileStates, type TrackedFileState} from '../../git/tracked-file-states.js';
import {RulePhase, type Rule} from '../rule-shapes.js';
import {getLineAt} from './staged-lines.js';

enum ProseTag {
    Returns = 'Returns',
    Throws = 'Throws',
}

const proseToTag: Record<ProseTag, string> = {
    [ProseTag.Returns]: '@returns',
    [ProseTag.Throws]: '@throws',
};

/** Quoted strings, template literals, and both comment kinds, matched in source order. */
const stringOrCommentPattern = new RegExp(
    [
        String.raw`'(?:[^'\\\n]|\\[\s\S])*'?`,
        String.raw`"(?:[^"\\\n]|\\[\s\S])*"?`,
        String.raw`\`(?:[^\`\\]|\\[\s\S])*\`?`,
        String.raw`//[^\n]*`,
        String.raw`/\*[\s\S]*?(?:\*/|$)`,
    ].join('|'),
    'g',
);

/** Comments that change how tools treat the code, so they count as code. */
const directivePattern =
    /@ts-|eslint-|prettier-ignore|c8 |istanbul|webpack|@vite-ignore|#__PURE__|@__PURE__|^\/\/\/\s*</;

function isCommentOrBlankLine(line: string) {
    const trimmed = line.trim();
    return (
        trimmed === '' ||
        ((trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) &&
            !directivePattern.test(trimmed))
    );
}

/** The code with every comment and every whitespace character removed; literals are kept whole. */
function squashCodeWithoutComments(text: string) {
    return text
        .replaceAll(stringOrCommentPattern, (match) => {
            return match.startsWith('//') || match.startsWith('/*') ? '' : match;
        })
        .replaceAll(/\s+/g, '');
}

function isCommentOnly(state: Readonly<FileState>) {
    const removedIndexes = getRemovedLineIndexes(state);
    const addedIndexes = getAddedLineIndexes(state);
    return (
        state.hunks.length > 0 &&
        [
            ...[...removedIndexes].map((index) => getLineAt(state.oldLines, index)),
            ...addedIndexes.map((index) => getLineAt(state.newLines, index)),
        ].every(isCommentOrBlankLine) &&
        squashCodeWithoutComments(state.oldLines.join('')) ===
            squashCodeWithoutComments(state.newLines.join(''))
    );
}

function getCommentWords(lines: ReadonlyArray<string>) {
    return lines
        .map((line) => line.trim().replaceAll(/^\/\*\*?|\*\/$|^\*/g, ''))
        .join(' ')
        .split(/\s+/)
        .filter((word) => word !== '');
}

/**
 * Whether the hunk only turns a prose `Returns ...` or `Throws ...` sentence into its `@returns` or
 * `@throws` tag, word for word: re-wrapping and the blank ` *` line that sets the tag apart are the
 * only other differences.
 */
function isProseToTagHunk({
    oldLines,
    newLines,
}: Readonly<{oldLines: ReadonlyArray<string>; newLines: ReadonlyArray<string>}>) {
    if (
        ![
            ...oldLines,
            ...newLines,
        ].every(isCommentOrBlankLine)
    ) {
        return false;
    }
    const oldWords = getCommentWords(oldLines);
    const proseIndex = oldWords.findIndex((word) => check.isEnumValue(word, ProseTag));
    const proseTag = checkWrap.isEnumValue(oldWords[proseIndex], ProseTag);
    return (
        !!proseTag &&
        oldWords
            .map((word, index) => (index === proseIndex ? proseToTag[proseTag] : word))
            .join(' ') === getCommentWords(newLines).join(' ')
    );
}

/**
 * The file with only its prose-to-tag hunks applied, in a file that also has other changes, or
 * undefined when it has none or applying them would change the code.
 */
function buildProseToTagTarget(state: Readonly<TrackedFileState>) {
    const accepted = state.hunks.filter((hunk) => {
        return isProseToTagHunk({
            oldLines: state.oldLines.slice(hunk.oldStart, hunk.oldStart + hunk.oldCount),
            newLines: state.newLines.slice(hunk.newStart, hunk.newStart + hunk.newCount),
        });
    });
    if (!accepted.length) {
        return undefined;
    }
    const target = buildTarget({
        state,
        keepAdded: new Set(
            getAddedLineIndexes({
                hunks: accepted,
            }),
        ),
        dropRemoved: getRemovedLineIndexes({
            hunks: accepted,
        }),
    });
    return target &&
        squashCodeWithoutComments(target.join('')) ===
            squashCodeWithoutComments(state.oldLines.join(''))
        ? target
        : undefined;
}

/**
 * Stages every changed tracked source file whose only changes are to comments, such as a re-wrapped
 * or re-worded JSDoc, which the whitespace-only rule misses because each line's `*` prefix lands
 * next to different words.
 *
 * A file is staged whole only when two independent checks agree, so a real change hiding behind
 * something comment-shaped is never staged: every removed and added line is blank or starts with a
 * comment marker (which refuses a changed `'https://...'` string, or a code line that gained a
 * trailing comment) and is not a directive such as `@ts-nocheck` or `eslint-disable`, and the
 * file's code is identical once comments and whitespace are dropped by a scanner that keeps string
 * and template literals whole (which refuses a changed `* 2` continuation line). In a file that
 * also has code changes, a prose `Returns ...` or `Throws ...` sentence turned into its tag word
 * for word is staged on its own.
 *
 * Runs in the final phase so re-indentation around a comment is already committed, and before
 * brand-new files become tracked, since it skips untracked files.
 *
 * @category Util
 */
export const commentOnlyFilesRule: Rule = {
    name: 'typescript/comment-only-files',
    phase: RulePhase.Final,
    commitMessage: 'Commit comment-only changes',
    run({git, excludePathspecs}) {
        const states = loadTrackedFileStates({
            git,
            paths: listChangedFiles({
                git,
                excludePathspecs,
            }).filter((path) => git.fileExists(path)),
        });
        const wholeFileStates = states.filter((state) => {
            return (
                isCommentOnly(state) &&
                stageRebuiltFile({
                    git,
                    state,
                    target: state.newLines,
                })
            );
        });
        states
            .filter((state) => !wholeFileStates.includes(state))
            .forEach((state) => {
                const target = buildProseToTagTarget(state);
                if (target) {
                    stageRebuiltFile({
                        git,
                        state,
                        target,
                    });
                }
            });
    },
};
