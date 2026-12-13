import {extractExtension} from '@augment-vir/common';
import {access, mkdir, writeFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {ManualReviewError, ManualReviewErrorReason} from '../errors/manual-review.error.js';
import {RepoGit} from '../git/repo-git.js';
import {readReviewCopyPrUrl} from '../review-copies/review-copies.js';
import {findRepoConfigPath, repoConfigBaseName} from './read-raw-configs.js';

const starterConfig = [
    "import {defaultGenericRules, defaultTypeScriptRules, defineManualReviewConfig} from 'manual-review';",
    '',
    'export default defineManualReviewConfig({',
    '    ruleSets: [',
    '        defaultGenericRules,',
    '        defaultTypeScriptRules,',
    '    ],',
    '});',
    '',
].join('\n');

/**
 * Writes a starter repo config and returns its path. The config imports `manual-review`, so the
 * repo needs it as a dev dependency.
 *
 * @category Internal
 * @throws ManualReviewError inside a review copy, or when the repo (or `configPath`) already has a
 *   config.
 */
export async function initRepoConfig({
    repoDir,
    configPath = join(repoDir, 'configs', `${repoConfigBaseName}.ts`),
}: Readonly<{
    /** The repo's root. */
    repoDir: string;
    /** Where to write the config. Defaults to `configs/manual-review.config.ts`. */
    configPath?: string | undefined;
}>) {
    const copyPrUrl = await readReviewCopyPrUrl(new RepoGit(repoDir));
    if (copyPrUrl) {
        throw new ManualReviewError({
            message: `This is the review copy for ${copyPrUrl}. Run init from the repo's own checkout.`,
            reason: ManualReviewErrorReason.InsideReviewCopy,
        });
    } else if (
        ![
            '.ts',
            '.mts',
            '.js',
            '.mjs',
        ].includes(extractExtension(configPath).extension)
    ) {
        throw new ManualReviewError({
            message: `The starter config is code, so '${configPath}' needs a .ts, .mts, .js, or .mjs extension.`,
            reason: ManualReviewErrorReason.Usage,
        });
    }
    const existingPath =
        (await findRepoConfigPath(repoDir)) ||
        (await access(configPath).then(
            () => configPath,
            () => undefined,
        ));
    if (existingPath) {
        throw new ManualReviewError({
            message: `This repo already has a manual-review config: ${existingPath}`,
            reason: ManualReviewErrorReason.Usage,
        });
    }
    await mkdir(dirname(configPath), {
        recursive: true,
    });
    await writeFile(configPath, starterConfig);
    return configPath;
}
