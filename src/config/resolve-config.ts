import {extractErrorMessage, type PartialWithUndefined} from '@augment-vir/common';
import {isAbsolute} from 'node:path';
import {assertWrapValidShape} from 'object-shape-tester';
import {ManualReviewError, ManualReviewErrorReason} from '../errors/manual-review.error.js';
import {defaultGenericRules} from '../rules/generic/default-generic-rules.js';
import {type RuleSet} from '../rules/rule-shapes.js';
import {
    ConfigLayer,
    configLayerShapes,
    type ManualReviewRepoConfig,
    type ManualReviewUserConfig,
} from './config-shapes.js';

/**
 * `Config` with every key present and `null` turned into `undefined`, since `nullableShape` fields
 * load as `null` or `undefined`.
 *
 * @category Internal
 */
export type WithoutNull<Config> = {
    [Key in keyof Config]-?: Exclude<Config[Key], null> | undefined;
};

/**
 * A repo config with every default filled in.
 *
 * @category Internal
 */
export type ResolvedRepoConfig = WithoutNull<ManualReviewRepoConfig> & {
    ruleSets: RuleSet[];
    alwaysReview: string[];
    markerTriggers: string[];
};

/**
 * A user config with every default filled in.
 *
 * @category Internal
 */
export type ResolvedUserConfig = WithoutNull<ManualReviewUserConfig> & {
    branchNameTemplate: string;
    reviewCopiesDir: string;
    enabledOptInRules: string[];
};

/**
 * The placeholder in `branchNameTemplate` for the pull request's head branch.
 *
 * @category Internal
 */
export const headBranchPlaceholder = '{head}';
/**
 * The placeholder in `branchNameTemplate` for the reviewer's forge username.
 *
 * @category Internal
 */
export const reviewerPlaceholder = '{reviewer}';

/**
 * The comment words used when the repo config sets no `markerTriggers`.
 *
 * @category Internal
 */
export const defaultMarkerTriggers = [
    'pr',
    'review',
    'github',
    'gh',
] as const;

/**
 * The review branch name used when the user config sets no `branchNameTemplate`.
 *
 * @category Internal
 */
export const defaultBranchNameTemplate = `review__${headBranchPlaceholder}`;

function checkConfigShape<Layer extends ConfigLayer>({
    config,
    layer,
}: Readonly<{
    config: unknown;
    layer: Layer;
}>) {
    try {
        return assertWrapValidShape(config, configLayerShapes[layer], {
            preventExtraKeys: true,
        });
    } catch (error) {
        throw new ManualReviewError({
            message: `Invalid ${layer} config: ${extractErrorMessage(error)}`,
            reason: ManualReviewErrorReason.Usage,
            cause: error,
        });
    }
}

function assertUniqueRuleNames(ruleSets: ReadonlyArray<RuleSet>) {
    const entries = ruleSets.flatMap((ruleSet) => {
        return ruleSet.rules.map((rule) => {
            return {
                ruleName: rule.name,
                setName: ruleSet.name,
            };
        });
    });
    entries.forEach(({ruleName, setName}, index) => {
        const earlier = entries.slice(0, index).find((entry) => entry.ruleName === ruleName);
        if (earlier) {
            throw new ManualReviewError({
                message: `Rule '${ruleName}' is in both rule set '${earlier.setName}' and rule set '${setName}'. Rule names must be unique.`,
                reason: ManualReviewErrorReason.Usage,
            });
        }
    });
}

/**
 * Validates the raw repo config, rejecting unknown keys, and fills in every default.
 *
 * @category Internal
 * @throws ManualReviewError for an invalid config or two rules with the same name.
 */
export function resolveRepoConfig(rawRepoConfig: unknown): ResolvedRepoConfig {
    const repoConfig = checkConfigShape({
        config: rawRepoConfig,
        layer: ConfigLayer.Repo,
    });
    const ruleSets = repoConfig.ruleSets || [
        defaultGenericRules,
    ];
    assertUniqueRuleNames(ruleSets);

    return {
        forge: repoConfig.forge || undefined,
        loadCodeOwners: repoConfig.loadCodeOwners || undefined,
        orderReviewCandidates: repoConfig.orderReviewCandidates || undefined,
        ruleSets,
        alwaysReview: repoConfig.alwaysReview || [],
        setupCommand: repoConfig.setupCommand || undefined,
        markerTriggers: repoConfig.markerTriggers || [
            ...defaultMarkerTriggers,
        ],
    };
}

/**
 * Validates the raw user config, rejecting unknown keys, and fills in every default. It needs no
 * repo, so it can say where review copies go before any repo is opened.
 *
 * @category Internal
 * @throws ManualReviewError for an invalid config, a `branchNameTemplate` without `{head}`, or a
 *   relative `reviewCopiesDir`.
 */
export function resolveUserConfig({
    rawUserConfig,
    defaultReviewCopiesDir,
    reviewCopiesDir,
}: Readonly<
    {
        rawUserConfig: unknown;
        /** Computed from the environment by the caller, so this stays pure. */
        defaultReviewCopiesDir: string;
    } & PartialWithUndefined<{
        /** Used instead of the user config's `reviewCopiesDir`. */
        reviewCopiesDir: string;
    }>
>): ResolvedUserConfig {
    const userConfig = checkConfigShape({
        config: rawUserConfig,
        layer: ConfigLayer.User,
    });
    const branchNameTemplate = userConfig.branchNameTemplate || defaultBranchNameTemplate;
    if (!branchNameTemplate.includes(headBranchPlaceholder)) {
        throw new ManualReviewError({
            message: `branchNameTemplate '${branchNameTemplate}' must contain '${headBranchPlaceholder}', or two pull requests would share one review branch.`,
            reason: ManualReviewErrorReason.Usage,
        });
    } else if (userConfig.reviewCopiesDir && !isAbsolute(userConfig.reviewCopiesDir)) {
        throw new ManualReviewError({
            message: `reviewCopiesDir '${userConfig.reviewCopiesDir}' must be an absolute path, since a relative one would point at a different folder depending on where the command runs.`,
            reason: ManualReviewErrorReason.Usage,
        });
    } else {
        return {
            branchNameTemplate,
            reviewCopiesDir:
                reviewCopiesDir || userConfig.reviewCopiesDir || defaultReviewCopiesDir,
            enabledOptInRules: userConfig.enabledOptInRules || [],
        };
    }
}
