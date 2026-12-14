import {assertWrap} from '@augment-vir/assert';
import {type RepoGit} from '../git/repo-git.js';
import {readLineChanges, readWorkingTreeLines} from '../markers/line-changes.js';
import {
    createMarkerMatcher,
    readMarkerBlocks,
    type MarkerBlock,
    type MarkerMatcher,
} from '../markers/markers.js';
import {isOnlyReflow} from './reflow.js';

/**
 * A review comment the reviewer typed into the code, with the line of the reviewed head it refers
 * to.
 *
 * @category Internal
 */
export type ReviewMessage = MarkerBlock & {
    path: string;
    /**
     * 1-based line of the head's file the message is about: the line after the comment block.
     * `undefined` for a comment on the whole file.
     */
    anchorLine: number | undefined;
};

/**
 * Whether a {@link StrayEdit} is a line the working tree has and the head lacks, or the reverse.
 *
 * @category Internal
 */
export enum StrayEditKind {
    Added = 'added',
    Deleted = 'deleted',
}

/**
 * A working-tree change that is neither a review marker nor part of one: an edit to the code
 * itself, or a marker whose trigger word is mistyped so it can't be read as a comment.
 *
 * @category Internal
 */
export type StrayEdit = {
    path: string;
    /** Working-tree line for an addition, head line for a deletion. */
    line: number;
    kind: StrayEditKind;
    text: string;
};

/** The file as the head has it, or no lines when the head does not have it at all. */
function readHeadLines({
    git,
    reviewedHeadSha,
    path,
}: Readonly<{
    git: RepoGit;
    reviewedHeadSha: string;
    path: string;
}>) {
    try {
        return git
            .run([
                'show',
                `${reviewedHeadSha}:${path}`,
            ])
            .split('\n');
    } catch {
        return [];
    }
}

/** A file ending in a newline splits into one more, empty, entry than it has lines. */
function countLines(lines: ReadonlyArray<string>) {
    return lines.at(-1) === '' ? lines.length - 1 : lines.length;
}

/** The text of a 1-based line that the diff reported, so the file has it. */
function textAt(lines: ReadonlyArray<string>, lineNumber: number) {
    return assertWrap.isDefined(lines[lineNumber - 1]);
}

/**
 * Lines that belong to a comment block even though no message came out of it (a marker with an
 * empty body), or that are blank: the reviewer separating two markers, or the blank a marker
 * displaced. Neither carries code, so neither is the accidental edit the stray check exists to
 * catch.
 */
function findExemptLines({
    addedLines,
    content,
    claimedLines,
    matcher,
}: Readonly<{
    addedLines: ReadonlyArray<number>;
    content: ReadonlyArray<string>;
    claimedLines: ReadonlySet<number>;
    matcher: Readonly<MarkerMatcher>;
}>) {
    return addedLines.reduce<number[]>((exemptLines, lineNumber) => {
        const text = textAt(content, lineNumber);
        return claimedLines.has(lineNumber) ||
            matcher.matchMarker(text) ||
            !text.trim() ||
            (exemptLines.at(-1) === lineNumber - 1 && matcher.matchContinuation(text) != undefined)
            ? [
                  ...exemptLines,
                  lineNumber,
              ]
            : exemptLines;
    }, []);
}

function collectFileMessages({
    git,
    reviewedHeadSha,
    path,
    addedLineAnchors,
    removedHeadLines,
    matcher,
}: Readonly<{
    git: RepoGit;
    reviewedHeadSha: string;
    path: string;
    addedLineAnchors: ReadonlyMap<number, number>;
    removedHeadLines: ReadonlyArray<number>;
    matcher: Readonly<MarkerMatcher>;
}>) {
    const content = readWorkingTreeLines(git, path);
    const headContent = readHeadLines({
        git,
        reviewedHeadSha,
        path,
    });
    const addedLines = [...addedLineAnchors.keys()].toSorted((first, second) => first - second);
    const blocks = readMarkerBlocks({
        matcher,
        content,
        addedLines,
    });
    const claimedLines = new Set(
        blocks.flatMap((block) => block.lines.map((line) => line.lineNumber)),
    );
    const exemptLines = new Set(
        findExemptLines({
            addedLines,
            content,
            claimedLines,
            matcher,
        }),
    );

    const addedTexts = new Set(addedLines.map((lineNumber) => textAt(content, lineNumber)));
    const strayEdits = [
        ...addedLines
            .filter((lineNumber) => !exemptLines.has(lineNumber))
            .map((lineNumber): StrayEdit => {
                return {
                    path,
                    line: lineNumber,
                    kind: StrayEditKind.Added,
                    text: textAt(content, lineNumber),
                };
            }),
        ...removedHeadLines.flatMap((headLine): StrayEdit[] => {
            const text = textAt(headContent, headLine);
            /**
             * The same text on both sides is the line being re-terminated rather than edited, which
             * is what appending a marker to a file with no trailing newline looks like. A blank
             * line the marker was typed over carries no code.
             */
            return addedTexts.has(text) || !text.trim()
                ? []
                : [
                      {
                          path,
                          line: headLine,
                          kind: StrayEditKind.Deleted,
                          text,
                      },
                  ];
        }),
    ];

    return {
        messages: blocks.map((block): ReviewMessage => {
            return {
                ...block,
                path,
                anchorLine: Math.max(
                    1,
                    Math.min(
                        assertWrap.isDefined(addedLineAnchors.get(block.startLine)),
                        countLines(headContent),
                    ),
                ),
            };
        }),
        strayEdits:
            strayEdits.length &&
            !isOnlyReflow({
                content,
                headContent,
                markerLines: new Set([
                    ...claimedLines,
                    ...exemptLines,
                ]),
                matcher,
            })
                ? strayEdits
                : [],
    };
}

