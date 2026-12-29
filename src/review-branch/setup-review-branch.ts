// cspell:words msgnum unmatch

import {
    awaitedBlockingMap,
    getObjectTypedEntries,
    removeDuplicates,
    type SelectFrom,
} from '@augment-vir/common';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ManualReviewError, ManualReviewErrorReason} from '../errors/manual-review.error.js';
import {reviewedTrailer} from '../git/commit-staged.js';
import {type RepoGit} from '../git/repo-git.js';
import {readReviewNote, ReviewNote, writeReviewNote} from './review-notes.js';

/**
 * A refresh rebases one reviewed commit per round. Reaching this many rounds means the rebase
 * stopped making progress, so it's aborted rather than looping forever.
 */
const maxRebaseRounds = 200;

const restoreCommitMessage = 'Restore reviewed changes the rebase dropped';

/**
 * Params for `setupReviewBranch`.
 *
 * @category Internal
 */
export type SetupReviewBranchParams = {
    git: RepoGit;
    headBranch: string;
    baseBranch: string;
    reviewBranch: string;
    /** Rebuild the review branch from the PR head, discarding its reviewed commits. */
    isFresh: boolean;
    /**
     * The checked-out branch is a review branch, so its uncommitted changes are only the unread PR
     * diff and can be discarded. Otherwise they're the reviewer's own work and get stashed.
     */
    isWorkingTreeDisposable: boolean;
};

/**
 * What `setupReviewBranch` did.
 *
 * @category Internal
 */
export type SetupReviewBranchResult = {
    /** The existing review branch was moved onto the PR's new base instead of being rebuilt. */
    isRefresh: boolean;
    /** The commit the remaining PR diff is against. */
    reviewBase: string;
    /** The PR head commit the working tree now matches. */
    reviewedHead: string;
    /** The message of the stash holding uncommitted changes from a non-review branch, if any. */
    stashMessage: string | undefined;
    /**
     * Reviewed files the rebase disturbed whose PR content hasn't changed since, so they stay
     * reviewed.
     */
    restoredFiles: string[];
    /** Files whose reviewed hunks were put back while the PR's newer changes stay unread. */
    mergedFiles: string[];
    /** Files whose reviewed changes a rebase conflict dropped, so their whole PR diff is back. */
    conflictedFiles: string[];
};

function remoteRef(branch: string) {
    return `refs/remotes/origin/${branch}`;
}

/**
 * A path inside the git dir, as git prints it: absolute in a linked worktree, relative to the repo
 * root otherwise. {@link RepoGit} takes both.
 */
function gitPath(git: RepoGit, path: string) {
    return git
        .run([
            'rev-parse',
            '--git-path',
            path,
        ])
        .trim();
}

function isRebaseInProgress(git: RepoGit) {
    return [
        'rebase-merge',
        'rebase-apply',
    ].some((dir) => git.fileExists(gitPath(git, dir)));
}

function discardWorkingTree(git: RepoGit) {
    git.run([
        'reset',
        '--quiet',
        '--hard',
    ]);
    git.run([
        'clean',
        '-fdq',
    ]);
}

/**
 * Clears the working tree for the review branch. A review branch's changes are dropped, anything
 * else is stashed with untracked files so the reviewer's own work survives.
 */
function clearWorkingTree({
    git,
    isWorkingTreeDisposable,
}: Readonly<SelectFrom<SetupReviewBranchParams, {git: true; isWorkingTreeDisposable: true}>>) {
    if (!git.hasUncommittedChanges()) {
        return undefined;
    } else if (isWorkingTreeDisposable) {
        discardWorkingTree(git);
        return undefined;
    } else {
        const stashMessage = `manual-review: uncommitted changes from ${git.currentBranch() || 'a detached HEAD'}`;
        git.run([
            'stash',
            'push',
            '--quiet',
            '--include-untracked',
            '-m',
            stashMessage,
        ]);
        return stashMessage;
    }
}

/**
 * Fetches into explicit remote-tracking refs, so it works in a clone whose fetch refspec doesn't
 * cover these branches (such as a single-branch clone).
 */
