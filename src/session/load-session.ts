import {extractErrorMessage, type PartialWithUndefined, type SelectFrom} from '@augment-vir/common';
import {type GitForge, type HostGitForge} from 'forge-adapter';
import {homedir} from 'node:os';
import {
    type ManualReviewRulesConfig,
    type ManualReviewUserConfig,
} from '../config/config-shapes.js';
import {
    getUserDirs,
    readRawInitConfig,
    readRawRulesConfig,
    readRawUserConfig,
} from '../config/read-raw-configs.js';
import {
    resolveInitConfig,
    resolveRulesConfig,
    resolveUserConfig,
} from '../config/resolve-config.js';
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
    /** The rules config. When given, no rules config file is read. */
    rulesConfig: Readonly<ManualReviewRulesConfig>;
    /** The user config. When given, no user config file is read. */
    userConfig: Readonly<ManualReviewUserConfig>;
    /**
     * The rules config file, instead of the init config's `rulesConfigPath` or looking in
     * `configs/` and the repo root. A relative path is looked up in the checkout being reviewed.
     */
    rulesConfigPath: string;
    /**
     * The init config file, instead of looking for `manual-review-init.config.json` in `configs/`
     * and the repo root. A relative path is looked up in the checkout being reviewed.
     */
    initConfigPath: string;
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
     * login is borrowed and the rules config's `forge` is ignored.
     */
    forge: Readonly<GitForge | HostGitForge>;
    /** Called each time a review's state changes, such as to show reviews in progress in an app. */
    onReviewStateChange: OnReviewStateChange;
}>;

/**
 * Reads and resolves the init config in `repoDir`.
 *
 * @category Internal
 */
export async function loadInitConfig(location: Parameters<typeof readRawInitConfig>[0]) {
    return resolveInitConfig(await readRawInitConfig(location));
}

/**
 * Reads and resolves the rules config in `repoDir` from `rulesConfigPath`, else from where the init
 * config says, else from the default paths. A given `rulesConfig` is used instead of any file.
 *
 * @category Internal
 */
export async function loadRulesConfig({
    rulesConfig,
    rulesConfigPath,
    ...location
}: Readonly<
    Parameters<typeof readRawInitConfig>[0] &
        SelectFrom<ManualReviewOptions, {rulesConfig: true; rulesConfigPath: true}>
>) {
    return resolveRulesConfig(
        await readRawRulesConfig({
            ...location,
            rulesConfig,
            rulesConfigPath: rulesConfig
                ? undefined
                : rulesConfigPath || (await loadInitConfig(location)).rulesConfigPath,
        }),
    );
}

/**
 * Same as {@link loadRulesConfig}, but a config that fails to load gives the default one along with
 * the `loadError`. For what must work on a review whose setup failed, which often leaves its rules
 * config unable to load.
 *
 * @category Internal
 */
export async function loadRulesConfigOrDefault(location: Parameters<typeof loadRulesConfig>[0]) {
    try {
        return {
            rulesConfig: await loadRulesConfig(location),
            loadError: undefined,
        };
    } catch (error) {
        return {
            rulesConfig: resolveRulesConfig({}),
            loadError: extractErrorMessage(error),
        };
    }
}

/**
 * Finds the repo root and loads the user config. With `pullRequestUrl`, the repo is the one that
 * pull request is in, cloned when `repoDir` isn't a checkout of it.
 *
 * @category Internal
 */
export async function loadSession({
    repoDir,
    rulesConfig,
    userConfig,
    rulesConfigPath,
    initConfigPath,
    userConfigPath,
    reviewCopiesDir,
    onReviewStateChange,
    pullRequestUrl,
}: Readonly<ManualReviewOptions & PartialWithUndefined<{pullRequestUrl: string}>>) {
    const userDirs = getUserDirs({
        env: process.env,
        homeDir: homedir(),
    });
    const resolvedUserConfig = resolveUserConfig({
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
              reviewCopiesDir: resolvedUserConfig.reviewCopiesDir,
          })
        : openRepoRoot(dir);
    return {
        git,
        userConfig: resolvedUserConfig,
        /**
         * The rules config isn't loaded here, since each review has its own: the one in its
         * checkout, as its pull request has it. Only these take priority over that.
         */
        configOverrides: {
            rulesConfig,
            rulesConfigPath,
            initConfigPath,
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
        async loadConfigForgeType() {
            return (
                await loadRulesConfig({
                    ...session.configOverrides,
                    repoDir: session.git.repoDir,
                    /** The override paths may only exist in the pull request. */
                    isMissingAllowed: true,
                })
            ).forge;
        },
    });
    return {
        ...session,
        forge: connection.forge,
        reviewerName: connection.currentUser.username,
    };
}

/**
 * The repo, the user config, and where rules configs come from, loaded once per `ManualReview`.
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
