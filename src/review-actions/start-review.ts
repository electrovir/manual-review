import {check} from '@augment-vir/assert';
import {type PartialWithUndefined} from '@augment-vir/common';
import {type PullRequest} from 'forge-adapter';
import {readRawRulesConfig} from '../config/read-raw-configs.js';
import {resolveRulesConfig} from '../config/resolve-config.js';
import {ManualReviewError, ManualReviewErrorReason} from '../errors/manual-review.error.js';
import {RepoGit} from '../git/repo-git.js';
import {assertWorkingTreeMatches} from '../git/working-tree.js';
import {findPreviousChangeRequests} from '../review-branch/previous-change-requests.js';
import {
    buildReviewBranchName,
    findReviewedHeadBranch,
} from '../review-branch/review-branch-name.js';
import {
    readReviewNote,
    removeReviewNote,
    ReviewNote,
    writeReviewNote,
} from '../review-branch/review-notes.js';
import {setupReviewBranch} from '../review-branch/setup-review-branch.js';
import {
    ensurePullRequestCopy,
    findOtherWorktreeWithBranch,
    findReviewCopyPath,
} from '../review-copies/review-copies.js';
import {findNextPullRequest} from '../review-selection/pick-next-pull-request.js';
import {createReviewStateReporter, ReviewStatus} from '../review-state/review-state.js';
import {runRules} from '../rules/run-rules.js';
import {
    loadInitConfig,
    loadRulesConfig,
    type ManualReviewForgeSession,
} from '../session/load-session.js';
import {runSetupCommand} from '../setup-command/run-setup-command.js';
import {requireCheckedOutReview} from './find-checked-out-review.js';
import {findCodeOwnership} from './find-code-ownership.js';
import {
    assertReviewablePullRequest,
    getPullRequestById,
    getPullRequestForBranch,
    PullRequestPick,
    type PullRequestId,
} from './pull-request-lookup.js';
import {assertNoUnpostedMarkers, readReviewProgress} from './review-progress.js';

/**
 * Options shared by `ManualReview.start` and `ManualReview.startHere`.
 *
 * @category Internal
 */
export type StartReviewOptions = PartialWithUndefined<{
    /** Rebuild an existing review branch from the pull request, discarding its reviewed commits. */
    isFresh: boolean;
    /** Show every file for this run, even when the pull request says which ones the reviewer owns. */
    includeAllFiles: boolean;
}>;

