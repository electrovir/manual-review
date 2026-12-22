import {extractErrorMessage} from '@augment-vir/common';
import {parseDescriptionUsers, parseInsertedCodeOwners} from '@review-vir/common';
import {toTimestamp} from 'date-vir';
import {
    PullRequestInclude,
    PullRequestState,
    ViewerReviewAction,
    type GitForge,
    type IncludedPullRequest,
} from 'forge-adapter';
import {type OrderReviewCandidates} from '../config/config-shapes.js';
import {ManualReviewError, ManualReviewErrorReason} from '../errors/manual-review.error.js';
import {isSameUser} from '../forge/is-same-user.js';

/**
 * The extra fields picking the next pull request reads, passed as `searchPullRequests`'s `include`.
 *
 * @category Internal
 */
export const reviewCandidateInclude = {
    [PullRequestInclude.Reviews]: true,
    [PullRequestInclude.ReadyAt]: true,
} as const;

/**
 * A pull request with the fields {@link pickNextPullRequest} reads.
 *
 * @category Internal
 */
export type ReviewCandidate = IncludedPullRequest<typeof reviewCandidateInclude>;

/**
 * Whether each action leaves the reviewer owing a review. An approval or change request settles it
 * until a new request, and so does a comment-only review, matching review-vir, which only counts
 * opinionated reviews.
 */
const isReviewOwed: Readonly<Record<ViewerReviewAction, boolean>> = {
    [ViewerReviewAction.Author]: false,
    [ViewerReviewAction.ReviewRequested]: true,
    [ViewerReviewAction.ReReviewRequested]: true,
    [ViewerReviewAction.DraftInProgress]: true,
    [ViewerReviewAction.ChangesRequested]: false,
    [ViewerReviewAction.Approved]: false,
    [ViewerReviewAction.ApprovedOutdated]: false,
    [ViewerReviewAction.Commented]: false,
    [ViewerReviewAction.Dismissed]: true,
    [ViewerReviewAction.NotInvolved]: false,
};

/** With no assignees, the author counts as the assignee. */
function isAssignee(pullRequest: Readonly<ReviewCandidate>, reviewerName: string) {
    return (pullRequest.assignees.length ? pullRequest.assignees : [pullRequest.author]).some(
        (assignee) => isSameUser(assignee?.username, reviewerName),
    );
}

function needsReview(pullRequest: Readonly<ReviewCandidate>, reviewerName: string) {
    return (
        !pullRequest.isDraft &&
        !isAssignee(pullRequest, reviewerName) &&
        isReviewOwed[pullRequest.viewerReviewStatus.action]
    );
}

function isNamedInBody({
    pullRequest,
    reviewerName,
    triggerText,
}: Readonly<{pullRequest: Readonly<ReviewCandidate>; reviewerName: string; triggerText: string}>) {
    return parseDescriptionUsers({
        bodyText: pullRequest.body,
        triggerText,
    }).some((username) => isSameUser(username, reviewerName));
}

/**
 * A higher score sorts first. Each condition is a decimal digit, so it outranks every condition
 * below it.
 */
function reviewPriority(pullRequest: Readonly<ReviewCandidate>, reviewerName: string) {
    const isNeeded = needsReview(pullRequest, reviewerName);
    const isPrimaryReviewer =
        isNeeded &&
        isNamedInBody({
            pullRequest,
            reviewerName,
            triggerText: 'primary reviewer',
        });
    const insertedCodeOwners = parseInsertedCodeOwners(pullRequest.body);
    const isCodeOwner =
        isNeeded &&
        (insertedCodeOwners
            ? insertedCodeOwners.some((username) => isSameUser(username, reviewerName))
            : isNamedInBody({
                  pullRequest,
                  reviewerName,
                  triggerText: 'code owner',
              }));

    return (
        (pullRequest.isDraft ? 0 : 10_000) +
        (isNeeded ? 1000 : 0) +
        (isPrimaryReviewer ? 100 : 0) +
        (isCodeOwner ? 10 : 0)
    );
}

function readyForReviewTime(pullRequest: Readonly<ReviewCandidate>) {
    return toTimestamp(pullRequest.markedReadyAt || pullRequest.createdAt);
}

function latestReviewTime(pullRequest: Readonly<ReviewCandidate>) {
    const submittedAt = pullRequest.viewerReviewStatus.latestReview?.submittedAt;
    return submittedAt ? toTimestamp(submittedAt) : undefined;
}

/** Never reviewed first, then the oldest latest review. */
function compareLatestReviews({
    left,
    right,
}: Readonly<{left: Readonly<ReviewCandidate>; right: Readonly<ReviewCandidate>}>) {
    const leftTime = latestReviewTime(left);
    const rightTime = latestReviewTime(right);
    if (leftTime == undefined || rightTime == undefined) {
        return (leftTime == undefined ? 0 : 1) - (rightTime == undefined ? 0 : 1);
    }
    return leftTime - rightTime;
}

function branchKey(repo: Readonly<{owner: string; name: string}> | undefined, branch: string) {
    return [
        repo?.owner,
        repo?.name,
        branch,
    ].join('/');
}

function isParentOf({
    parent,
    child,
}: Readonly<{parent: Readonly<ReviewCandidate>; child: Readonly<ReviewCandidate>}>) {
    return (
        parent !== child &&
        parent.headBranch !== parent.baseBranch &&
        branchKey(parent.headRepo, parent.headBranch) ===
            branchKey(child.baseRepo, child.baseBranch)
    );
}

