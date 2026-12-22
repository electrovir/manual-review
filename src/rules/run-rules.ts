import {
    awaitedBlockingMap,
    extractErrorMessage,
    getEnumValues,
    getObjectTypedEntries,
    groupArrayBy,
    removeDuplicates,
} from '@augment-vir/common';
import {join, relative, resolve, sep} from 'node:path';
import {configDirs, initConfigBaseName, rulesConfigBaseName} from '../config/read-raw-configs.js';
import {ManualReviewError, ManualReviewErrorReason} from '../errors/manual-review.error.js';
import {commitStaged, reviewedTrailer} from '../git/commit-staged.js';
import {toExcludePathspecs} from '../git/file-state.js';
import {type RepoGit} from '../git/repo-git.js';
import {commitNewFilesEmpty} from './core/commit-new-files-empty.js';
import {commitUnownedFiles} from './core/commit-unowned-files.js';
import {type Rule, type RuleContext, RulePhase, type RuleSet} from './rule-shapes.js';

/**
 * How many times one rule reruns, or one pass repeats, while it keeps committing. Reaching it means
 * a rule commits forever, so the run fails rather than hanging.
 */
const maxRepeatCount = 25;

/**
 * The commits one rule (or core step) made in a run.
 *
 * @category Internal
 */
export type RuleCommits = {
    /** A rule's `name`, or `core/*` for the steps that aren't rules. */
    ruleName: string;
    commitShas: string[];
};

/**
 * What one rule said about the changes it left for review.
 *
 * @category Internal
 */
export type RuleNotes = {
    ruleName: string;
    /** From the rule's last run, so they describe what is still up for review. */
    notes: string[];
};

/**
 * What {@link runRules} did.
 *
 * @category Internal
 */
export type RunRulesResult = {
    /**
     * Only rules that committed something, in the order they first did. When `isFullStageUndone`,
     * only `core/unowned-files` can be here.
     */
    ruleCommits: RuleCommits[];
    /**
     * The rules committed every change, so the run undid its commits and handed the diff back for
     * review. A code owner gets back only the files they own, unless none of the changes are in
     * them, which hands back the whole diff.
     */
    isFullStageUndone: boolean;
    /** Only rules that left a note, in the order they ran. Empty when `isFullStageUndone`. */
    ruleNotes: RuleNotes[];
};

type ScheduledRule = {
    rule: Rule;
    setName: string;
};

type RunRulesState = {
    context: Readonly<RuleContext>;
    ownedFiles: ReadonlyArray<string> | undefined;
};

/** Each commit made in the run, tagged with what made it, oldest first. */
type CommitLog = ReadonlyArray<Readonly<{ruleName: string; commitSha: string}>>;

type RuleRun = {
    commitShas: string[];
    notes: string[];
};

type ScheduledRulesRun = {
    commits: CommitLog;
    ruleNotes: RuleNotes[];
};

/**
 * Whether a phase's rules run in the repeated passes, or once after them. Phases run in the order
 * `RulePhase` declares them.
 */
const isPhaseRepeated: Readonly<Record<RulePhase, boolean>> = {
    [RulePhase.WholeFiles]: true,
    [RulePhase.PartialFiles]: true,
    [RulePhase.Cleanup]: true,
    [RulePhase.Final]: false,
};

const defaultConfigPathspecs = [
    initConfigBaseName,
    rulesConfigBaseName,
].flatMap((baseName) => configDirs.map((dir) => `:(glob)${join(dir, baseName)}.*`));

/** Leaves out paths outside the repo, which git rejects as pathspecs. */
function toConfigPathspecs({
    repoDir,
    configPaths,
}: Readonly<{repoDir: string; configPaths: ReadonlyArray<string>}>) {
    return configPaths
        .map((configPath) => relative(repoDir, resolve(repoDir, configPath)))
        .filter((configPath) => !configPath.startsWith(`..${sep}`))
        .map((configPath) => `:(literal)${configPath}`);
}

function listCommitsSince(git: RepoGit, startSha: string) {
    return git
        .run([
            'rev-list',
            '--reverse',
            `${startSha}..HEAD`,
        ])
        .split('\n')
        .filter(Boolean);
}

function toRuleFailedError({
    scheduledRule,
    message,
    cause,
}: Readonly<{scheduledRule: ScheduledRule; message: string; cause?: unknown}>) {
    return new ManualReviewError({
        message: `Rule '${scheduledRule.rule.name}' from rule set '${scheduledRule.setName}' ${message}`,
        reason: ManualReviewErrorReason.RuleFailed,
        cause,
    });
}

async function runRule({
    scheduledRule,
    state,
}: Readonly<{scheduledRule: ScheduledRule; state: RunRulesState}>) {
    try {
        return (await scheduledRule.rule.run(state.context)) || [];
    } catch (error) {
        throw toRuleFailedError({
            scheduledRule,
            message: `failed: ${extractErrorMessage(error)}`,
            cause: error,
        });
    }
}