/** Sets up the review branch for `pullRequest` in `git` and commits away what needn't be read. */
async function startReviewIn({
    session,
    git,
    copyPath,
    pullRequest,
    pick,
    isFresh,
    includeAllFiles,
    isDiscardingUnposted,
}: Readonly<
    StartReviewOptions & {
        session: Readonly<ManualReviewForgeSession>;
        git: RepoGit;
        copyPath: string | undefined;
        pullRequest: Readonly<PullRequest>;
        pick: PullRequestPick;
        /** Skip the unposted review comments check, for `reset`. */
        isDiscardingUnposted: boolean;
    }
>) {
    assertReviewablePullRequest(pullRequest);
    const template = session.userConfig.branchNameTemplate;
    const reviewBranch = buildReviewBranchName({
        template,
        reviewerName: session.reviewerName,
        headBranch: pullRequest.headBranch,
    });
    const otherWorktree = findOtherWorktreeWithBranch({
        git,
        branch: reviewBranch,
    });
    if (otherWorktree) {
        throw new ManualReviewError({
            message: `Pull request #${pullRequest.number} is already being reviewed in ${otherWorktree}. Run this there instead.`,
            reason: ManualReviewErrorReason.Usage,
        });
    }

    const configLocation = {
        ...session.configOverrides,
        repoDir: git.repoDir,
    };
    const currentBranch = git.currentBranch();
    const checkedOutReviewHead = currentBranch
        ? findReviewedHeadBranch({
              template,
              reviewerName: session.reviewerName,
              branchName: currentBranch,
          })
        : undefined;
    if (checkedOutReviewHead && !isDiscardingUnposted) {
        await assertNoUnpostedMarkers({
            git,
            headBranch: checkedOutReviewHead,
        });
    }

    const reporter = createReviewStateReporter({
        onReviewStateChange: session.onReviewStateChange,
        pullRequest,
        copyPath,
    });
    await reporter.report({
        status: ReviewStatus.Started,
        headSha: undefined,
        isPending: true,
    });
    try {
        const branchSetup = await setupReviewBranch({
            git,
            headBranch: pullRequest.headBranch,
            baseBranch: pullRequest.baseBranch,
            reviewBranch,
            isFresh: !!isFresh,
            isWorkingTreeDisposable: !!checkedOutReviewHead,
        });
        /** They were for the previous head, and the new config may fail to load. */
        await removeReviewNote({
            git,
            note: ReviewNote.MarkerTriggers,
            headBranch: pullRequest.headBranch,
        });
        await reporter.report({
            status: ReviewStatus.Started,
            headSha: branchSetup.reviewedHead,
            isPending: true,
        });
        /**
         * Read separately from the rules config, which may not load until the setup command has
         * installed what it imports.
         */
        const initConfig = await loadInitConfig(configLocation);
        if (initConfig.setupCommand) {
            await runSetupCommand({
                command: initConfig.setupCommand,
                repoDir: git.repoDir,
            });
            /** Before any rule, which could commit what the command changed as already reviewed. */
            await assertWorkingTreeMatches({
                git,
                expected: branchSetup.reviewedHead,
            });
        }
        const rulesConfigPath = configLocation.rulesConfigPath || initConfig.rulesConfigPath;
        /**
         * Don't load this before the refresh above or the setup command, not even to read one
         * field: Node.js keeps the first load of a module, and some failed imports, for the whole
         * process, so this would then give the old config or fail.
         */
        const rulesConfig = resolveRulesConfig(
            await readRawRulesConfig({
                ...configLocation,
                rulesConfigPath,
            }),
        );
        await writeReviewNote({
            git,
            note: ReviewNote.MarkerTriggers,
            headBranch: pullRequest.headBranch,
            value: JSON.stringify(rulesConfig.markerTriggers),
        });

        const previousChangeRequestsPromise = findPreviousChangeRequests({
            forge: session.forge,
            pullRequestNumber: pullRequest.number,
            reviewerName: session.reviewerName,
        });
        const codeOwnership = includeAllFiles
            ? undefined
            : await findCodeOwnership({
                  loadCodeOwners: rulesConfig.loadCodeOwners,
                  reviewerName: session.reviewerName,
                  git,
                  pullRequest,
                  reviewBase: branchSetup.reviewBase,
                  reviewedHead: branchSetup.reviewedHead,
              });
        const rules = await runRules({
            git,
            reviewBase: branchSetup.reviewBase,
            configPaths: [
                configLocation.initConfigPath,
                rulesConfigPath,
            ].filter(check.isTruthy),
            ruleSets: rulesConfig.ruleSets,
            alwaysReview: rulesConfig.alwaysReview,
            enabledOptInRules: session.userConfig.enabledOptInRules,
            ownedFiles: codeOwnership?.ownedFiles,
        });
        await assertWorkingTreeMatches({
            git,
            expected: branchSetup.reviewedHead,
        });
        await reporter.report({
            status: ReviewStatus.Started,
            headSha: branchSetup.reviewedHead,
            isPending: false,
        });

        return {
            pullRequest,
            pick,
            reviewBranch,
            copyPath,
            branchSetup,
            ...rules,
            codeOwnership,
            previousChangeRequests: await previousChangeRequestsPromise,
            stateReportErrors: reporter.errors,
        };
    } catch (error) {
        await reporter.report({
            status: ReviewStatus.StartFailed,
            headSha: await readReviewNote({
                git,
                note: ReviewNote.ReviewedHead,
                headBranch: pullRequest.headBranch,
            }),
            isPending: false,
        });
        throw error;
    }
}

/**
 * What `ManualReview.start` did.
 *
 * @category Internal
 */
export type StartReviewResult = Awaited<ReturnType<typeof startReview>>;

/**
 * Starts the review of `pullRequest` in its review copy, made when there isn't one yet. A checkout
 * that is already on the pull request's review branch keeps the review where it is.
 */
async function startReviewInCopy({
    session,
    pullRequest,
    ...options
}: Readonly<
    StartReviewOptions & {
        session: Readonly<ManualReviewForgeSession>;
        pullRequest: Readonly<PullRequest>;
        pick: PullRequestPick;
    }
>) {
    /** Checked before the copy is made, so a closed pull request leaves no copy behind. */
    assertReviewablePullRequest(pullRequest);
    const isCheckedOutHere =
        session.git.currentBranch() ===
        buildReviewBranchName({
            template: session.userConfig.branchNameTemplate,
            reviewerName: session.reviewerName,
            headBranch: pullRequest.headBranch,
        });
    if (isCheckedOutHere) {
        return await startReviewIn({
            ...options,
            session,
            git: session.git,
            copyPath: await findReviewCopyPath(session.git),
            pullRequest,
            isDiscardingUnposted: false,
        });
    }

    const copyPath = await ensurePullRequestCopy({
        git: session.git,
        reviewCopiesDir: session.userConfig.reviewCopiesDir,
        owner: pullRequest.baseRepo.owner,
        repoName: pullRequest.baseRepo.name,
        pullRequestNumber: pullRequest.number,
        prUrl: pullRequest.url,
    });
    return await startReviewIn({
        ...options,
        session,
        git: new RepoGit(copyPath),
        copyPath,
        pullRequest,
        isDiscardingUnposted: false,
    });
}