/**
 * Port of review-vir's comparator for the top of each stack, in which the ready-for-review time
 * only breaks ties within one sort number.
 */
function compareCandidates({
    left,
    right,
    reviewerName,
}: Readonly<{
    left: Readonly<ReviewCandidate>;
    right: Readonly<ReviewCandidate>;
    reviewerName: string;
}>) {
    const reviewOrder = compareLatestReviews({
        left,
        right,
    });
    if (reviewOrder) {
        return reviewOrder;
    }
    const timeOrder = Math.sign(readyForReviewTime(right) - readyForReviewTime(left));
    return reviewPriority(right, reviewerName) - (reviewPriority(left, reviewerName) + timeOrder);
}

/**
 * Each pull request followed by the ones stacked on it, depth first. `visited` stops two pull
 * requests that share a head branch key from looping. Recursion is why this has a return type.
 */
function flattenStack({
    pullRequest,
    pullRequests,
    visited,
}: Readonly<{
    pullRequest: Readonly<ReviewCandidate>;
    pullRequests: ReadonlyArray<Readonly<ReviewCandidate>>;
    visited: ReadonlyArray<Readonly<ReviewCandidate>>;
}>): Readonly<ReviewCandidate>[] {
    if (visited.includes(pullRequest)) {
        return [];
    }
    return [
        pullRequest,
        ...pullRequests
            .filter((child) => {
                return isParentOf({
                    parent: pullRequest,
                    child,
                });
            })
            .flatMap((child) => {
                return flattenStack({
                    pullRequest: child,
                    pullRequests,
                    visited: [
                        ...visited,
                        pullRequest,
                    ],
                });
            }),
    ];
}

/**
 * Review-vir's Reviewer list order: stacks read parent first (its `createChainedPullRequests`),
 * with the stacks themselves sorted by {@link compareCandidates}.
 */
function orderCandidates(
    pullRequests: ReadonlyArray<Readonly<ReviewCandidate>>,
    reviewerName: string,
) {
    const stacked = pullRequests
        .filter((child) => {
            return !pullRequests.some((parent) => {
                return isParentOf({
                    parent,
                    child,
                });
            });
        })
        .toSorted((left, right) => {
            return compareCandidates({
                left,
                right,
                reviewerName,
            });
        })
        .flatMap((pullRequest) => {
            return flattenStack({
                pullRequest,
                pullRequests,
                visited: [],
            });
        });
    /** Pull requests in a stacking cycle have no top, so no stack reaches them. */
    return [
        ...stacked,
        ...pullRequests.filter((pullRequest) => !stacked.includes(pullRequest)),
    ];
}

/**
 * The first pull request in review-vir's Reviewer list that still needs `reviewerName`'s review,
 * after `orderReviewCandidates` filters and reorders that list. This ports review-vir's
 * `organize-pull-requests.ts`, which stays the source of truth for the default order. Pull requests
 * assigned to the reviewer are left out, as review-vir lists them separately.
 *
 * @category Internal
 */
export async function pickNextPullRequest({
    pullRequests,
    reviewerName,
    skipPullRequestNumber,
    orderReviewCandidates,
}: Readonly<{
    pullRequests: ReadonlyArray<Readonly<ReviewCandidate>>;
    reviewerName: string;
    /** Passed over, such as the pull request whose review was just posted, since search can lag. */
    skipPullRequestNumber: number | undefined;
    orderReviewCandidates: OrderReviewCandidates | undefined;
}>) {
    const candidates = orderCandidates(pullRequests, reviewerName);
    const ordered = orderReviewCandidates
        ? await runOrderReviewCandidates({
              orderReviewCandidates,
              candidates,
              reviewerName,
          })
        : candidates;
    return ordered.find((pullRequest) => {
        return (
            pullRequest.number !== skipPullRequestNumber && needsReview(pullRequest, reviewerName)
        );
    });
}

async function runOrderReviewCandidates({
    orderReviewCandidates,
    candidates,
    reviewerName,
}: Readonly<{
    orderReviewCandidates: OrderReviewCandidates;
    candidates: ReviewCandidate[];
    reviewerName: string;
}>) {
    try {
        return await orderReviewCandidates({
            candidates,
            reviewerName,
        });
    } catch (error) {
        throw new ManualReviewError({
            message: `The rules config's orderReviewCandidates failed: ${extractErrorMessage(error)}`,
            reason: ManualReviewErrorReason.Usage,
            cause: error,
        });
    }
}

/**
 * Searches the forge's repo for the open pull requests involving the reviewer and picks the next
 * one with {@link pickNextPullRequest}.
 *
 * @category Internal
 */
export async function findNextPullRequest({
    forge,
    reviewerName,
    skipPullRequestNumber,
    orderReviewCandidates,
}: Readonly<{
    forge: Readonly<GitForge>;
    reviewerName: string;
    skipPullRequestNumber: number | undefined;
    orderReviewCandidates: OrderReviewCandidates | undefined;
}>) {
    const {items} = await forge.searchPullRequests({
        state: PullRequestState.Open,
        isInvolved: true,
        isArchivedExcluded: true,
        repos: forge.repo
            ? [
                  forge.repo,
              ]
            : undefined,
        include: reviewCandidateInclude,
    });
    return pickNextPullRequest({
        pullRequests: items,
        reviewerName,
        skipPullRequestNumber,
        orderReviewCandidates,
    });
}