function fetchBranches(git: RepoGit, branches: ReadonlyArray<string>) {
    git.run([
        'fetch',
        '--quiet',
        'origin',
        ...branches.map((branch) => `+refs/heads/${branch}:${remoteRef(branch)}`),
    ]);
}

function mergeBase(
    git: RepoGit,
    refs: Readonly<
        [
            string,
            string,
        ]
    >,
) {
    return git
        .run([
            'merge-base',
            ...refs,
        ])
        .trim();
}

function revParse(git: RepoGit, ref: string) {
    return git
        .run([
            'rev-parse',
            '--verify',
            `${ref}^{commit}`,
        ])
        .trim();
}

function isSameFile({
    git,
    from,
    to,
    path,
}: Readonly<{git: RepoGit; from: string; to: string; path: string}>) {
    return git.isSuccess([
        'diff',
        '--quiet',
        from,
        to,
        '--',
        path,
    ]);
}

function showFile({git, ref, path}: Readonly<{git: RepoGit; ref: string; path: string}>) {
    return git.objectExists(`${ref}:${path}`)
        ? git.run([
              'show',
              `${ref}:${path}`,
          ])
        : undefined;
}

function listDifferingFiles(
    git: RepoGit,
    refs: Readonly<
        [
            string,
            string,
        ]
    >,
) {
    return git.runNulSeparated([
        'diff',
        '--name-only',
        '-z',
        '--no-renames',
        ...refs,
    ]);
}

function rebasePosition(git: RepoGit) {
    return [
        git.readFile(gitPath(git, 'rebase-merge/msgnum'))?.trim(),
        git.headSha(),
    ].join(':');
}

/**
 * Resolves the rebase's conflicts by taking the new base's side, which drops the reviewed change
 * for that file, then moves the rebase on. Returns every file that conflicted. Its return type is
 * annotated because it's recursive.
 */
function resolveRebase(git: RepoGit, round = 0): string[] {
    if (!isRebaseInProgress(git)) {
        return [];
        /* c8 ignore start: only a review branch with hundreds of conflicting commits reaches the limit. */
    } else if (round >= maxRebaseRounds) {
        git.run([
            'rebase',
            '--abort',
        ]);
        throw new ManualReviewError({
            reason: ManualReviewErrorReason.RefreshMissedBase,
            message: `The review branch's rebase did not settle after ${maxRebaseRounds} rounds, so it was aborted and the branch left as it was. Start again with a fresh review branch.`,
        });
    }
    /* c8 ignore stop */
    const unmerged = git.runNulSeparated([
        'diff',
        '--name-only',
        '--diff-filter=U',
        '-z',
    ]);
    unmerged.forEach((path) => {
        /** Stage 2 is "ours" during a rebase: the new base plus the commits already replayed. */
        const hasOurs = git
            .runNulSeparated([
                'ls-files',
                '--stage',
                '-z',
                '--',
                path,
            ])
            .some((entry) => entry.split('\t')[0]?.split(' ')[2] === '2');
        if (hasOurs) {
            git.run([
                'checkout',
                '--ours',
                '--',
                path,
            ]);
            git.run([
                'add',
                '--',
                path,
            ]);
        } else {
            git.run([
                'rm',
                '--quiet',
                '-f',
                '--',
                path,
            ]);
        }
    });
    const before = rebasePosition(git);
    /**
     * `git rebase --continue` exits non-zero merely because it stopped at the next conflict, so its
     * status says nothing about the commit it just recorded. Skipping on that status would throw
     * whole reviewed commits away. Skip only a commit the resolution emptied, or a round that made
     * no progress at all.
     */
    const isEmptied = git.isSuccess([
        'diff',
        '--cached',
        '--quiet',
        'HEAD',
        '--',
    ]);
    if (isEmptied) {
        git.isSuccess([
            'rebase',
            '--skip',
        ]);
    } else {
        /**
         * Committing first keeps `--continue` from opening an editor for the message, which
         * `GIT_EDITOR` would win over any `core.editor` passed here.
         */
        git.isSuccess([
            'commit',
            '--quiet',
            '--no-edit',
        ]);
        git.isSuccess([
            'rebase',
            '--continue',
        ]);
    }
    /* c8 ignore next 6: a safety net for a stop that neither conflicts nor advances, which no git input is known to cause. */
    if (isRebaseInProgress(git) && rebasePosition(git) === before) {
        git.isSuccess([
            'rebase',
            '--skip',
        ]);
    }
    return [
        ...unmerged,
        ...resolveRebase(git, round + 1),
    ];
}

