import {type PartialWithUndefined} from '@augment-vir/common';
import {type GitForge, type HostGitForge} from 'forge-adapter';
import {homedir} from 'node:os';
import {type ManualReviewRepoConfig, type ManualReviewUserConfig} from '../config/config-shapes.js';
import {getUserDirs, readRawRepoConfig, readRawUserConfig} from '../config/read-raw-configs.js';
import {resolveRepoConfig, resolveUserConfig} from '../config/resolve-config.js';
import {connectForge} from '../forge/connect-forge.js';
import {openRepoRoot} from '../git/repo-git.js';
import {openPullRequestRepo} from '../review-copies/review-copies.js';
import {type OnReviewStateChange} from '../review-state/review-state.js';

/**
 * Options for `ManualReview`. Every field is optional.
 *
 * @category Internal
 */
export type ManualReviewOptions = PartialWithUndefined<{
    /**
     * Any directory inside the repo to review. Starting a review by its URL works from any
     * directory.
     *
     * @default process.cwd()
     */
    repoDir: string;
    /** The repo config. When given, no repo config file is read. */
    repoConfig: Readonly<ManualReviewRepoConfig>;
    /** The user config. When given, no user config file is read. */
    userConfig: Readonly<ManualReviewUserConfig>;
    /** The repo config file, instead of looking in `configs/` and the repo root. */
    repoConfigPath: string;
    /** The user config file, instead of looking in `$XDG_CONFIG_HOME/manual-review`. */
    userConfigPath: string;
    /**
     * Folder holding the review copies, instead of the user config's `reviewCopiesDir`. A review is
     * only found in its copy from outside it when this is the folder that copy was made in.
     */
    reviewCopiesDir: string;
    /**
     * An already authenticated forge, such as one an app holds for its own use. It's rebound to the
     * reviewed repo with `forRepo`, so a forge for the whole host works. When given, no forge CLI
     * login is borrowed and the repo config's `forge` is ignored.
     */
    forge: Readonly<GitForge | HostGitForge>;
    /** Called each time a review's state changes, such as to show reviews in progress in an app. */
    onReviewStateChange: OnReviewStateChange;
}>;

/**
 * Finds the repo root and loads its config. With `pullRequestUrl`, the repo is the one that pull
 * request is in, cloned when `repoDir` isn't a checkout of it.
 *
 * @category Internal
 */
export async function loadSession({
    repoDir,
    repoConfig,
    userConfig,
    repoConfigPath,
    userConfigPath,
    reviewCopiesDir,
    onReviewStateChange,
    pullRequestUrl,
}: Readonly<ManualReviewOptions & PartialWithUndefined<{pullRequestUrl: string}>>) {
    const userDirs = getUserDirs({
        env: process.env,
        homeDir: homedir(),
    });
    const user = resolveUserConfig({
        rawUserConfig: await readRawUserConfig({
            userDirs,
            userConfig,
            userConfigPath,
        }),
        defaultReviewCopiesDir: userDirs.stateDir,
        reviewCopiesDir,
    });
    const dir = repoDir || process.cwd();
    const git = pullRequestUrl
        ? await openPullRequestRepo({
              pullRequestUrl,
              dir,
              reviewCopiesDir: user.reviewCopiesDir,
          })
        : openRepoRoot(dir);
    return {
        git,
        config: {
            repo: resolveRepoConfig(
                await readRawRepoConfig({
                    repoDir: git.repoDir,
                    repoConfig,
                    repoConfigPath,
                }),
            ),
            user,
        },
        onReviewStateChange,
    };
}

/**
 * Connects a loaded session to the repo's forge and checks the login.
 *
 * @category Internal
 */
export async function loadForgeSession({
    session,
    forge,
}: Readonly<{
    session: Readonly<ManualReviewSession>;
    forge: Readonly<GitForge | HostGitForge> | undefined;
}>) {
    const connection = await connectForge({
        repoDir: session.git.repoDir,
        forge,
        configForgeType: session.config.repo.forge,
    });
    return {
        ...session,
        forge: connection.forge,
        reviewerName: connection.currentUser.username,
    };
}

/**
 * The repo and its resolved config, loaded once per `ManualReview`.
 *
 * @category Internal
 */
export type ManualReviewSession = Awaited<ReturnType<typeof loadSession>>;
/**
 * A {@link ManualReviewSession} plus the forge and the reviewer's username, for methods that talk to
 * the forge.
 *
 * @category Internal
 */
export type ManualReviewForgeSession = Awaited<ReturnType<typeof loadForgeSession>>;
