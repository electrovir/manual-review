import {type SelectFrom} from '@augment-vir/common';
import {type PullRequest} from 'forge-adapter';
import {findOwnedFiles} from '../code-owners/find-owned-files.js';
import {listFilesChangedBetween} from '../git/list-files-changed-between.js';
import {type RepoGit} from '../git/repo-git.js';
import {runRules} from '../rules/run-rules.js';
import {type ManualReviewForgeSession, type ManualReviewSession} from '../session/load-session.js';

/**
 * Which of a pull request's files the reviewer code-owns, or `undefined` when every file is theirs
 * to review.
 *
 * @category Internal
 */
export async function findCodeOwnership({
    session,
    git,
    pullRequest,
    reviewBase,
    reviewedHead,
}: Readonly<{
    session: Readonly<SelectFrom<ManualReviewForgeSession, {config: true; reviewerName: true}>>;
    git: RepoGit;
    pullRequest: Readonly<PullRequest>;
    reviewBase: string;
    reviewedHead: string;
}>) {
    const changedFiles = listFilesChangedBetween({
        git,
        from: reviewBase,
        to: reviewedHead,
    });
    const ownedFiles = await findOwnedFiles({
        loadCodeOwners: session.config.repo.loadCodeOwners,
        repoDir: git.repoDir,
        pullRequest,
        changedFiles,
        reviewerName: session.reviewerName,
    });
    return ownedFiles
        ? {
              ownedFiles,
              /** Files owned by others, which `start` commits away unread. */
              hiddenFileCount: changedFiles.filter((file) => !ownedFiles.includes(file.path))
                  .length,
          }
        : undefined;
}

/**
 * Runs the session config's rules over the uncommitted changes in `git`.
 *
 * @category Internal
 * @throws ManualReviewError when a rule fails.
 */
export async function runSessionRules({
    session,
    git,
    reviewBase,
    ownedFiles,
}: Readonly<{
    session: Readonly<SelectFrom<ManualReviewSession, {config: true}>>;
    git: RepoGit;
    reviewBase: string;
    ownedFiles: ReadonlyArray<string> | undefined;
}>) {
    return await runRules({
        git,
        reviewBase,
        ruleSets: session.config.repo.ruleSets,
        alwaysReview: session.config.repo.alwaysReview,
        enabledOptInRules: session.config.user.enabledOptInRules,
        ownedFiles,
    });
}