/** Rebases the reviewed commits onto the new base, returning every file that conflicted. */
function rebaseReviewBranch({
    git,
    oldBase,
    newBase,
    reviewBranch,
}: Readonly<{git: RepoGit; oldBase: string; newBase: string; reviewBranch: string}>) {
    /** Its exit code only says whether it stopped at a conflict, which `resolveRebase` handles. */
    git.isSuccess([
        'rebase',
        '--quiet',
        '--onto',
        newBase,
        oldBase,
        reviewBranch,
    ]);
    return resolveRebase(git);
}

function countDifferingLines({git, from, to}: Readonly<{git: RepoGit; from: string; to: string}>) {
    const [
        added = '0',
        removed = '0',
    ] = git
        .run([
            'diff',
            '--numstat',
            git.writeBlob(from),
            git.writeBlob(to),
        ])
        .split(/\s+/);
    return Number(added) + Number(removed);
}

/**
 * The reviewed content of `path` before the rebase, replayed onto what survived it. A region the
 * new base rewrote keeps the rebased content, so only that part comes back for review. Returns
 * `undefined` when nothing of the file was reviewed, the merge left a conflict, or the file can't
 * be text-merged.
 */
async function mergeReviewedContent({
    git,
    path,
    oldBase,
    lastReviewedTip,
    scratchDir,
}: Readonly<{
    git: RepoGit;
    path: string;
    oldBase: string;
    lastReviewedTip: string;
    scratchDir: string;
}>) {
    const theirs = showFile({
        git,
        ref: lastReviewedTip,
        path,
    });
    if (theirs == undefined) {
        return undefined;
    }
    const files = {
        ours: showFile({
            git,
            ref: 'HEAD',
            path,
        }),
        base: showFile({
            git,
            ref: oldBase,
            path,
        }),
        theirs,
    };
    await Promise.all(
        getObjectTypedEntries(files).map(
            ([
                name,
                contents,
            ]) => writeFile(join(scratchDir, name), contents || ''),
        ),
    );
    /**
     * `--ours` makes a conflict resolve instead of fail, so `merge-file` only exits non-zero for a
     * file it can't text-merge, such as a binary one.
     */
    try {
        const merged = git.run([
            'merge-file',
            '-q',
            '--ours',
            '-p',
            join(scratchDir, 'ours'),
            join(scratchDir, 'base'),
            join(scratchDir, 'theirs'),
        ]);
        return /^<{7}/m.test(merged)
            ? undefined
            : {
                  merged,
                  ours: files.ours || '',
              };
    } catch {
        return undefined;
    }
}

/**
 * Moves an existing review branch onto the PR's current base, keeping what was already reviewed,
 * and restores reviewed content the rebase cost. Leaves the restored content staged.
 */
