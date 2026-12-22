import {check} from '@augment-vir/assert';
import {type MaybePromise} from '@augment-vir/common';
import {ForgeType, type PullRequest} from 'forge-adapter';
import {
    createCustomShape,
    defineShape,
    enumShape,
    nonEmptyStringShape,
    nullableShape,
    recordShape,
} from 'object-shape-tester';
import {type ReviewCandidate} from '../review-selection/pick-next-pull-request.js';
import {ruleSetShape} from '../rules/rule-shapes.js';

/**
 * Shape definition for {@link CodeOwnerFiles}.
 *
 * @category Internal
 */
export const codeOwnerFilesShape = recordShape({
    keys: '',
    values: [
        '',
    ],
});

/**
 * Maps each forge username to the repo-relative file paths that user owns. Paths are exact, not
 * globs, and are compared to the pull request's changed file paths as written. Usernames compare
 * case-insensitively.
 *
 * @category Internal
 */
export type CodeOwnerFiles = typeof codeOwnerFilesShape.runtimeType;

/**
 * Decides who owns which changed files, for the code-owner filter.
 *
 * @category Internal
 */
export type LoadCodeOwners = (
    params: Readonly<{
        repoDir: string;
        pullRequest: Readonly<PullRequest>;
        changedFiles: ReadonlyArray<string>;
    }>,
) => MaybePromise<CodeOwnerFiles>;

const loadCodeOwnersShape = createCustomShape<LoadCodeOwners>({
    name: 'LoadCodeOwners',
    /* c8 ignore next 3: the field is nullable, so this default is never used. */
    default() {
        return {};
    },
    checkValue(value): value is LoadCodeOwners {
        return check.isFunction(value);
    },
});

/**
 * Filters and reorders the pull requests `start` may pick when no pull request is given.
 *
 * @category Internal
 */
export type OrderReviewCandidates = (
    params: Readonly<{
        /** Every open pull request involving the reviewer, in review-vir's Reviewer list order. */
        candidates: ReadonlyArray<ReviewCandidate>;
        reviewerName: string;
    }>,
) => MaybePromise<ReadonlyArray<ReviewCandidate>>;

const orderReviewCandidatesShape = createCustomShape<OrderReviewCandidates>({
    name: 'OrderReviewCandidates',
    /* c8 ignore next 3: the field is nullable, so this default is never used. */
    default({candidates}) {
        return candidates;
    },
    checkValue(value): value is OrderReviewCandidates {
        return check.isFunction(value);
    },
});

/**
 * What a review's checkout needs before the rules config can load, usually committed as
 * `configs/manual-review-init.config.json`. It's always JSON, so it loads before the repo's
 * dependencies are installed. Every field is optional.
 *
 * @category Internal
 */
export const initConfigShape = defineShape({
    /**
     * Shell command that prepares the checkout for the pull request, such as `npm ci`, `pnpm
     * install`, or `make setup`. `start` runs it from the repo root before it loads the rules
     * config, and fails when the command does. It must leave tracked files alone: `start` fails
     * when the checkout no longer matches the pull request's code.
     *
     * @default no setup
     */
    setupCommand: nullableShape(nonEmptyStringShape()),
    /**
     * The rules config file, relative to the init config file's folder.
     *
     * @default `manual-review.config.<ext>`, in `configs/` or else the repo root
     */
    rulesConfigPath: nullableShape(nonEmptyStringShape()),
});

/**
 * Facts about the reviewed repo, usually committed as `configs/manual-review.config.ts`. Every
 * field is optional.
 *
 * @category Internal
 */