async function runRuleOnce({
    scheduledRule,
    state,
}: Readonly<{scheduledRule: ScheduledRule; state: RunRulesState}>): Promise<RuleRun> {
    const git = state.context.git;
    const startSha = git.headSha();
    const notes = await runRule({
        scheduledRule,
        state,
    });

    if (scheduledRule.rule.commitMessage) {
        commitStaged({
            git,
            message: scheduledRule.rule.commitMessage,
            trailer: scheduledRule.rule.addsReviewedTrailer ? reviewedTrailer : undefined,
        });
    } else if (scheduledRule.rule.addsReviewedTrailer) {
        throw toRuleFailedError({
            scheduledRule,
            message: 'sets addsReviewedTrailer but has no commitMessage to add it to.',
        });
    } else if (git.hasStagedChanges()) {
        throw toRuleFailedError({
            scheduledRule,
            message: 'has no commitMessage but left changes staged.',
        });
    }
    return {
        commitShas: listCommitsSince(git, startSha),
        notes,
    };
}

/**
 * Keeps only the last run's notes: an earlier run describes changes that a later run may have
 * committed. Recursive, so its return type can't be inferred.
 */
async function runRuleUntilStable({
    scheduledRule,
    state,
    runCount,
}: Readonly<{
    scheduledRule: ScheduledRule;
    state: RunRulesState;
    runCount: number;
}>): Promise<RuleRun> {
    const ruleRun = await runRuleOnce({
        scheduledRule,
        state,
    });
    if (!ruleRun.commitShas.length) {
        return ruleRun;
    } else if (runCount + 1 >= maxRepeatCount) {
        throw toRuleFailedError({
            scheduledRule,
            message: `was still committing after ${maxRepeatCount} runs in a row.`,
        });
    } else {
        const laterRuns = await runRuleUntilStable({
            scheduledRule,
            state,
            runCount: runCount + 1,
        });
        return {
            commitShas: [
                ...ruleRun.commitShas,
                ...laterRuns.commitShas,
            ],
            notes: laterRuns.notes,
        };
    }
}

async function runScheduledRules({
    scheduledRules,
    state,
}: Readonly<{
    scheduledRules: ReadonlyArray<ScheduledRule>;
    state: RunRulesState;
}>): Promise<ScheduledRulesRun> {
    const ruleRuns = await awaitedBlockingMap(scheduledRules, async (scheduledRule) => {
        return {
            ruleName: scheduledRule.rule.name,
            ...(await runRuleUntilStable({
                scheduledRule,
                state,
                runCount: 0,
            })),
        };
    });
    return {
        commits: ruleRuns.flatMap(({ruleName, commitShas}) => {
            return commitShas.map((commitSha) => {
                return {
                    ruleName,
                    commitSha,
                };
            });
        }),
        ruleNotes: ruleRuns.flatMap(({ruleName, notes}) => {
            return notes.length
                ? [
                      {
                          ruleName,
                          notes,
                      },
                  ]
                : [];
        }),
    };
}

function toCoreCommitLog({
    ruleName,
    commitSha,
}: Readonly<{ruleName: string; commitSha: string | undefined}>): CommitLog {
    return commitSha
        ? [
              {
                  ruleName,
                  commitSha,
              },
          ]
        : [];
}

function commitUnownedFilesStep({
    git,
    ownedFiles,
}: Readonly<{git: RepoGit; ownedFiles: ReadonlyArray<string> | undefined}>) {
    return ownedFiles
        ? toCoreCommitLog({
              ruleName: 'core/unowned-files',
              commitSha: commitUnownedFiles({
                  git,
                  ownedFiles,
              }),
          })
        : [];
}

/**
 * Undoes every commit the run made, then commits the files outside `ownedFiles` again, so a code
 * owner gets back only their own files. When none of the changes are in their files, that commit is
 * undone too and the whole diff is handed back.
 *
 * @returns The commits left standing.
 */
function undoFullStage({
    git,
    startSha,
    ownedFiles,
}: Readonly<{
    git: RepoGit;
    startSha: string;
    ownedFiles: ReadonlyArray<string> | undefined;
}>) {
    const resetArgs = [
        'reset',
        '--quiet',
        startSha,
    ];
    git.run(resetArgs);
    const ownerCommits = commitUnownedFilesStep({
        git,
        ownedFiles,
    });
    if (ownerCommits.length && !git.hasUncommittedChanges()) {
        git.run(resetArgs);
        return [];
    }
    return ownerCommits;
}

/**
 * Keeps only the last pass's notes: nothing commits in it, so every rule's notes there describe
 * what is left for review. Recursive, so its return type can't be inferred.
 */