/**
 * Every review message the working tree holds on top of `reviewedHeadSha`, and every other change
 * it holds, which can only be a mistake: either the code was edited by accident while reading it,
 * or a marker's trigger word is mistyped, which would drop that comment silently. Markers with no
 * body, a line whose text is unchanged but re-terminated, and any whitespace-only line added or
 * deleted are not stray edits. Neither is a file whose code is untouched once its markers are taken
 * out and whitespace is collapsed: a formatter reflowing code around a marker typed mid-code, or
 * re-wrapping a comment block, moves code and comment text across lines without changing any of
 * it.
 *
 * @category Internal
 */
export function collectMessages({
    git,
    reviewedHeadSha,
    markerTriggers,
}: Readonly<{
    git: RepoGit;
    reviewedHeadSha: string;
    markerTriggers: ReadonlyArray<string>;
}>) {
    const matcher = createMarkerMatcher(markerTriggers);
    const files = [
        ...readLineChanges({
            git,
            ref: reviewedHeadSha,
        }),
    ].map(
        ([
            path,
            {addedLines, removedRefLines},
        ]) => {
            return collectFileMessages({
                git,
                reviewedHeadSha,
                path,
                addedLineAnchors: addedLines,
                removedHeadLines: removedRefLines,
                matcher,
            });
        },
    );

    return {
        messages: files.flatMap(({messages}) => messages),
        strayEdits: files.flatMap(({strayEdits}) => strayEdits),
    };
}

/**
 * A review comment kept outside the code, such as one typed in Agent Storm's diff pane.
 *
 * @category Internal
 */
export type ExtraComment = {
    path: string;
    /**
     * 1-based line of the working tree's file, the line the reviewer saw the comment on. Omit it
     * for a comment on the whole file.
     */
    line?: number | undefined;
    body: string;
};

function findHeadLine({
    git,
    reviewedHeadSha,
    changes,
    path,
    line,
}: Readonly<{
    git: RepoGit;
    reviewedHeadSha: string;
    changes: ReturnType<typeof readLineChanges>;
    path: string;
    line: number;
}>) {
    const fileChanges = changes.get(path);
    const addedAbove = [...(fileChanges?.addedLines.keys() || [])].filter(
        (addedLine) => addedLine < line,
    ).length;
    const shiftedLine = (fileChanges?.removedRefLines || [])
        .toSorted((first, second) => first - second)
        .reduce(
            (headLine, removedLine) => (removedLine <= headLine ? headLine + 1 : headLine),
            line - addedAbove,
        );
    const headLines = readHeadLines({
        git,
        reviewedHeadSha,
        path,
    });
    return Math.max(
        1,
        Math.min(fileChanges?.addedLines.get(line) ?? shiftedLine, countLines(headLines) || 1),
    );
}

/**
 * Review messages for comments kept outside the code, each anchored on the line of
 * `reviewedHeadSha` that its working-tree line shows. A line the working tree added anchors where a
 * marker typed there would, and any other line shifts by the lines added and removed above it.
 *
 * @category Internal
 */
export function mapExtraComments({
    git,
    reviewedHeadSha,
    extraComments,
}: Readonly<{
    git: RepoGit;
    reviewedHeadSha: string;
    extraComments: ReadonlyArray<Readonly<ExtraComment>>;
}>) {
    if (!extraComments.length) {
        return [];
    }
    const changes = readLineChanges({
        git,
        ref: reviewedHeadSha,
    });
    return extraComments.map((comment) => {
        return {
            path: comment.path,
            anchorLine:
                comment.line == undefined
                    ? undefined
                    : findHeadLine({
                          git,
                          reviewedHeadSha,
                          changes,
                          path: comment.path,
                          line: comment.line,
                      }),
            startLine: comment.line ?? 1,
            codeBefore: '',
            /**
             * No marker lines, so posting deletes nothing from the working tree for it, and
             * `startLine` is never read.
             */
            lines: [],
            body: comment.body.trim(),
        };
    });
}
