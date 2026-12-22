import {
    extractErrorMessage,
    getObjectTypedEntries,
    removeDuplicates,
    type SelectFrom,
} from '@augment-vir/common';
import {parseInsertedCodeOwnerFiles} from '@review-vir/common';
import {type ChangedFile, type PullRequest} from 'forge-adapter';
import {assertWrapValidShape} from 'object-shape-tester';
import {codeOwnerFilesShape, type LoadCodeOwners} from '../config/config-shapes.js';
import {ManualReviewError, ManualReviewErrorReason} from '../errors/manual-review.error.js';
import {isSameUser} from '../forge/is-same-user.js';

async function loadCodeOwnerFiles({
    loadCodeOwners,
    repoDir,
    pullRequest,
    changedFiles,
}: Readonly<{
    loadCodeOwners: LoadCodeOwners | undefined;
    repoDir: string;
    pullRequest: Readonly<PullRequest>;
    changedFiles: ReadonlyArray<
        Readonly<SelectFrom<ChangedFile, {path: true; previousPath: true}>>
    >;
}>) {
    if (!loadCodeOwners) {
        return parseInsertedCodeOwnerFiles(pullRequest.body) || {};
    }
    try {
        return assertWrapValidShape(
            await loadCodeOwners({
                repoDir,
                pullRequest,
                changedFiles: changedFiles.map((file) => file.path),
            }),
            codeOwnerFilesShape,
        );
    } catch (error) {
        throw new ManualReviewError({
            message: `The rules config's loadCodeOwners failed: ${extractErrorMessage(error)}`,
            reason: ManualReviewErrorReason.Usage,
            cause: error,
        });
    }
}

/**
 * The changed files the reviewer code-owns, or `undefined` when nothing says what they own, so
 * every file is theirs to review, which is also the answer when they own none. Ownership comes from
 * the rules config's `loadCodeOwners` when set, otherwise from the code-owners block that
 * pull-request-vir writes into the PR description. A rename is owned when either of its paths is,
 * and then both paths are returned.
 *
 * @category Internal
 */
export async function findOwnedFiles({
    reviewerName,
    changedFiles,
    ...params
}: Readonly<{
    loadCodeOwners: LoadCodeOwners | undefined;
    repoDir: string;
    pullRequest: Readonly<PullRequest>;
    changedFiles: ReadonlyArray<
        Readonly<SelectFrom<ChangedFile, {path: true; previousPath: true}>>
    >;
    reviewerName: string;
}>) {
    const ownerEntry = getObjectTypedEntries(
        await loadCodeOwnerFiles({
            ...params,
            changedFiles,
        }),
    ).find(([username]) => isSameUser(username, reviewerName));
    /** Owning nothing reads the same as no statement: every file is up for review. */
    if (!ownerEntry?.[1].length) {
        return undefined;
    }
    const ownedPaths = ownerEntry[1];
    return removeDuplicates([
        ...ownedPaths,
        ...changedFiles.flatMap((file) => {
            return file.previousPath &&
                (ownedPaths.includes(file.path) || ownedPaths.includes(file.previousPath))
                ? [
                      file.path,
                      file.previousPath,
                  ]
                : [];
        }),
    ]);
}