async function runPassesUntilStable({
    passRules,
    state,
    passCount,
}: Readonly<{
    passRules: ReadonlyArray<ScheduledRule>;
    state: RunRulesState;
    passCount: number;
}>): Promise<ScheduledRulesRun> {
    const ownerCommits = commitUnownedFilesStep({
        git: state.context.git,
        ownedFiles: state.ownedFiles,
    });
    const passRun = await runScheduledRules({
        scheduledRules: passRules,
        state,
    });
    const passCommits = [
        ...ownerCommits,
        ...passRun.commits,
    ];
    if (!passCommits.length) {
        return passRun;
    } else if (passCount + 1 >= maxRepeatCount) {
        const ruleNames = removeDuplicates(passCommits.map((commit) => commit.ruleName));
        throw new ManualReviewError({
            message: `The rules were still committing after ${maxRepeatCount} passes over all of them. The last pass's commits came from: ${ruleNames.join(', ')}.`,
            reason: ManualReviewErrorReason.RuleFailed,
        });
    } else {
        const laterPasses = await runPassesUntilStable({
            passRules,
            state,
            passCount: passCount + 1,
        });
        return {
            commits: [
                ...passCommits,
                ...laterPasses.commits,
            ],
            ruleNotes: laterPasses.ruleNotes,
        };
    }
}

function groupCommitsByRule(commitLog: CommitLog) {
    return getObjectTypedEntries(groupArrayBy(commitLog, ({ruleName}) => ruleName)).map(
        ([
            ruleName,
            commits,
        ]) => {
            return {
                ruleName,
                commitShas: commits.map(({commitSha}) => commitSha),
            };
        },
    );
}

/**
 * Runs every rule over the working tree's uncommitted changes, committing away what the reviewer
 * doesn't need to read. Passes of the `WholeFiles`, `PartialFiles`, and `Cleanup` rules repeat
 * until one commits nothing, then the `Final` rules run once, then brand-new files are committed
 * empty. When `ownedFiles` is given, every pass starts by committing the files outside it. When the
 * rules leave nothing to review, their commits are undone.
 *
 * @category Internal
 * @throws ManualReviewError when the index isn't empty at the start, a rule throws or leaves
 *   changes staged without a `commitMessage`, or the rules never stop committing.
 */
export async function runRules({
    git,
    reviewBase,
    configPaths,
    ruleSets,
    alwaysReview,
    enabledOptInRules,
    ownedFiles,
}: Readonly<{
    git: RepoGit;
    reviewBase: string;
    /**
     * Config files kept somewhere other than the default paths, relative to the repo root or
     * absolute. No rule commits a config file away.
     */
    configPaths: ReadonlyArray<string>;
    ruleSets: ReadonlyArray<RuleSet>;
    alwaysReview: ReadonlyArray<string>;
    enabledOptInRules: ReadonlyArray<string>;
    /**
     * The reviewer's code-owned files, or `undefined` to show every file. When none of the changes
     * are in these files, every file is shown regardless.
     */
    ownedFiles: ReadonlyArray<string> | undefined;
}>): Promise<RunRulesResult> {
    if (git.hasStagedChanges()) {
        throw new ManualReviewError({
            message: 'The index has staged changes. Rules need an empty index to start from.',
            reason: ManualReviewErrorReason.Usage,
        });
    }

    const startSha = git.headSha();
    const excludePathspecs = toExcludePathspecs(alwaysReview);
    const state: RunRulesState = {
        context: {
            git,
            reviewBase,
            excludePathspecs,
        },
        ownedFiles,
    };
    const enabledRules = ruleSets
        .flatMap((ruleSet) => {
            return ruleSet.rules.map((rule) => {
                return {
                    rule,
                    setName: ruleSet.name,
                };
            });
        })
        .filter(({rule}) => !rule.isOptIn || enabledOptInRules.includes(rule.name));
    /** Grouped by phase, keeping `ruleSets` order within each phase. */
    const orderedRules = getEnumValues(RulePhase).flatMap((phase) => {
        return enabledRules.filter(({rule}) => rule.phase === phase);
    });

    const passesRun = await runPassesUntilStable({
        passRules: orderedRules.filter(({rule}) => isPhaseRepeated[rule.phase]),
        state,
        passCount: 0,
    });
    const finalRun = await runScheduledRules({
        scheduledRules: orderedRules.filter(({rule}) => !isPhaseRepeated[rule.phase]),
        state,
    });
    /**
     * The pull request's own configs can add rules and run commands, so whatever a rule committed
     * of them goes back up for review.
     */
    git.run([
        'reset',
        '--quiet',
        startSha,
        '--',
        ...defaultConfigPathspecs,
        ...toConfigPathspecs({
            repoDir: git.repoDir,
            configPaths,
        }),
    ]);
    const commitLog = [
        ...passesRun.commits,
        ...finalRun.commits,
        ...toCoreCommitLog({
            ruleName: 'core/configs',
            commitSha: commitStaged({
                git,
                message: 'Put the config files back up for review',
            }),
        }),
        ...toCoreCommitLog({
            ruleName: 'core/new-files-empty',
            commitSha: commitNewFilesEmpty({
                git,
                excludePathspecs,
            }),
        }),
    ];

    const isFullStageUndone = commitLog.length > 0 && !git.hasUncommittedChanges();

    return {
        ruleCommits: groupCommitsByRule(
            isFullStageUndone
                ? undoFullStage({
                      git,
                      startSha,
                      ownedFiles,
                  })
                : commitLog,
        ),
        isFullStageUndone,
        ruleNotes: isFullStageUndone
            ? []
            : [
                  ...passesRun.ruleNotes,
                  ...finalRun.ruleNotes,
              ],
    };
}