async function refreshReviewBranch({
    git,
    headBranch,
    baseBranch,
    reviewBranch,
}: Readonly<
    SelectFrom<
        SetupReviewBranchParams,
        {git: true; headBranch: true; baseBranch: true; reviewBranch: true}
    >
>) {
    const headRef = remoteRef(headBranch);
    const recordedBase = await readReviewNote({
        git,
        note: ReviewNote.ReviewBase,
        headBranch,
    });
    /**
     * Not the merge base with the base branch: once that branch's history is rewritten (a stacked
     * parent PR squash-merged or force-pushed), the merge base falls below the old base commits,
     * and the rebase would replay them into the review diff.
     */
    const oldBase =
        recordedBase &&
        git.isSuccess([
            'merge-base',
            '--is-ancestor',
            recordedBase,
            reviewBranch,
        ])
            ? recordedBase
            : mergeBase(git, [
                  remoteRef(baseBranch),
                  reviewBranch,
              ]);
    const newBase = mergeBase(git, [
        remoteRef(baseBranch),
        headRef,
    ]);
    const lastReviewedTip = git.headSha();
    const recordedHead = await readReviewNote({
        git,
        note: ReviewNote.ReviewedHead,
        headBranch,
    });
    const lastReviewedHead =
        recordedHead && git.objectExists(`${recordedHead}^{commit}`) ? recordedHead : undefined;

    const conflictedFiles =
        oldBase === newBase
            ? []
            : rebaseReviewBranch({
                  git,
                  oldBase,
                  newBase,
                  reviewBranch,
              });

    const isOnNewBase =
        git.currentBranch() === reviewBranch &&
        git.isSuccess([
            'merge-base',
            '--is-ancestor',
            newBase,
            'HEAD',
        ]);
    if (!isOnNewBase) {
        throw new ManualReviewError({
            reason: ManualReviewErrorReason.RefreshMissedBase,
            message: `Refreshing ${reviewBranch} did not move it onto base ${newBase.slice(0, 9)}. Staging now would put every base change since then in the review diff. Start again with a fresh review branch.`,
        });
    }

    /**
     * Restore every file the rebase disturbed whose PR content hasn't changed since the last pass:
     * that content is exactly what was already read. `alwaysReview` isn't consulted, since a
     * restore only hands back what the reviewer already read and committed.
     */
    const unchangedFiles = lastReviewedHead
        ? listDifferingFiles(git, [
              'HEAD',
              headRef,
          ]).filter((path) => {
              return (
                  isSameFile({
                      git,
                      from: lastReviewedTip,
                      to: lastReviewedHead,
                      path,
                  }) &&
                  isSameFile({
                      git,
                      from: lastReviewedHead,
                      to: headRef,
                      path,
                  })
              );
          })
        : [];
    const filesToCheckOut = unchangedFiles.filter((path) => git.objectExists(`${headRef}:${path}`));
    const removedFiles = unchangedFiles.filter((path) => !filesToCheckOut.includes(path));
    if (filesToCheckOut.length) {
        git.run([
            'checkout',
            headRef,
            '--',
            ...filesToCheckOut,
        ]);
    }
    if (removedFiles.length) {
        git.run([
            'rm',
            '--quiet',
            '-f',
            '--ignore-unmatch',
            '--',
            ...removedFiles,
        ]);
    }

    const mergedFiles =
        oldBase === newBase
            ? []
            : await restoreReviewedHunks({
                  git,
                  headRef,
                  oldBase,
                  lastReviewedTip,
                  skipPaths: unchangedFiles,
              });

    const settledFiles = [
        ...unchangedFiles,
        ...mergedFiles,
    ];
    return {
        oldBase,
        newBase,
        restoredFiles: unchangedFiles.toSorted(),
        mergedFiles,
        conflictedFiles: removeDuplicates(conflictedFiles)
            .filter((path) => !settledFiles.includes(path))
            .toSorted(),
    };
}

/**
 * A file the author changed since the last pass still lost the hunks already read, so it's rebuilt
 * hunk by hunk from the reviewed content. Only when that leaves less to read: where the author
 * rewrote the same region, the reviewed hunks are noise against the new content.
 */
async function restoreReviewedHunks({
    git,
    headRef,
    oldBase,
    lastReviewedTip,
    skipPaths,
}: Readonly<{
    git: RepoGit;
    headRef: string;
    oldBase: string;
    lastReviewedTip: string;
    skipPaths: ReadonlyArray<string>;
}>) {
    const scratchDir = await mkdtemp(join(tmpdir(), 'manual-review-merge-'));
    try {
        const candidates = listDifferingFiles(git, [
            'HEAD',
            headRef,
        ]).filter((path) => !skipPaths.includes(path));
        /** Sequential: every merge reuses the same scratch files. */
        const mergedPaths = await awaitedBlockingMap(candidates, async (path) => {
            const result = await mergeReviewedContent({
                git,
                path,
                oldBase,
                lastReviewedTip,
                scratchDir,
            });
            const pullRequestContent = showFile({
                git,
                ref: headRef,
                path,
            });
            const isImprovement =
                result &&
                result.merged !== result.ours &&
                pullRequestContent != undefined &&
                countDifferingLines({
                    git,
                    from: result.merged,
                    to: pullRequestContent,
                }) <
                    countDifferingLines({
                        git,
                        from: result.ours,
                        to: pullRequestContent,
                    });
            if (result && isImprovement) {
                git.writeFile({
                    path,
                    contents: result.merged,
                });
                git.run([
                    'add',
                    '--',
                    path,
                ]);
                return path;
            } else {
                return undefined;
            }
        });
        return mergedPaths.filter((path) => path != undefined);
    } finally {
        await rm(scratchDir, {
            recursive: true,
            force: true,
        });
    }
}

