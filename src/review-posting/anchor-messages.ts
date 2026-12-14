import {type SelectFrom} from '@augment-vir/common';
import {type ChangedFile} from 'forge-adapter';
import {type RepoGit} from '../git/repo-git.js';
import {parseDiffFiles, unquotedPathsArgs} from '../markers/line-changes.js';
import {type ReviewMessage} from './collect-messages.js';

/**
 * Where a review message ended up, and why it is not necessarily on the line it points at.
 *
 * @category Internal
 */
export enum CommentAnchorKind {
    /** The line is in the pull request's diff. */
    Line = 'line',
    /** The line is outside the diff, so the comment sits on the nearest changed line of the file. */
    NearestLine = 'nearest-line',
    /** The forge has no line diff for the file, so the comment is on the whole file. */
    WholeFile = 'whole-file',
    /** The pull request doesn't touch the file, so the comment is on another file it does touch. */
    OtherFile = 'other-file',
    /** The comment is a conversation comment, because the review has nowhere to put it. */
    IssueComment = 'issue-comment',
}

/**
 * A review message placed where the forge accepts it. `line` is `undefined` for a whole-file
 * comment.
 *
 * @category Internal
 */
export type AnchoredComment = {
    path: string;
    line: number | undefined;
    body: string;
    anchorKind: CommentAnchorKind;
    /**
     * The file and line the reviewer typed the message at. `line` is `undefined` for the whole
     * file.
     */
    origin: {
        path: string;
        line: number | undefined;
    };
};

type LineRange = {
    start: number;
    end: number;
};

/** New-side line ranges of the pull request's diff, per path, including its context lines. */
function readDiffRanges({
    git,
    baseSha,
    headSha,
}: Readonly<{
    git: RepoGit;
    baseSha: string;
    headSha: string;
}>): Map<string, LineRange[]> {
    return new Map(
        parseDiffFiles(
            git.run([
                ...unquotedPathsArgs,
                'diff',
                '-U3',
                '--no-color',
                '--no-ext-diff',
                `${baseSha}...${headSha}`,
                '--',
            ]),
        ).map(({path, hunks}) => {
            return [
                path,
                hunks.map((hunk) => {
                    /**
                     * A hunk that adds no lines has a `newStart` that is already the 1-based line
                     * before the deletion; otherwise `newStart` is zero-based. Either way this is
                     * the 1-based lines the hunk shows.
                     */
                    const start = Math.max(1, hunk.newCount ? hunk.newStart + 1 : hunk.newStart);
                    return {
                        start,
                        end: start + Math.max(hunk.newCount, 1) - 1,
                    };
                }),
            ];
        }),
    );
}

/** The line within `ranges` closest to `line`, or `undefined` when `ranges` is empty. */
function nearestDiffLine(ranges: ReadonlyArray<LineRange>, line: number) {
    return ranges
        .map((range) => Math.max(range.start, Math.min(line, range.end)))
        .toSorted((first, second) => Math.abs(first - line) - Math.abs(second - line))[0];
}

/**
 * The body as posted: prefixed with wherever the message really points whenever that is not where
 * the forge accepts it.
 */
function postedBody({
    comment,
    path,
    line,
    anchorKind,
}: Readonly<{
    comment: Readonly<SelectFrom<AnchoredComment, {origin: true; body: true}>>;
    path: string;
    line: number | undefined;
    anchorKind: CommentAnchorKind;
}>) {
    const isOnOriginFile =
        path === comment.origin.path && anchorKind !== CommentAnchorKind.IssueComment;
    if (isOnOriginFile && line === comment.origin.line) {
        return comment.body;
    }
    const originFile = `\`${comment.origin.path}\``;
    const prefix =
        comment.origin.line == undefined
            ? originFile
            : isOnOriginFile
              ? `Line ${comment.origin.line}`
              : `${originFile} line ${comment.origin.line}`;
    return `${prefix}:\n\n${comment.body}`;
}

/**
 * Places each message where the forge accepts a comment, since a forge rejects a review comment on
 * a line outside the pull request's diff:
 *
 * - A file the forge has no line diff for, or a message about a whole file, gets a whole-file
 *   comment.
 * - A line outside the diff moves to the nearest changed line of its file.
 * - A file the pull request doesn't touch gets a whole-file comment on the first changed file, or
 *   else the top line of the first file with a line diff. The top is the one spot a reader takes as
 *   being about the review rather than the code it lands on.
 * - Anything left over, such as a whole-file comment on a forge without them, becomes a conversation
 *   comment.
 *
 * @category Internal
 */
export function anchorMessages({
    git,
    baseSha,
    headSha,
    messages,
    changedFiles,
    canCommentOnFiles,
}: Readonly<{
    git: RepoGit;
    baseSha: string;
    headSha: string;
    messages: ReadonlyArray<
        Readonly<SelectFrom<ReviewMessage, {path: true; anchorLine: true; body: true}>>
    >;
    changedFiles: ReadonlyArray<Readonly<SelectFrom<ChangedFile, {path: true; hasLineDiff: true}>>>;
    /** Whether the forge supports comments on a whole file. */
    canCommentOnFiles: boolean;
}>) {
    const ranges = readDiffRanges({
        git,
        baseSha,
        headSha,
    });
    const firstDiffFile = [...ranges].find(
        ([
            ,
            fileRanges,
        ]) => fileRanges.length,
    );

    return messages.map((message) => {
        const origin = {
            path: message.path,
            line: message.anchorLine,
        };
        function place({
            path,
            line,
            anchorKind,
        }: Readonly<
            SelectFrom<AnchoredComment, {path: true; line: true; anchorKind: true}>
        >): AnchoredComment {
            return {
                path,
                line,
                anchorKind,
                origin,
                body: postedBody({
                    comment: {
                        origin,
                        body: message.body,
                    },
                    path,
                    line,
                    anchorKind,
                }),
            };
        }
        function asIssueComment() {
            return place({
                path: message.path,
                line: undefined,
                anchorKind: CommentAnchorKind.IssueComment,
            });
        }
        const changedFile = changedFiles.find((file) => file.path === message.path);

        if (changedFile && (!changedFile.hasLineDiff || message.anchorLine == undefined)) {
            return canCommentOnFiles
                ? place({
                      path: message.path,
                      line: undefined,
                      anchorKind: CommentAnchorKind.WholeFile,
                  })
                : asIssueComment();
        }

        const nearestLine =
            message.anchorLine == undefined
                ? undefined
                : nearestDiffLine(ranges.get(message.path) || [], message.anchorLine);
        if (nearestLine != undefined) {
            return place({
                path: message.path,
                line: nearestLine,
                anchorKind:
                    nearestLine === message.anchorLine
                        ? CommentAnchorKind.Line
                        : CommentAnchorKind.NearestLine,
            });
        }

        const firstChangedFile = changedFiles[0];
        return firstChangedFile && canCommentOnFiles
            ? place({
                  path: firstChangedFile.path,
                  line: undefined,
                  anchorKind: CommentAnchorKind.OtherFile,
              })
            : firstDiffFile
              ? place({
                    path: firstDiffFile[0],
                    line: Math.min(...firstDiffFile[1].map((range) => range.start)),
                    anchorKind: CommentAnchorKind.OtherFile,
                })
              : asIssueComment();
    });
}
