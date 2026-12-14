import {check} from '@augment-vir/assert';
import {type SelectFrom} from '@augment-vir/common';
import {PullRequestState, type GitForge, type PullRequest} from 'forge-adapter';
import {ManualReviewError, ManualReviewErrorReason} from '../errors/manual-review.error.js';

/**
 * How `start` chose the pull request it reviews.
 *
 * @category Internal
 */
export enum PullRequestPick {
    /** Named by the caller. */
    Given = 'given',
    /** The first pull request in the reviewer's queue. */
    NextInQueue = 'next-in-queue',
    /** The pull request for the checked-out branch, or for the checked-out review branch. */
    CheckedOutBranch = 'checked-out-branch',
}

/**
 * A pull request's number, or its web page URL.
 *
 * @category Internal
 */
export type PullRequestId = number | string;

/**
 * Whether `id` is a pull request URL rather than a number.
 *
 * @category Internal
 */
export function isPullRequestUrl(id: PullRequestId): id is string {
    return check.isString(id) && URL.canParse(id);
}

/**
 * Throws unless `pullRequest` can be reviewed here: it's open, and its head branch is in this repo.
 * Setting up a review fetches the head branch from `origin`, where a fork's branch doesn't exist.
 *
 * @category Internal
 */
export function assertReviewablePullRequest(pullRequest: Readonly<PullRequest>) {
    if (pullRequest.state !== PullRequestState.Open) {
        throw new ManualReviewError({
            message: `Pull request #${pullRequest.number} is ${pullRequest.state}, so there's nothing to review.`,
            reason: ManualReviewErrorReason.NoPullRequest,
        });
    } else if (pullRequest.isCrossRepository) {
        throw new ManualReviewError({
            message: `Pull request #${pullRequest.number} comes from a fork. Only pull requests whose branch is in this repo can be reviewed.`,
            reason: ManualReviewErrorReason.Usage,
        });
    }
}

/**
 * The pull request `id` names. A string of digits counts as a number.
 *
 * @category Internal
 * @throws ManualReviewError when `id` is neither a number nor a URL, or no pull request matches.
 */
export async function getPullRequestById({
    forge,
    id,
}: Readonly<{forge: Readonly<SelectFrom<GitForge, {getPullRequest: true}>>; id: PullRequestId}>) {
    const isNumber = check.isNumber(id) || /^\d+$/.test(id);
    if (!isNumber && !isPullRequestUrl(id)) {
        throw new ManualReviewError({
            message: `'${String(id)}' isn't a pull request number or URL.`,
            reason: ManualReviewErrorReason.Usage,
        });
    }
    const pullRequest = await forge.getPullRequest(
        isNumber
            ? {
                  number: Number(id),
              }
            : {
                  url: id,
              },
    );
    if (!pullRequest) {
        throw new ManualReviewError({
            message: `No pull request matches '${id}'.`,
            reason: ManualReviewErrorReason.NoPullRequest,
        });
    }
    return pullRequest;
}

/**
 * The pull request for `headBranch`, preferring an open one.
 *
 * @category Internal
 * @throws ManualReviewError when the branch has no pull request.
 */
export async function getPullRequestForBranch({
    forge,
    headBranch,
}: Readonly<{forge: Readonly<SelectFrom<GitForge, {getPullRequest: true}>>; headBranch: string}>) {
    const pullRequest = await forge.getPullRequest({
        headBranch,
    });
    if (!pullRequest) {
        throw new ManualReviewError({
            message: `Branch '${headBranch}' has no pull request.`,
            reason: ManualReviewErrorReason.NoPullRequest,
        });
    }
    return pullRequest;
}