/**
 * Checks out the review branch for a PR so that its committed history is what's been reviewed and
 * every unread PR change is an unstaged working-tree edit. A new (or fresh) review branch starts at
 * the merge base with the PR's base branch. An existing one is refreshed: its reviewed commits are
 * rebased onto the PR's current base, and only what the PR changed since is left unstaged. A
 * refresh that leaves nothing unread drops the reviewed commits and hands the whole PR back, as a
 * new branch does, so `restoredFiles` and `mergedFiles` then list files that are unread again.
 *
 * @category Internal
 */
export async function setupReviewBranch({
    git,
    headBranch,
    baseBranch,
    reviewBranch,
    isFresh,
    isWorkingTreeDisposable,
}: Readonly<SetupReviewBranchParams>) {
    fetchBranches(git, [
        headBranch,
        baseBranch,
    ]);
    const headRef = remoteRef(headBranch);

    /**
     * A run that died mid-refresh leaves its rebase behind with HEAD detached. Left alone, the
     * refresh checks the old tip out underneath it and "finishes" with the branch on the old base.
     */
    if (isRebaseInProgress(git)) {
        git.run([
            'rebase',
            '--abort',
        ]);
    }

    const isOnReviewBranch = git.currentBranch() === reviewBranch;
    const stashMessage = clearWorkingTree({
        git,
        isWorkingTreeDisposable: isWorkingTreeDisposable || isOnReviewBranch,
    });
    const reviewBranchExists = git.isSuccess([
        'show-ref',
        '--verify',
        '--quiet',
        `refs/heads/${reviewBranch}`,
    ]);

    if (!isFresh && reviewBranchExists && !isOnReviewBranch) {
        git.run([
            'checkout',
            '--quiet',
            reviewBranch,
        ]);
    }
    const refresh =
        !isFresh && reviewBranchExists
            ? await refreshReviewBranch({
                  git,
                  headBranch,
                  baseBranch,
                  reviewBranch,
              })
            : undefined;

    if (refresh && git.hasStagedChanges()) {
        git.run([
            'commit',
            '--quiet',
            '-m',
            restoreCommitMessage,
            '-m',
            reviewedTrailer,
        ]);
    }
    if (!refresh) {
        git.run([
            'checkout',
            '--quiet',
            '-B',
            reviewBranch,
            headRef,
        ]);
    }

    const reviewedHead = revParse(git, headRef);
    const reviewBase =
        refresh?.newBase ||
        mergeBase(git, [
            remoteRef(baseBranch),
            headRef,
        ]);
    /**
     * A fresh branch sits on the PR head, and a refreshed one that matches it has nothing left to
     * read: both hand the whole PR back.
     */
    const reviewedTip = git.isSuccess([
        'diff',
        '--quiet',
        'HEAD',
        headRef,
    ])
        ? reviewBase
        : git.headSha();
    /** Working tree to the PR head, HEAD back to what's reviewed, and nothing staged. */
    git.run([
        'reset',
        '--quiet',
        '--hard',
        headRef,
    ]);
    git.run([
        'reset',
        '--quiet',
        '--soft',
        reviewedTip,
    ]);
    git.run([
        'reset',
        '--quiet',
    ]);

    await writeReviewNote({
        git,
        note: ReviewNote.ReviewBase,
        headBranch,
        value: reviewBase,
    });
    await writeReviewNote({
        git,
        note: ReviewNote.ReviewedHead,
        headBranch,
        value: reviewedHead,
    });

    return {
        isRefresh: !!refresh,
        reviewBase,
        reviewedHead,
        stashMessage,
        restoredFiles: refresh?.restoredFiles || [],
        mergedFiles: refresh?.mergedFiles || [],
        conflictedFiles: refresh?.conflictedFiles || [],
    };
}
