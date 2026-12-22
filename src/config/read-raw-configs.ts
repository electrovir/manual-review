import {extractErrorMessage, extractExtension} from '@augment-vir/common';
import {findConfigFile, loadConfig} from 'config-vir';
import {existsSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {ManualReviewError, ManualReviewErrorReason} from '../errors/manual-review.error.js';
import {ConfigLayer, configLayerShapes} from './config-shapes.js';

/**
 * The rules config file's name without its extension, looked for in `configs/` and then the repo
 * root.
 *
 * @category Internal
 */
export const rulesConfigBaseName = 'manual-review.config';
/**
 * Same as {@link rulesConfigBaseName} for the init config file, which is always JSON.
 *
 * @category Internal
 */
export const initConfigBaseName = 'manual-review-init.config';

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
 * The directories, relative to the repo root, that {@link findCheckoutConfigPath} looks in, in
 * order.
 *
 * @category Internal
 */
export const configDirs = [
    'configs',
    '.',
];

/**
 * The path of the config file named `baseName`: `configs/<baseName>.<ext>`, else `<baseName>.<ext>`
 * at the repo root, else `undefined`.
 *
 * @category Internal
 * @throws MultipleConfigFilesError from `config-vir` when one directory holds two config files.
 */
export async function findCheckoutConfigPath({
    repoDir,
    baseName,
}: Readonly<{repoDir: string; baseName: string}>) {
    return await configDirs.reduce(async (previous: Promise<string | undefined>, dir) => {
        return (
            (await previous) ||
            (await findConfigFile({
                directory: join(repoDir, dir),
                baseName,
            }))
        );
    }, Promise.resolve(undefined));
}

async function readConfigFile({
    findConfigPath,
    layer,
    isMissingAllowed,
}: Readonly<{
    findConfigPath: () => Promise<string | undefined>;
    layer: ConfigLayer;
    isMissingAllowed?: boolean | undefined;
}>): Promise<{rawConfig: unknown; configPath?: string | undefined}> {
    try {
        const configPath = await findConfigPath();
        if (!configPath || (isMissingAllowed && !existsSync(configPath))) {
            return {
                rawConfig: {},
            };
        }
        return {
            rawConfig: await loadConfig({
                configPath,
                configShape: configLayerShapes[layer],
            }),
            configPath,
        };
    } catch (error) {
        throw new ManualReviewError({
            message: `Failed to load the ${layer} config: ${extractErrorMessage(error)}`,
            reason: ManualReviewErrorReason.Usage,
            cause: error,
        });
    }
}

/**
 * Reads the init config from disk, not validated past `config-vir`'s own check, along with the
 * folder it's in. No file found is an empty object.
 *
 * @category Internal
 * @throws ManualReviewError when the file fails to load or isn't JSON.
 */
export async function readRawInitConfig({
    repoDir,
    initConfigPath,
    isMissingAllowed,
}: Readonly<{
    repoDir: string;
    /** Relative to `repoDir`, or absolute. */
    initConfigPath: string | undefined;
    /** Reads a missing `initConfigPath` as an empty config instead of failing. */
    isMissingAllowed?: boolean | undefined;
}>) {
    const {rawConfig, configPath: loadedPath} = await readConfigFile({
        async findConfigPath() {
            const configPath = initConfigPath
                ? resolve(repoDir, initConfigPath)
                : await findCheckoutConfigPath({
                      repoDir,
                      baseName: initConfigBaseName,
                  });
            if (configPath && extractExtension(configPath).extension !== '.json') {
                throw new Error(`'${configPath}' must be a .json file.`);
            }
            return configPath;
        },
        layer: ConfigLayer.Init,
        isMissingAllowed,
    });
    return {
        rawInitConfig: rawConfig,
        initConfigDir: loadedPath ? dirname(loadedPath) : repoDir,
    };
}

/**
 * Reads the rules config from disk, not validated past `config-vir`'s own check. A config given as
 * an object is used as is, and no file found is an empty object, so `resolveRulesConfig` fills in
 * its defaults.
 *
 * @category Internal
 */
export async function readRawRulesConfig({
    repoDir,
    rulesConfig,
    rulesConfigPath,
    isMissingAllowed,
}: Readonly<{
    repoDir: string;
    rulesConfig: unknown;
    /** Relative to `repoDir`, or absolute. */
    rulesConfigPath: string | undefined;
    /** Reads a missing `rulesConfigPath` as an empty config instead of failing. */
    isMissingAllowed?: boolean | undefined;
}>) {
    return (
        rulesConfig ??
        (
            await readConfigFile({
                async findConfigPath() {
                    return rulesConfigPath
                        ? resolve(repoDir, rulesConfigPath)
                        : await findCheckoutConfigPath({
                              repoDir,
                              baseName: rulesConfigBaseName,
                          });
                },
                layer: ConfigLayer.Rules,
                isMissingAllowed,
            })
        ).rawConfig
    );
}

/**
 * Same as {@link readRawRulesConfig} for the user config, which needs no repo to be found.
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
        (
            await readConfigFile({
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
            })
        ).rawConfig
    );
}
