import {check} from '@augment-vir/assert';
import {type PartialWithUndefined} from '@augment-vir/common';
import {ReviewVerdict} from 'forge-adapter';
import {ManualReviewError, ManualReviewErrorReason} from '../errors/manual-review.error.js';
import {commitStaged} from '../git/commit-staged.js';
import {type RepoGit} from '../git/repo-git.js';
import {readReviewNote, ReviewNote} from '../review-branch/review-notes.js';
import {removeMergedReviewCopies} from '../review-copies/review-copies.js';
import {
    buildReviewSubmission,
    type ReviewSubmission,
} from '../review-posting/build-review-submission.js';
import {type ExtraComment} from '../review-posting/collect-messages.js';
import {deleteMarkerLines} from '../review-posting/delete-marker-lines.js';
import {postReviewSubmission} from '../review-posting/post-review-submission.js';
import {createReviewStateReporter, ReviewStatus} from '../review-state/review-state.js';
import {loadRulesConfig, type ManualReviewForgeSession} from '../session/load-session.js';
import {requireCheckedOutReview} from './find-checked-out-review.js';
import {getPullRequestForBranch} from './pull-request-lookup.js';

/**
 * Options for `ManualReview.submit` and `ManualReview.previewSubmission`.
 *
 * @category Internal
 */
export type SubmitReviewOptions = {
    verdict: ReviewVerdict;
} & PartialWithUndefined<{
    /** The review's summary. */
    body: string;
    /** Post even though the working tree has edits that aren't review comments. */
    allowStrayEdits: boolean;
    /**
     * Comments to post along with the ones typed into the code, such as those typed in Agent
     * Storm's diff pane. Nothing removes them after posting, so the caller deletes its own copies
     * once the review posts.
     */
    extraComments: ReadonlyArray<Readonly<ExtraComment>>;
}>;

const verdictStatuses: Readonly<Record<ReviewVerdict, ReviewStatus>> = {
    [ReviewVerdict.Approve]: ReviewStatus.Approved,
    [ReviewVerdict.RequestChanges]: ReviewStatus.RequestedChanges,
    [ReviewVerdict.Comment]: ReviewStatus.Commented,
};

/** The review that posting the checked-out review would make. */
async function buildCheckedOutSubmission({
    session,
    verdict,
    body,
    allowStrayEdits,
    extraComments,
}: Readonly<SubmitReviewOptions & {session: Readonly<ManualReviewForgeSession>}>) {
    const review = await requireCheckedOutReview(session);
    const reviewedHead = await readReviewNote({
        git: review.git,
        note: ReviewNote.ReviewedHead,
        headBranch: review.headBranch,
    });
    if (!reviewedHead) {
        throw new ManualReviewError({
            message: `'${review.reviewBranch}' has no record of the pull request head it was set up from. Run start again.`,
            reason: ManualReviewErrorReason.NotReviewBranch,
        });
    }
    const pullRequest = await getPullRequestForBranch({
        forge: session.forge,
        headBranch: review.headBranch,
    });
    return {
        review,
        pullRequest,
        submission: await buildReviewSubmission({
            git: review.git,
            forge: session.forge,
            pullRequest,
            reviewedHeadSha: reviewedHead,
            verdict,
            body,
            markerTriggers: (
                await loadRulesConfig({
                    ...session.configOverrides,
                    repoDir: review.git.repoDir,
                })
            ).markerTriggers,
            allowStrayEdits,
            extraComments,
        }),
    };
}

/**
 * The review {@link submitReview} would post, without posting it or changing any file.
 *
 * @category Internal
 */
export async function previewReviewSubmission(
    params: Readonly<SubmitReviewOptions & {session: Readonly<ManualReviewForgeSession>}>,
) {
    return (await buildCheckedOutSubmission(params)).submission;
}

/**
 * Removes the posted markers, commits everything the reviewer read, and reports the review as no
 * longer pending. An error says the review was already posted, so nobody posts it twice.
 */
async function finishPostedReview({
    git,
    submission,
    postedUrl,
    reportDone,
}: Readonly<{
    git: RepoGit;
    submission: Readonly<ReviewSubmission>;
    postedUrl: string;
    reportDone: () => Promise<void>;
}>) {
    try {
        deleteMarkerLines({
            git,
            submission,
        });
        git.run([
            'add',
            '--all',
            '--',
            '.',
        ]);
        return commitStaged({
            git,
            message: 'review',
        });
    } catch (error) {
        throw new Error(`Posted ${postedUrl}, but committing what you read failed.`, {
            cause: error,
        });
    } finally {
        await reportDone();
    }
}

/**
 * Options for `ManualReview.submit`.
 *
 * @category Internal
 */
export type SubmitReviewWithPreviewOptions = SubmitReviewOptions &
    PartialWithUndefined<{
        /**
         * What `ManualReview.previewSubmission` returned. When given, nothing is posted if the
         * review has changed since, such as from a comment typed or a commit pushed.
         */
        previewed: Readonly<ReviewSubmission>;
    }>;

/**
 * Posts the checked-out review's comments as a review with `verdict`, then removes the comments
 * from the code and commits everything the reviewer read as `review`. Finally removes review copies
 * whose pull requests merged.
 *
 * @category Internal
 */
export async function submitReview(
    params: Readonly<
        SubmitReviewWithPreviewOptions & {session: Readonly<ManualReviewForgeSession>}
    >,
) {
    const {review, pullRequest, submission} = await buildCheckedOutSubmission(params);
    if (params.previewed && !check.deepEquals(params.previewed, submission)) {
        throw new ManualReviewError({
            message:
                'The review changed after it was previewed, so nothing was posted. Run the command again to see the new one.',
            reason: ManualReviewErrorReason.PreviewOutdated,
        });
    }
    const reporter = createReviewStateReporter({
        onReviewStateChange: params.session.onReviewStateChange,
        pullRequest,
        copyPath: review.copyPath,
    });
    const postedReview = await postReviewSubmission({
        forge: params.session.forge,
        submission,
    }).catch(async (error: unknown) => {
        await reporter.report({
            status: ReviewStatus.PostFailed,
            headSha: submission.reviewedHeadSha,
            isPending: false,
        });
        throw error;
    });
    await reporter.report({
        status: verdictStatuses[params.verdict],
        headSha: submission.reviewedHeadSha,
        isPending: true,
    });

    const reviewCommit = await finishPostedReview({
        git: review.git,
        submission,
        postedUrl: postedReview.url,
        async reportDone() {
            await reporter.report({
                status: verdictStatuses[params.verdict],
                headSha: submission.reviewedHeadSha,
                isPending: false,
            });
        },
    });

    return {
        postedReview,
        isHeadMoved: submission.isHeadMoved,
        /** `undefined` when the reviewer read everything without leaving anything uncommitted. */
        reviewCommit,
        /** Cleanup only, so a failure leaves the copies for the next submit to remove. */
        removedCopies: await removeMergedReviewCopies({
            git: review.git,
            reviewCopiesDir: params.session.userConfig.reviewCopiesDir,
            forge: params.session.forge,
        }).catch(() => []),
        stateReportErrors: reporter.errors,
    };
}
