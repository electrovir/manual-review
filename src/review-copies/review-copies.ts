import {extractErrorMessage, type SelectFrom} from '@augment-vir/common';
import {
    detectRepo,
    isSameRepo,
    parsePullRequestUrl,
    PullRequestState,
    type GitForge,
    type RepoRef,
} from 'forge-adapter';
import {realpathSync} from 'node:fs';
import {mkdir, readdir, readFile, writeFile} from 'node:fs/promises';
import {basename, dirname, join, relative, resolve, sep} from 'node:path';
import {ManualReviewError, ManualReviewErrorReason} from '../errors/manual-review.error.js';
import {openRepoRoot, RepoGit} from '../git/repo-git.js';

/** Inside a copy's own git dir, so it marks that one worktree and never the repo's main checkout. */
const copyMarkerFileName = 'manual-review-pr-url';
/** Sits beside a repo's review copies, which are named by number, so no copy can take its place. */
const cloneFolderName = 'clone';

/**
 * A review copy: a linked worktree of this repo under `reviewCopiesDir`.
 *
 * @category Internal
 */
export type ReviewCopy = {
    path: string;
    /** The checked-out branch, or `undefined` while detached. */
    branch: string | undefined;
    /** The PR URL the copy was made for, or `undefined` when its marker is missing. */
    prUrl: string | undefined;
};

/**
 * Owner and repo names become folder names, and a copy folder may be removed, so anything that
 * could climb out of `reviewCopiesDir` must never reach the path.
 */
function assertSafeSegment(segment: string) {
    if (!/^[\w.-]+$/.test(segment) || segment === '.' || segment === '..') {
        throw new ManualReviewError({
            reason: ManualReviewErrorReason.Usage,
            message: `'${segment}' can't be used as a review copy folder name.`,
        });
    }
}

/**
 * Git prints real paths, so a symlinked folder (such as macOS's `/var`) only compares once
 * resolved. A path that doesn't exist yet resolves through its deepest existing parent. The return
 * type is annotated because the function recurses.
 */
function toRealPath(path: string): string {
    const absolutePath = resolve(path);
    try {
        return realpathSync(absolutePath);
    } catch {
        const parent = dirname(absolutePath);
        /* c8 ignore next 2: a root that won't resolve, such as a missing Windows drive, ends the recursion. */
        return parent === absolutePath
            ? absolutePath
            : join(toRealPath(parent), basename(absolutePath));
    }
}

function isInside({parent, child}: Readonly<{parent: string; child: string}>) {
    const path = relative(toRealPath(parent), toRealPath(child));
    return path !== '' && !path.startsWith('..') && !path.startsWith(sep);
}

async function isNonEmptyDir(path: string) {
    try {
        return (await readdir(path)).length > 0;
    } catch {
        return false;
    }
}

/** Whether `path` is a checkout's root, not just a folder inside some other repo. */
function isCheckout(path: string) {
    try {
        return (
            new RepoGit(path)
                .run([
                    'rev-parse',
                    '--show-toplevel',
                ])
                .trim() === toRealPath(path)
        );
    } catch {
        return false;
    }
}

/**
 * The PR URL when `git` is a review copy, or `undefined` for any other checkout.
 *
 * @category Internal
 */
export async function readReviewCopyPrUrl(copyGit: RepoGit) {
    try {
        return (
            (await readFile(join(copyGit.gitDir(), copyMarkerFileName), 'utf8')).trim() || undefined
        );
    } catch {
        return undefined;
    }
}

/**
 * The checkout's folder when it is a review copy, otherwise `undefined`.
 *
 * @category Internal
 */
export async function findReviewCopyPath(copyGit: RepoGit) {
    return (await readReviewCopyPrUrl(copyGit)) ? copyGit.repoDir : undefined;
}

/**
 * The repo's main checkout, the same from every linked worktree, copies included. For a bare repo,
 * which has no main checkout, the bare repo's own folder, where git commands still run.
 *
 * @category Internal
 */
export function getMainCheckoutDir(git: RepoGit) {
    const commonDir = git
        .run([
            'rev-parse',
            '--path-format=absolute',
            '--git-common-dir',
        ])
        .trim();
    return new RepoGit(commonDir)
        .run([
            'rev-parse',
            '--is-bare-repository',
        ])
        .trim() === 'true'
        ? commonDir
        : dirname(commonDir);
}

