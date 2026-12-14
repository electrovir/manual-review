import {selectFrom, type SelectFrom} from '@augment-vir/common';
import {
    ForgeCapability,
    ReviewVerdict,
    type GitForge,
    type PullRequest,
    type Review,
    type ReviewComment,
} from 'forge-adapter';
import {ManualReviewError, ManualReviewErrorReason} from '../errors/manual-review.error.js';
import {type RepoGit} from '../git/repo-git.js';
import {anchorMessages, CommentAnchorKind, type AnchoredComment} from './anchor-messages.js';
import {
    collectMessages,
    mapExtraComments,
    type ExtraComment,
    type StrayEdit,
} from './collect-messages.js';
import {createMarkerLineEdits, type MarkerLineEdit} from './delete-marker-lines.js';
import {fetchPullRequestCommits, listUnreadCommits} from './pull-request-commits.js';
import {remapLine} from './remap-line.js';

/**
 * Everything one review will post, worked out and checked before anything is written.
 *
 * @category Internal
 */
export type ReviewSubmission = {
    pullRequestNumber: number;
    verdict: ReviewVerdict;
    /** The commit the review is posted on. */
    postedHeadSha: string;
    /** The commit the reviewer's comments were written on. */
    reviewedHeadSha: string;
    /** Whether the pull request gained commits since the reviewer's head. */
    isHeadMoved: boolean;
    /** `<sha> <subject>` for each commit the pull request gained since the reviewer's head. */
    unreadCommits: ReadonlyArray<string>;
    /** The review's summary: the given one, else the pending review's, else a stand-in. */
    body: string | undefined;
    /** Comments the review itself carries. */
    comments: ReadonlyArray<AnchoredComment>;
    /** Comments that go in the pull request's conversation because the review can't hold them. */
    issueComments: ReadonlyArray<AnchoredComment>;
    /** The reviewer's existing pending review, which the new comments are added to. */
    pendingReview:
        | (Readonly<SelectFrom<Review, {id: true; body: true; commitSha: true}>> & {
              comments: ReadonlyArray<ReviewComment>;
          })
        | undefined;
    markerLineEdits: ReadonlyArray<MarkerLineEdit>;
};

/** A forge rejects a request-changes or comment review with no summary and no comment. */
const standInBodies: Readonly<Record<ReviewVerdict, string | undefined>> = {
    [ReviewVerdict.Approve]: undefined,
    [ReviewVerdict.RequestChanges]: 'Requesting changes.',
    [ReviewVerdict.Comment]: 'Reviewed.',
};

function describeStrayEdits(strayEdits: ReadonlyArray<Readonly<StrayEdit>>) {
    return strayEdits.map((stray) => `[${stray.kind}] ${stray.path}:${stray.line}  ${stray.text}`);
}

function createConflict(message: string) {
    return new ManualReviewError({
        message,
        reason: ManualReviewErrorReason.PendingReviewConflict,
    });
}

/**
 * Works out the review to post from the reviewer's markers: fetches the pull request, reads the
 * markers against the head the reviewer read, moves each onto the pull request's live head, and
 * places it where the forge accepts it. Writes nothing to the forge or the working tree.
 *
 * @category Internal
 * @throws ManualReviewError With `TreeMismatch` when the working tree has edits that aren't
 *   markers, unless `allowStrayEdits` is set. With `PendingReviewConflict` when the reviewer's
 *   pending review can't be finished here: the forge can't add comments to a pending review, it
 *   sits on another commit, or it and the given body both carry different text.
 */
