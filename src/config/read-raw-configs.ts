import {extractErrorMessage} from '@augment-vir/common';
import {findConfigFile, loadConfig} from 'config-vir';
import {join} from 'node:path';
import {ManualReviewError, ManualReviewErrorReason} from '../errors/manual-review.error.js';
import {ConfigLayer, configLayerShapes} from './config-shapes.js';

/**
 * The repo config file's name without its extension, looked for in `configs/` and then the repo
 * root.
 *
 * @category Internal
 */
export const repoConfigBaseName = 'manual-review.config';

/**
 * The directories manual-review reads from and writes to, from the XDG base directory variables.
 *
 * @category Internal
 */
export type UserDirs = {
    /** `$XDG_CONFIG_HOME/manual-review`. */
    configDir: string;
    /** `$XDG_STATE_HOME/manual-review`. */
    stateDir: string;
};

/**
 * {@link UserDirs} from the environment, falling back to `~/.config` and `~/.local/state` as the XDG
 * spec says when a variable is unset or empty.
 *
 * @category Internal
 */
export function getUserDirs({
    env,
    homeDir,
}: Readonly<{
    env: Readonly<Partial<Record<string, string>>>;
    homeDir: string;
}>): UserDirs {
    return {
        configDir: join(env.XDG_CONFIG_HOME || join(homeDir, '.config'), 'manual-review'),
        stateDir: join(env.XDG_STATE_HOME || join(homeDir, '.local', 'state'), 'manual-review'),
    };
}

/**
 * The directories, relative to the repo root, that {@link findRepoConfigPath} looks in, in order.
 *
 * @category Internal
 */
export const repoConfigDirs = [
    'configs',
    '.',
];

/**
 * The repo config file's path: `configs/manual-review.config.<ext>`, else
 * `manual-review.config.<ext>` at the repo root, else `undefined`.
 *
 * @category Internal
 * @throws MultipleConfigFilesError from `config-vir` when one directory holds two config files.
 */
export async function findRepoConfigPath(repoDir: string) {
    return await repoConfigDirs.reduce(async (previous: Promise<string | undefined>, dir) => {
        return (
            (await previous) ||
            (await findConfigFile({
                directory: join(repoDir, dir),
                baseName: repoConfigBaseName,
            }))
        );
    }, Promise.resolve(undefined));
}

async function readConfigFile({
    findConfigPath,
    layer,
}: Readonly<{
    findConfigPath: () => Promise<string | undefined>;
    layer: ConfigLayer;
}>): Promise<unknown> {
    try {
        const configPath = await findConfigPath();
        if (!configPath) {
            return {};
        }
        return await loadConfig({
            configPath,
            configShape: configLayerShapes[layer],
        });
    } catch (error) {
        throw new ManualReviewError({
            message: `Failed to load the ${layer} config: ${extractErrorMessage(error)}`,
            reason: ManualReviewErrorReason.Usage,
            cause: error,
        });
    }
}

/**
 * Reads the repo config from disk, not validated past `config-vir`'s own check. A config given as
 * an object is used as is, and no file found is an empty object, so `resolveRepoConfig` fills in
 * its defaults.
 *
 * @category Internal
 */
export async function readRawRepoConfig({
    repoDir,
    repoConfig,
    repoConfigPath,
}: Readonly<{
    repoDir: string;
    repoConfig: unknown;
    repoConfigPath: string | undefined;
}>) {
    return (
        repoConfig ??
        (await readConfigFile({
            async findConfigPath() {
                return repoConfigPath || (await findRepoConfigPath(repoDir));
            },
            layer: ConfigLayer.Repo,
        }))
    );
}

/**
 * Same as {@link readRawRepoConfig} for the user config, which needs no repo to be found.
 *
 * @category Internal
 */
export async function readRawUserConfig({
    userDirs,
    userConfig,
    userConfigPath,
}: Readonly<{
    userDirs: Readonly<UserDirs>;
    userConfig: unknown;
    userConfigPath: string | undefined;
}>) {
    return (
        userConfig ??
        (await readConfigFile({
            async findConfigPath() {
                return (
                    userConfigPath ||
                    (await findConfigFile({
                        directory: userDirs.configDir,
                        baseName: 'config',
                    }))
                );
            },
            layer: ConfigLayer.User,
        }))
    );
}