export const rulesConfigShape = defineShape({
    /**
     * Where this repo's pull requests live. Only needed for a self-hosted forge whose host
     * forge-adapter can't recognize. Read from the checkout a command runs in, since it's needed
     * before there's a review copy.
     *
     * @default detected from the `origin` remote's host
     */
    forge: nullableShape(enumShape(ForgeType)),
    /**
     * Decides who owns which changed files, for the code-owner filter. TS and JS configs only. When
     * set, it replaces reading the code-owners block from the pull request description. It gets the
     * pull request, including its raw description `body`, so it can still read that block (with
     * `parseInsertedCodeOwnerFiles` from `@review-vir/common`) and add to it. A thrown error fails
     * `start`. Returning no entry for the reviewer means nothing is filtered.
     *
     * @default the pull request description's code-owners block
     */
    loadCodeOwners: nullableShape(loadCodeOwnersShape()),
    /**
     * Filters and sorts the pull requests `start` picks from when no pull request is given. TS and
     * JS configs only. It gets them in the default order and returns the ones to consider, in the
     * order to try them: leave one out to skip it. `start` then takes the first returned pull
     * request that still needs the reviewer's review and isn't assigned to them. A thrown error
     * fails `start`. Read from the checkout `start` runs in, since no pull request is picked yet.
     *
     * @default review-vir's Reviewer list order, unfiltered
     */
    orderReviewCandidates: nullableShape(orderReviewCandidatesShape()),
    /**
     * The rules that commit away changes: rule sets imported from `manual-review` (such as
     * `defaultTypeScriptRules`), from another package, or written in the config. TS and JS configs
     * only. Without it no rule runs, so every change stays up for review.
     *
     * @default [ ]
     */
    ruleSets: nullableShape([
        ruleSetShape,
    ]),
    /**
     * Git pathspecs for files that must always be read in full, such as a database schema. No rule
     * commits them away, except that the whitespace-only rule still commits a pure re-indent and
     * the file-renames rule still commits a rename to another of these paths, which holds none of
     * the file's edits.
     *
     * @default [ ]
     */
    alwaysReview: nullableShape([
        nonEmptyStringShape(),
    ]),
    /**
     * Words that turn a code comment into a review comment. While reviewing, the reviewer types a
     * comment such as `// pr: rename this`. On submit, each one is posted as an inline comment on
     * that line, then removed from the code. A marker is `//`, `/*`, or `*`, then one of these
     * words, then an optional `comment`, `note`, or `review` (joined by a space, `-`, or `_`), an
     * optional `:`, and the comment text. Matching ignores case.
     *
     * @default defaultMarkerTriggers
     */
    markerTriggers: nullableShape([
        nonEmptyStringShape(),
    ]),
});

/**
 * The reviewer's own preferences. Lives at `$XDG_CONFIG_HOME/manual-review/config.<ext>`. Every
 * field is optional.
 *
 * @category Internal
 */
export const userConfigShape = defineShape({
    /**
     * The review branch name. Must contain `{head}`, the pull request's head branch. `{reviewer}`
     * is optional.
     *
     * @default defaultBranchNameTemplate
     */
    branchNameTemplate: nullableShape(nonEmptyStringShape()),
    /**
     * Folder holding the review copies, as `<owner>/<repo>/<pr>`.
     *
     * @default `manual-review` under `$XDG_STATE_HOME` (`~/.local/state` when unset)
     */
    reviewCopiesDir: nullableShape(nonEmptyStringShape()),
    /**
     * Names of opt-in rules to run, such as `css/trivial`. A name no loaded rule set has is
     * ignored, since this config applies to every repo.
     *
     * @default [ ]
     */
    enabledOptInRules: nullableShape([
        nonEmptyStringShape(),
    ]),
});

/**
 * An init config, as `configs/manual-review-init.config.json` holds it.
 *
 * @category Internal
 */
export type ManualReviewInitConfig = typeof initConfigShape.runtimeType;
/**
 * A rules config, as `configs/manual-review.config.ts` exports it.
 *
 * @category Internal
 */
export type ManualReviewRulesConfig = typeof rulesConfigShape.runtimeType;
/**
 * A user config, as `$XDG_CONFIG_HOME/manual-review/config.ts` exports it.
 *
 * @category Internal
 */
export type ManualReviewUserConfig = typeof userConfigShape.runtimeType;

/**
 * Identity function that types a TS rules config.
 *
 * @category Util
 * @example
 *
 * ```ts
 * import {
 *     defaultGenericRules,
 *     defaultTypeScriptRules,
 *     defineManualReviewConfig,
 * } from 'manual-review';
 *
 * export default defineManualReviewConfig({
 *     ruleSets: [
 *         defaultGenericRules,
 *         defaultTypeScriptRules,
 *     ],
 * });
 * ```
 */
export function defineManualReviewConfig(config: Readonly<ManualReviewRulesConfig>) {
    return config;
}

/**
 * Every kind of config file.
 *
 * @category Internal
 */
export enum ConfigLayer {
    Init = 'init',
    Rules = 'rules',
    User = 'user',
}

/**
 * The shape each config layer is validated against.
 *
 * @category Internal
 */
export const configLayerShapes = {
    [ConfigLayer.Init]: initConfigShape,
    [ConfigLayer.Rules]: rulesConfigShape,
    [ConfigLayer.User]: userConfigShape,
} as const satisfies Record<ConfigLayer, unknown>;
