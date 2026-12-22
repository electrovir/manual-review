import {check} from '@augment-vir/assert';
import {type MaybePromise} from '@augment-vir/common';
import {
    createCustomShape,
    defineShape,
    enumShape,
    nonEmptyStringShape,
    nullableShape,
} from 'object-shape-tester';
import {type RepoGit} from '../git/repo-git.js';

/**
 * When a rule runs. `start` checks the pull request out as uncommitted changes, then commits away
 * the parts the reviewer doesn't need to read. Whatever is left uncommitted is the review.
 *
 * @category Internal
 */
export enum RulePhase {
    /** Commits whole files, such as tests or generated output. */
    WholeFiles = 'whole-files',
    /** Commits parts of files that only moved, were renamed, or repeat across many files. */
    PartialFiles = 'partial-files',
    /** Commits small leftovers inside files, such as import edits or plumbing calls. */
    Cleanup = 'cleanup',
    /**
     * Runs once after the repeated passes stop committing anything, for rules that must see what
     * every other rule left.
     */
    Final = 'final',
}

/**
 * What a rule's `run` gets. Every rule starts with an empty index.
 *
 * @category Internal
 */
export type RuleContext = {
    git: RepoGit;
    /**
     * The commit the pull request's changes are measured from, such as the merge base with its base
     * branch. Unlike `HEAD`, it doesn't move as earlier rules commit.
     */
    reviewBase: string;
    /**
     * `:(exclude)` pathspecs for the rules config's `alwaysReview` files. Append them to a git
     * pathspec list to keep a rule from staging those files. A rule that stages none of such a
     * file's edits, such as a rename or a pure re-indent, may leave them out.
     */
    excludePathspecs: ReadonlyArray<string>;
};

/**
 * Stages or commits the changes a rule handles. A rule with a `commitMessage` only stages, and the
 * runner commits what it staged. A rule without one makes its own commits and must leave the index
 * empty.
 *
 * A rule runs again each time it or another rule commits something, so the notes it returns must
 * describe the changes as they are in that run: only its last run's notes are reported.
 *
 * @category Internal
 * @returns Optional notes for the reviewer, each one something the rule left for review and why.
 */
export type RunRule = (context: Readonly<RuleContext>) => MaybePromise<string[] | void>;

const runRuleShape = createCustomShape<RunRule>({
    name: 'RunRule',
    default() {},
    checkValue(value): value is RunRule {
        return check.isFunction(value);
    },
});

/**
 * One way to commit away changes the reviewer doesn't need to read.
 *
 * @category Internal
 */
export const ruleShape = defineShape({
    /**
     * Unique among every rule in the rules config's `ruleSets`, by convention `<set>/<rule>` such
     * as `vir/picked-object-keys`. Results report commits per rule name, errors name the rule, and
     * the user config's `enabledOptInRules` picks rules by it.
     */
    name: nonEmptyStringShape(),
    phase: enumShape(RulePhase),
    /**
     * The message for the one commit of whatever `run` stages. Omit it when `run` makes its own
     * commits.
     */
    commitMessage: nullableShape(nonEmptyStringShape()),
    /**
     * Adds a `Reviewed: true` trailer to this rule's commit, for changes the reviewer never reads
     * at all, such as whole test files. Only applies with a `commitMessage`.
     */
    addsReviewedTrailer: nullableShape(false),
    /**
     * Runs only for reviewers who list this rule's `name` in their user config's
     * `enabledOptInRules`.
     */
    isOptIn: nullableShape(false),
    run: runRuleShape(),
});

/**
 * The rules for one tech stack, or for one repo.
 *
 * @category Internal
 */
export const ruleSetShape = defineShape({
    /** Such as `typescript` or `vir`. Errors about a rule also name its set. */
    name: nonEmptyStringShape(),
    rules: [
        ruleShape,
    ],
});

/**
 * One way to commit away changes the reviewer doesn't need to read.
 *
 * @category Internal
 */
export type Rule = typeof ruleShape.runtimeType;
/**
 * The rules for one tech stack, or for one repo.
 *
 * @category Internal
 */
export type RuleSet = typeof ruleSetShape.runtimeType;
