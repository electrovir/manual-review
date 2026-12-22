import {type PullRequest} from 'forge-adapter';
import {findOwnedFiles} from '../code-owners/find-owned-files.js';
import {type LoadCodeOwners} from '../config/config-shapes.js';
import {listFilesChangedBetween} from '../git/list-files-changed-between.js';
import {type RepoGit} from '../git/repo-git.js';

/**
 * Which of a pull request's files the reviewer code-owns, or `undefined` when every file is theirs
 * to review.
 *
 * @category Internal
 */
export async function findCodeOwnership({
    loadCodeOwners,
    reviewerName,
    git,
    pullRequest,
    reviewBase,
    reviewedHead,
}: Readonly<{
    loadCodeOwners: LoadCodeOwners | undefined;
    reviewerName: string;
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
        loadCodeOwners,
        repoDir: git.repoDir,
        pullRequest,
        changedFiles,
        reviewerName,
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
