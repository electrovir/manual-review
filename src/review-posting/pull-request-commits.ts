import {type SelectFrom} from '@augment-vir/common';
import {type PullRequest} from 'forge-adapter';
import {type RepoGit} from '../git/repo-git.js';

function fetchSha({
    git,
    ref,
}: Readonly<{
    git: RepoGit;
    ref: string;
}>) {
    git.run([
        'fetch',
        '--quiet',
        'origin',
        ref,
    ]);
    return git
        .run([
            'rev-parse',
            'FETCH_HEAD',
        ])
        .trim();
}

/**
 * The pull request's head and base commits to post against, fetching each only when the forge's
 * commit for it isn't available locally.
 *
 * Right after a push the forge can still report the previous head while a fetch would already get
 * the new one. A forge only accepts a review's commit when it knows the pull request carries it, so
 * the forge's own head wins whenever that commit is available locally.
 *
 * @category Internal
 */
export function fetchPullRequestCommits({
    git,
    pullRequest,
}: Readonly<{
    git: RepoGit;
    pullRequest: Readonly<
        SelectFrom<PullRequest, {headRef: true; baseBranch: true; headSha: true; baseSha: true}>
    >;
}>) {
    /** Each fetch is a round trip to the forge's git server. */
    function findLocalCommit(sha: string | undefined) {
        return sha && git.objectExists(`${sha}^{commit}`) ? sha : undefined;
    }

    return {
        baseSha:
            findLocalCommit(pullRequest.baseSha) ||
            fetchSha({
                git,
                ref: pullRequest.baseBranch,
            }),
        postedHeadSha:
            findLocalCommit(pullRequest.headSha) ||
            fetchSha({
                git,
                ref: pullRequest.headRef,
            }),
    };
}

/**
 * The commits a pull request gained after the head the reviewer read, newest first, as `<sha>
 * <subject>` lines.
 *
 * @category Internal
 */
export function listUnreadCommits({
    git,
    reviewedHeadSha,
    postedHeadSha,
}: Readonly<{
    git: RepoGit;
    reviewedHeadSha: string;
    postedHeadSha: string;
}>) {
    return git
        .run([
            'log',
            '--format=%H %s',
            `${reviewedHeadSha}..${postedHeadSha}`,
        ])
        .split('\n')
        .filter(Boolean);
}