function listWorktrees(git: RepoGit) {
    return git
        .run([
            'worktree',
            'list',
            '--porcelain',
        ])
        .split('\n\n')
        .map((block) => block.split('\n'))
        .flatMap((lines) => {
            const path = lines
                .find((line) => line.startsWith('worktree '))
                ?.slice('worktree '.length);
            const branchRef = lines
                .find((line) => line.startsWith('branch '))
                ?.slice('branch '.length);
            return path
                ? [
                      {
                          path,
                          branch: branchRef?.replace(/^refs\/heads\//, ''),
                      },
                  ]
                : [];
        });
}

/**
 * The worktree of this repo, other than `git`'s own, that has `branch` checked out, or `undefined`.
 * Git refuses to check a branch out in two worktrees at once.
 *
 * @category Internal
 */
export function findOtherWorktreeWithBranch({
    git,
    branch,
}: Readonly<{git: RepoGit; branch: string}>) {
    return listWorktrees(git).find((worktree) => {
        return worktree.branch === branch && toRealPath(worktree.path) !== toRealPath(git.repoDir);
    })?.path;
}

/**
 * Every worktree of this repo that sits under `reviewCopiesDir`, with the PR URL of each review
 * copy.
 *
 * @category Internal
 */
export async function listReviewCopies({
    git,
    reviewCopiesDir,
}: Readonly<{git: RepoGit; reviewCopiesDir: string}>) {
    git.run([
        'worktree',
        'prune',
    ]);
    const worktrees = listWorktrees(git)
        /**
         * Git lists the main worktree first. It is never a copy, even as a clone kept in this
         * folder.
         */
        .slice(1)
        .filter(({path}) => {
            return isInside({
                parent: reviewCopiesDir,
                child: path,
            });
        });
    return await Promise.all(
        worktrees.map(async (worktree) => {
            return {
                ...worktree,
                prUrl: await readReviewCopyPrUrl(new RepoGit(worktree.path)),
            };
        }),
    );
}

/**
 * Removes a review copy's worktree and the branch it had checked out.
 *
 * @category Internal
 */
export function removeReviewCopy({
    git,
    copy,
}: Readonly<{git: RepoGit; copy: Readonly<SelectFrom<ReviewCopy, {path: true; branch: true}>>}>) {
    git.run([
        'worktree',
        'remove',
        '--force',
        copy.path,
    ]);
    if (copy.branch) {
        git.isSuccess([
            'branch',
            '--quiet',
            '-D',
            copy.branch,
        ]);
    }
}

/**
 * The review copy for a PR at `<reviewCopiesDir>/<owner>/<repo>/<number>`, a detached worktree made
 * from HEAD, or the existing one. Detached because the branch checked out here may be the PR's head
 * branch; setting up the review puts the review branch in the copy.
 *
 * @category Internal
 */
export async function ensurePullRequestCopy({
    git,
    reviewCopiesDir,
    owner,
    repoName,
    pullRequestNumber,
    prUrl,
}: Readonly<{
    git: RepoGit;
    reviewCopiesDir: string;
    owner: string;
    repoName: string;
    pullRequestNumber: number;
    prUrl: string;
}>) {
    assertSafeSegment(owner);
    assertSafeSegment(repoName);
    const path = join(reviewCopiesDir, owner, repoName, String(pullRequestNumber));
    git.run([
        'worktree',
        'prune',
    ]);
    /** An empty folder is fine: an app may make one for a PR before any review starts. */
    const isExistingCheckout = isCheckout(path);
    if (!isExistingCheckout && (await isNonEmptyDir(path))) {
        throw new ManualReviewError({
            reason: ManualReviewErrorReason.Usage,
            message: `The review copy folder ${path} already holds files that aren't a checkout. Move or remove it and try again.`,
        });
    }
    if (!isExistingCheckout) {
        await mkdir(dirname(path), {
            recursive: true,
        });
        git.run([
            'worktree',
            'add',
            '--quiet',
            '--detach',
            path,
            'HEAD',
        ]);
    }
    const copyGit = new RepoGit(path);
    await writeFile(join(copyGit.gitDir(), copyMarkerFileName), `${prUrl}\n`);
    /** The same form git prints, so it matches the copy paths `listReviewCopies` reports. */
    return toRealPath(path);
}

/** Whether `dir` is inside a checkout whose `origin` is `repo`. */
async function isCheckoutOfRepo({dir, repo}: Readonly<{dir: string; repo: Readonly<RepoRef>}>) {
    try {
        return isSameRepo({
            first: await detectRepo({
                cwd: dir,
            }),
            second: repo,
        });
    } catch {
        return false;
    }
}

/**
 * The checkout to make the review copy of `pullRequestUrl` from: the one containing `dir` when that
 * is a checkout of the pull request's repo, and otherwise a clone of that repo kept at
 * `<reviewCopiesDir>/<owner>/<repo>/clone`, made the first time it's needed. A string that isn't a
 * pull request URL also gets the checkout containing `dir`.
 *
 * @category Internal
 * @throws ManualReviewError when the repo can't be cloned.
 * @throws Error when `dir` is needed and isn't inside a git repo.
 */
export async function openPullRequestRepo({
    pullRequestUrl,
    dir,
    reviewCopiesDir,
}: Readonly<{pullRequestUrl: string; dir: string; reviewCopiesDir: string}>) {
    const repo = parsePullRequestUrl({
        url: pullRequestUrl,
    })?.repo;
    if (
        !repo ||
        (await isCheckoutOfRepo({
            dir,
            repo,
        }))
    ) {
        return openRepoRoot(dir);
    }

    assertSafeSegment(repo.owner);
    assertSafeSegment(repo.name);
    const clonePath = join(reviewCopiesDir, repo.owner, repo.name, cloneFolderName);
    if (!isCheckout(clonePath)) {
        await mkdir(dirname(clonePath), {
            recursive: true,
        });
        const parentGit = new RepoGit(dirname(clonePath));
        /** Nothing is checked out: the clone only holds the history its review copies share. */
        const cloneArgs = [
            'clone',
            '--quiet',
            '--no-checkout',
        ];
        /** SSH first, since HTTPS without stored credentials stops to ask for a username. */
        try {
            parentGit.run([
                ...cloneArgs,
                `git@${repo.host.replace(/:\d+$/, '')}:${repo.owner}/${repo.name}.git`,
                clonePath,
            ]);
        } catch (sshError) {
            try {
                parentGit.run([
                    ...cloneArgs,
                    `https://${repo.host}/${repo.owner}/${repo.name}.git`,
                    clonePath,
                ]);
            } catch (httpsError) {
                throw new ManualReviewError({
                    reason: ManualReviewErrorReason.Usage,
                    message: [
                        `Couldn't clone ${repo.owner}/${repo.name} over SSH or HTTPS. Clone it yourself and run this from inside that checkout.`,
                        extractErrorMessage(sshError),
                        extractErrorMessage(httpsError),
                    ].join('\n'),
                    cause: httpsError,
                });
            }
        }
    }
    return openRepoRoot(clonePath);
}

/**
 * What `removeMergedReviewCopies` did.
 *
 * @category Internal
 */
export type RemovedReviewCopy = {
    path: string;
    prUrl: string;
};

/**
 * Removes every review copy whose PR has merged, with its review branch. The copy `git` runs in is
 * kept even when its PR merged, and so is a copy with uncommitted changes, such as unposted review
 * comments, or whose PR can't be looked up.
 *
 * @category Internal
 */
export async function removeMergedReviewCopies({
    git,
    reviewCopiesDir,
    forge,
}: Readonly<{
    git: RepoGit;
    reviewCopiesDir: string;
    forge: Readonly<SelectFrom<GitForge, {getPullRequest: true}>>;
}>) {
    const copies = (
        await listReviewCopies({
            git,
            reviewCopiesDir,
        })
    ).filter((copy) => {
        return (
            toRealPath(copy.path) !== toRealPath(git.repoDir) &&
            !new RepoGit(copy.path).run([
                'status',
                '--porcelain',
            ])
        );
    });
    const maybeMergedCopies = await Promise.all(
        copies.map(async (copy) => {
            if (!copy.prUrl) {
                return undefined;
            }
            try {
                const pullRequest = await forge.getPullRequest({
                    url: copy.prUrl,
                });
                return pullRequest?.state === PullRequestState.Merged
                    ? {
                          ...copy,
                          prUrl: copy.prUrl,
                      }
                    : undefined;
            } catch {
                return undefined;
            }
        }),
    );
    /** Removed one at a time: concurrent `git worktree remove` calls race on the repo's lock files. */
    return maybeMergedCopies
        .filter((copy) => copy != undefined)
        .flatMap((copy) => {
            try {
                removeReviewCopy({
                    git,
                    copy,
                });
                return [
                    {
                        path: copy.path,
                        prUrl: copy.prUrl,
                    },
                ];
            } catch {
                /** Cleanup is a courtesy; a copy that won't go away is left for next time. */
                return [];
            }
        });
}