export async function buildReviewSubmission({
    git,
    forge,
    pullRequest,
    reviewedHeadSha,
    verdict,
    body,
    markerTriggers,
    allowStrayEdits,
    extraComments = [],
}: Readonly<{
    git: RepoGit;
    forge: GitForge;
    pullRequest: Readonly<
        SelectFrom<
            PullRequest,
            {number: true; headRef: true; baseBranch: true; headSha: true; baseSha: true}
        >
    >;
    reviewedHeadSha: string;
    verdict: ReviewVerdict;
    body: string | undefined;
    markerTriggers: ReadonlyArray<string>;
    allowStrayEdits?: boolean | undefined;
    /** Posted along with the markers. */
    extraComments?: ReadonlyArray<Readonly<ExtraComment>> | undefined;
}>): Promise<ReviewSubmission> {
    const {postedHeadSha, baseSha} = fetchPullRequestCommits({
        git,
        pullRequest,
    });
    const {messages: markerMessages, strayEdits} = collectMessages({
        git,
        reviewedHeadSha,
        markerTriggers,
    });
    const messages = [
        ...markerMessages,
        ...mapExtraComments({
            git,
            reviewedHeadSha,
            extraComments,
        }),
    ];
    if (strayEdits.length && !allowStrayEdits) {
        throw new ManualReviewError({
            message: [
                `Refusing to post: ${strayEdits.length} working-tree change(s) against ${reviewedHeadSha} are not review comments. Each is either an accidental edit to the code or a marker whose trigger word is mistyped, so it would not be posted.`,
                ...describeStrayEdits(strayEdits),
            ].join('\n'),
            reason: ManualReviewErrorReason.TreeMismatch,
        });
    }

    const pendingReview = await forge.getPendingReview({
        pullRequestNumber: pullRequest.number,
    });
    const capabilities = await forge.getCapabilities();
    if (pendingReview && !capabilities[ForgeCapability.AddPendingReviewComments]) {
        throw createConflict(
            `You already have a pending review on #${pullRequest.number}, and this forge can't add comments to one. Submit or discard it, then run again.`,
        );
    } else if (pendingReview && pendingReview.commitSha !== postedHeadSha) {
        throw createConflict(
            `Your pending review ${pendingReview.id} on #${pullRequest.number} was started on ${pendingReview.commitSha?.slice(0, 9)}, not the head ${postedHeadSha.slice(0, 9)}. Submit or discard it, then run again.`,
        );
    }
    const pendingBody = pendingReview?.body.trim() || undefined;
    const givenBody = body?.trim() || undefined;
    if (pendingBody && givenBody && pendingBody !== givenBody) {
        throw createConflict(
            `Your pending review ${pendingReview?.id} on #${pullRequest.number} already has a summary, and so does this review. Clear one of them, then run again.`,
        );
    }
    const pendingComments = pendingReview
        ? (
              await forge.listReviewComments({
                  pullRequestNumber: pullRequest.number,
                  reviewId: pendingReview.id,
              })
          ).items
        : [];

    /**
     * The comments name lines in the head the reviewer read, and a forge only accepts a line of the
     * head the pull request has now. A file the live head lost keeps its line, which the comment's
     * prefix then states.
     */
    const isHeadMoved = reviewedHeadSha !== postedHeadSha;
    const anchored = anchorMessages({
        git,
        baseSha,
        headSha: postedHeadSha,
        messages: isHeadMoved
            ? messages.map((message) => {
                  return {
                      ...message,
                      anchorLine:
                          message.anchorLine == undefined
                              ? undefined
                              : (remapLine({
                                    git,
                                    fromSha: reviewedHeadSha,
                                    toSha: postedHeadSha,
                                    path: message.path,
                                    line: message.anchorLine,
                                }) ?? message.anchorLine),
                  };
              })
            : messages,
        changedFiles: (
            await forge.listChangedFiles({
                pullRequestNumber: pullRequest.number,
            })
        ).items,
        canCommentOnFiles: capabilities[ForgeCapability.FileReviewComments],
    });

    const comments = anchored.filter(
        (comment) => comment.anchorKind !== CommentAnchorKind.IssueComment,
    );

    return {
        pullRequestNumber: pullRequest.number,
        verdict,
        postedHeadSha,
        reviewedHeadSha,
        isHeadMoved,
        unreadCommits: listUnreadCommits({
            git,
            reviewedHeadSha,
            postedHeadSha,
        }),
        body:
            givenBody ||
            pendingBody ||
            (comments.length || pendingComments.length ? undefined : standInBodies[verdict]),
        comments,
        issueComments: anchored.filter(
            (comment) => comment.anchorKind === CommentAnchorKind.IssueComment,
        ),
        pendingReview: pendingReview
            ? {
                  ...selectFrom(pendingReview, {
                      id: true,
                      body: true,
                      commitSha: true,
                  }),
                  comments: pendingComments,
              }
            : undefined,
        markerLineEdits: createMarkerLineEdits(messages),
    };
}
