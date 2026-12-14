import {extractErrorMessage, type MaybePromise, type SelectFrom} from '@augment-vir/common';
import {type PullRequest} from 'forge-adapter';

/**
 * Where a review stands, as reported to `onReviewStateChange`.
 *
 * @category Internal
 */
export enum ReviewStatus {
    Started = 'started',
    StartFailed = 'start-failed',
    Approved = 'approved',
    RequestedChanges = 'requested-changes',
    Commented = 'commented',
    PostFailed = 'post-failed',
    Aborted = 'aborted',
}

/**
 * One review's state, as reported to `onReviewStateChange`.
 *
 * @category Internal
 */
export type ReviewState = {
    /** The repo as `owner/name`. */
    repo: string;
    headBranch: string;
    prNumber: number;
    prUrl: string;
    /** The review copy the review runs in, or `undefined` when it runs in the repo's own checkout. */
    copyPath: string | undefined;
    /** The PR head the reviewer is reading, or `undefined` before the review branch is set up. */
    headSha: string | undefined;
    status: ReviewStatus;
    /** Work for this status is still running, such as setting up the review branch after `start`. */
    isPending: boolean;
};

/**
 * Called with a review's state each time it changes. May be async. A thrown error is reported in
 * the method's result and never fails the review.
 *
 * @category Internal
 */
export type OnReviewStateChange = (state: Readonly<ReviewState>) => MaybePromise<void>;

/**
 * Reports one review's states to `onReviewStateChange`, filling in the fields that come from the
 * pull request. A callback error is kept in `errors` instead of thrown, so it never fails the
 * review.
 *
 * @category Internal
 */
export function createReviewStateReporter({
    onReviewStateChange,
    pullRequest,
    copyPath,
}: Readonly<{
    onReviewStateChange: OnReviewStateChange | undefined;
    pullRequest: Readonly<
        SelectFrom<PullRequest, {baseRepo: true; headBranch: true; number: true; url: true}>
    >;
    copyPath: string | undefined;
}>) {
    const errors: string[] = [];
    return {
        errors,
        /**
         * Sends `state` to `onReviewStateChange`, keeping a thrown error in `errors` instead of
         * throwing.
         */
        async report(
            state: Readonly<
                SelectFrom<ReviewState, {status: true; headSha: true; isPending: true}>
            >,
        ) {
            try {
                await onReviewStateChange?.({
                    ...state,
                    repo: `${pullRequest.baseRepo.owner}/${pullRequest.baseRepo.name}`,
                    headBranch: pullRequest.headBranch,
                    prNumber: pullRequest.number,
                    prUrl: pullRequest.url,
                    copyPath,
                });
            } catch (error) {
                errors.push(extractErrorMessage(error));
            }
        },
    };
}
