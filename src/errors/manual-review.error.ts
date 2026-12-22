/**
 * Why a {@link ManualReviewError} was thrown. API callers branch on this; the CLI maps it to an exit
 * code with {@link manualReviewExitCodes}.
 *
 * @category Internal
 */
export enum ManualReviewErrorReason {
    /** A refresh of the review branch didn't land on the pull request's new base. */
    RefreshMissedBase = 'refresh-missed-base',
    /** Bad arguments or bad config. */
    Usage = 'usage',
    /** No pull request was given or found, or the checked-out branch has no open pull request. */
    NoPullRequest = 'no-pull-request',
    /** The command needs a review branch and the checked-out branch isn't one. */
    NotReviewBranch = 'not-review-branch',
    /** A CLI verdict argument isn't one of the `ReviewVerdict` values. */
    InvalidVerdict = 'invalid-verdict',
    /** The command can't run inside a review copy, or this copy is for a different pull request. */
    InsideReviewCopy = 'inside-review-copy',
    /** The checked-out tree doesn't match the pull request's head. */
    TreeMismatch = 'tree-mismatch',
    /** The reviewer already has a pending review on the pull request that can't be finished here. */
    PendingReviewConflict = 'pending-review-conflict',
    /** Review comments typed into the code haven't been posted yet. */
    UnpostedMarkers = 'unposted-markers',
    /** A staging rule threw or misbehaved. */
    RuleFailed = 'rule-failed',
    /** The review to post changed after it was previewed. */
    PreviewOutdated = 'preview-outdated',
    /** The init config's `setupCommand` failed. */
    SetupFailed = 'setup-failed',
}

/**
 * The CLI exit code for each {@link ManualReviewErrorReason}. Each reason has its own code. Exit 1
 * is any other failure, such as a forge login error.
 *
 * @category Internal
 */
export const manualReviewExitCodes: Readonly<Record<ManualReviewErrorReason, number>> = {
    [ManualReviewErrorReason.Usage]: 2,
    [ManualReviewErrorReason.NotReviewBranch]: 3,
    [ManualReviewErrorReason.RefreshMissedBase]: 4,
    [ManualReviewErrorReason.TreeMismatch]: 5,
    [ManualReviewErrorReason.PendingReviewConflict]: 6,
    [ManualReviewErrorReason.UnpostedMarkers]: 7,
    [ManualReviewErrorReason.RuleFailed]: 8,
    [ManualReviewErrorReason.NoPullRequest]: 9,
    [ManualReviewErrorReason.InvalidVerdict]: 10,
    [ManualReviewErrorReason.InsideReviewCopy]: 11,
    [ManualReviewErrorReason.PreviewOutdated]: 12,
    [ManualReviewErrorReason.SetupFailed]: 13,
};

/**
 * An expected manual-review failure. The CLI prints only its message.
 *
 * @category Error
 */
export class ManualReviewError extends Error {
    public override readonly name = 'ManualReviewError';
    public readonly reason: ManualReviewErrorReason;

    constructor({
        message,
        reason,
        cause,
    }: Readonly<{
        message: string;
        reason: ManualReviewErrorReason;
        cause?: unknown;
    }>) {
        super(
            message,
            cause === undefined
                ? undefined
                : {
                      cause,
                  },
        );
        this.reason = reason;
    }
}
