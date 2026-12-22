import {
    getObjectTypedEntries,
    getObjectTypedKeys,
    type PartialWithUndefined,
    type SelectFrom,
} from '@augment-vir/common';
import {changedFileShape, PullRequestState} from 'forge-adapter';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {type ManualReviewRulesConfig} from '../config/config-shapes.js';
import {resolveUserConfig} from '../config/resolve-config.js';
import {createFakeSshConfig, type TestRepo} from '../git/test-repo.mock.js';
import {FakeForge, fakeForgeUser} from '../review-posting/fake-forge.mock.js';
import {createPullRequestRepos} from '../review-posting/pull-request-repos.mock.js';
import {type ReviewState} from '../review-state/review-state.js';

/**
 * A forge session over real repos for testing review actions: pull request #7 asks to merge
 * `feature` (with `headFiles`) into `dev` (with `baseFiles`), which default to a `src/thing.ts`
 * that changes from `const thing = 1;` to `const thing = 2;`, and the session's checkout is the
 * reviewer's clone. Every reported review state is kept in `reportedStates`. Call `cleanup` when
 * done.
 *
 * @category Internal
 */
export function createReviewSession({
    baseFiles = {
        'src/thing.ts': 'const thing = 1;\n',
    },
    headFiles = {
        'src/thing.ts': 'const thing = 2;\n',
    },
    rulesConfig = {},
}: Readonly<
    PartialWithUndefined<{
        baseFiles: Readonly<Record<string, string>>;
        headFiles: Readonly<Record<string, string>>;
        rulesConfig: Readonly<ManualReviewRulesConfig>;
    }>
> = {}) {
    const repos = createPullRequestRepos({
        baseFiles,
        headFiles,
    });
    const reviewCopiesDir = mkdtempSync(join(tmpdir(), 'manual-review-copies-'));
    const forge = new FakeForge({
        capabilities: [],
        changedFiles: getObjectTypedKeys(headFiles).map((path) => {
            return {
                ...changedFileShape.default,
                path,
                hasLineDiff: true,
            };
        }),
    });
    const pullRequest = {
        ...repos.pullRequest,
        url: forge.links.pullRequest(repos.pullRequest.number),
        state: PullRequestState.Open,
        headBranch: 'feature',
        baseRepo: forge.repo,
        isCrossRepository: false,
    };
    forge.pullRequests.push(pullRequest);
    const reportedStates: ReviewState[] = [];

    return {
        ...repos,
        forge,
        pullRequest,
        reportedStates,
        session: {
            git: repos.work.git,
            userConfig: resolveUserConfig({
                rawUserConfig: {
                    reviewCopiesDir,
                },
                defaultReviewCopiesDir: reviewCopiesDir,
            }),
            configOverrides: {
                rulesConfig,
                rulesConfigPath: undefined,
                initConfigPath: undefined,
            },
            onReviewStateChange(state: Readonly<ReviewState>) {
                reportedStates.push(state);
            },
            forge,
            reviewerName: fakeForgeUser.username,
        },
        cleanup() {
            repos.cleanup();
            rmSync(reviewCopiesDir, {
                recursive: true,
                force: true,
            });
        },
    };
}

/**
 * Puts `work` on pull request #7's review branch with nothing reviewed yet, so starting that review
 * sets it up in `work` itself, not in a review copy.
 *
 * @category Internal
 */
export function checkOutReviewBranch({
    work,
    baseSha,
}: Readonly<{work: Readonly<SelectFrom<TestRepo, {git: true}>>; baseSha: string}>) {
    work.git.run([
        'checkout',
        '--quiet',
        '-B',
        'review__feature',
        baseSha,
    ]);
}

/**
 * Points `work`'s `origin` at the fake forge's repo by its SSH URL, so the forge and the repo are
 * found from the remote URL, which a local path isn't. A stand-in `ssh` serves the local repo that
 * `origin` was.
 *
 * @category Internal
 * @returns The git config that sets up the stand-in `ssh`, for git run outside `work`.
 */
export function pointOriginAtForge({
    work,
    forge,
}: Readonly<{
    work: Readonly<SelectFrom<TestRepo, {git: true}>>;
    forge: Readonly<SelectFrom<FakeForge, {host: true; repo: true}>>;
}>) {
    const sshConfig = createFakeSshConfig({
        repoDir: work.git
            .run([
                'remote',
                'get-url',
                'origin',
            ])
            .trim(),
        owner: forge.repo.owner,
        name: forge.repo.name,
        servedDir: join(work.git.gitDir(), 'served'),
    });
    work.git.run([
        'remote',
        'set-url',
        'origin',
        `git@${forge.host}:${forge.repo.owner}/${forge.repo.name}.git`,
    ]);
    getObjectTypedEntries(sshConfig).forEach(
        ([
            key,
            value,
        ]) => {
            work.git.run([
                'config',
                key,
                value,
            ]);
        },
    );
    return sshConfig;
}
