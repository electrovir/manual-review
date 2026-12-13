import {createTestRepo} from '../git/test-repo.mock.js';
import {createPullRequestFixture} from './fake-forge.mock.js';

/**
 * Two real repos standing in for a forge's pull request: `origin` holds the base branch and a
 * `feature` branch, and `work` is the reviewer's copy of the pull request head.
 *
 * @category Internal
 */
export function createPullRequestRepos({
    baseFiles,
    headFiles,
}: Readonly<{
    baseFiles: Readonly<Record<string, string>>;
    headFiles: Readonly<Record<string, string>>;
}>) {
    const origin = createTestRepo();
    origin.write(baseFiles);
    const baseSha = origin.commitAll('base');
    origin.git.run([
        'checkout',
        '--quiet',
        '-b',
        'feature',
    ]);
    origin.write(headFiles);
    const headSha = origin.commitAll('head');

    const work = createTestRepo();
    work.git.run([
        'remote',
        'add',
        'origin',
        origin.dir,
    ]);
    work.git.run([
        'fetch',
        '--quiet',
        'origin',
        'feature',
    ]);
    work.git.run([
        'checkout',
        '--quiet',
        '-B',
        'review',
        headSha,
    ]);

    return {
        work,
        baseSha,
        headSha,
        pullRequest: createPullRequestFixture({
            number: 7,
            headRef: 'feature',
            baseBranch: 'dev',
            headSha,
        }),
        /** The author pushes a commit, and the pull request's head becomes it. */
        pushToHead(files: Readonly<Record<string, string>>) {
            origin.write(files);
            return origin.commitAll('push');
        },
        cleanup() {
            origin.cleanup();
            work.cleanup();
        },
    };
}