/**
 * Starts a review of `pr` in that pull request's review copy, leaving this checkout alone.
 *
 * @category Internal
 */
export async function startReview({
    session,
    pr,
    ...options
}: Readonly<
    StartReviewOptions & {
        session: Readonly<ManualReviewForgeSession>;
        pr: PullRequestId;
    }
>) {
    return await startReviewInCopy({
        ...options,
        session,
        pullRequest: await getPullRequestById({
            forge: session.forge,
            id: pr,
        }),
        pick: PullRequestPick.Given,
    });
}

/**
 * Options for `ManualReview.startNext`.
 *
 * @category Internal
 */
export type StartNextReviewOptions = StartReviewOptions &
    PartialWithUndefined<{
        /** Passed over when picking, such as the pull request whose review was just posted. */
        skipPullRequestNumber: number;
    }>;

/**
 * Same as {@link startReview} for the next pull request waiting on the reviewer.
 *
 * @category Internal
 */
export async function startNextReview({
    session,
    skipPullRequestNumber,
    ...options
}: Readonly<StartNextReviewOptions & {session: Readonly<ManualReviewForgeSession>}>) {
    const pullRequest = await findNextPullRequest({
        forge: session.forge,
        reviewerName: session.reviewerName,
        skipPullRequestNumber,
        orderReviewCandidates: (
            await loadRulesConfig({
                ...session.configOverrides,
                repoDir: session.git.repoDir,
                /** The override paths may only exist in the pull request. */
                isMissingAllowed: true,
            })
        ).orderReviewCandidates,
    });
    if (!pullRequest) {
        throw new ManualReviewError({
            message: 'No pull request is waiting on your review.',
            reason: ManualReviewErrorReason.NoPullRequest,
        });
    }
    return await startReviewInCopy({
        ...options,
        session,
        pullRequest,
        pick: PullRequestPick.NextInQueue,
    });
}

/**
 * Same as {@link startReview} for the checked-out branch's pull request.
 *
 * @category Internal
 */
export async function startReviewHere({
    session,
    ...options
}: Readonly<StartReviewOptions & {session: Readonly<ManualReviewForgeSession>}>) {
    const headBranch = session.git.currentBranch();
    if (!headBranch) {
        throw new ManualReviewError({
            message: 'No branch is checked out, so there is no pull request to review here.',
            reason: ManualReviewErrorReason.Usage,
        });
    } else if (
        findReviewedHeadBranch({
            template: session.userConfig.branchNameTemplate,
            reviewerName: session.reviewerName,
            branchName: headBranch,
        })
    ) {
        throw new ManualReviewError({
            message: `'${headBranch}' is already a review branch, so its review is set up here. Use reset to start it over.`,
            reason: ManualReviewErrorReason.Usage,
        });
    } else {
        return await startReviewInCopy({
            ...options,
            session,
            pullRequest: await getPullRequestForBranch({
                forge: session.forge,
                headBranch,
            }),
            pick: PullRequestPick.CheckedOutBranch,
        });
    }
}

/**
 * Rebuilds the checked-out review from the pull request, throwing away its reviewed commits and
 * unposted review comments.
 *
 * @category Internal
 */
export async function resetReview({
    session,
}: Readonly<{session: Readonly<ManualReviewForgeSession>}>) {
    const review = await requireCheckedOutReview(session);
    const pullRequest = await getPullRequestForBranch({
        forge: session.forge,
        headBranch: review.headBranch,
    });
    const discarded = await readReviewProgress({
        git: review.git,
        headBranch: review.headBranch,
    });
    return {
        ...(await startReviewIn({
            session,
            git: review.git,
            copyPath: review.copyPath,
            pullRequest,
            pick: PullRequestPick.CheckedOutBranch,
            isFresh: true,
            isDiscardingUnposted: true,
        })),
        discarded,
    };
}
