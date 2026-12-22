import {check} from '@augment-vir/assert';
import {getEnumValues, log, type SelectFrom} from '@augment-vir/common';
import {confirm, select} from '@inquirer/prompts';
import {FlagRequirement, parseArgs, type ArgDefinitions, type ParsedArgs} from 'cli-vir';
import {ReviewVerdict} from 'forge-adapter';
import {dirname, join, relative, resolve} from 'node:path';
import {initRulesConfig} from '../config/init-rules-config.js';
import {findCheckoutConfigPath, initConfigBaseName} from '../config/read-raw-configs.js';
import {ManualReviewError, ManualReviewErrorReason} from '../errors/manual-review.error.js';
import {openRepoRoot} from '../git/repo-git.js';
import {ManualReview} from '../manual-review.js';
import {type SubmitReviewOptions} from '../review-actions/submit-review.js';
import {loadInitConfig, type ManualReviewOptions} from '../session/load-session.js';
import {
    formatDiscarded,
    formatReviewState,
    formatStartResult,
    formatSubmission,
    formatSubmitResult,
    type CliOutput,
} from './format-results.js';

/**
 * Every `manual-review` CLI command.
 *
 * @category Internal
 */
export enum ManualReviewCommand {
    Start = 'start',
    Here = 'here',
    Approve = 'approve',
    RequestChanges = 'request-changes',
    Comment = 'comment',
    Next = 'next',
    Reset = 'reset',
    Abort = 'abort',
    State = 'state',
    Init = 'init',
}

const commandDescriptions: Readonly<Record<ManualReviewCommand, string>> = {
    [ManualReviewCommand.Start]:
        'start [pr-url]: review a pull request from any folder, or the next one waiting on you, in its own review copy.',
    [ManualReviewCommand.Here]: "here: start for the checked-out branch's pull request.",
    [ManualReviewCommand.Approve]: 'approve [summary]: post your review comments and approve.',
    [ManualReviewCommand.RequestChanges]:
        'request-changes [summary]: post your review comments and request changes.',
    [ManualReviewCommand.Comment]:
        'comment [summary]: post your review comments without a verdict.',
    [ManualReviewCommand.Next]:
        'next <verdict> [summary]: post this review, then start the next one waiting on you.',
    [ManualReviewCommand.Reset]: 'reset: start the checked-out review over from scratch.',
    [ManualReviewCommand.Abort]: 'abort: walk away from the checked-out review.',
    [ManualReviewCommand.State]: 'state: show where the checked-out review stands.',
    [ManualReviewCommand.Init]:
        'init: write a starter rules config, to configs/manual-review.config.ts or the --rules-config path.',
};

const cliArgDefinitions = {
    command: {
        position: 0,
        type: ManualReviewCommand,
        description: `What to do. Prompted for when left out.\n${getEnumValues(ManualReviewCommand)
            .map((command) => commandDescriptions[command])
            .join('\n')}`,
    },
    inputs: {
        position: {
            rest: true,
        },
        description:
            "The command's arguments: a pull request URL (or its number in this repo), a verdict, or a summary.",
    },
    yes: {
        flag: {
            aliases: ['y'],
            valueRequirement: FlagRequirement.Blocked,
        },
        description: 'Go ahead without asking first.',
    },
    fresh: {
        flag: {
            valueRequirement: FlagRequirement.Blocked,
        },
        description:
            'For start and here: rebuild an existing review branch, discarding what you already read.',
    },
    allFiles: {
        flag: {
            valueRequirement: FlagRequirement.Blocked,
        },
        description: "For start and here: show files you don't own too.",
    },
    allowStrayEdits: {
        flag: {
            valueRequirement: FlagRequirement.Blocked,
        },
        description:
            "For verdicts: post even though the code has edits that aren't review comments.",
    },
    rulesConfig: {
        flag: {
            valueRequirement: FlagRequirement.Required,
        },
        description:
            "The rules config file to use instead of looking for one. A relative path is looked up in the review's checkout.",
    },
    initConfig: {
        flag: {
            valueRequirement: FlagRequirement.Required,
        },
        description:
            "The JSON init config file to use instead of looking for manual-review-init.config.json. A relative path is looked up in the review's checkout.",
    },
    copiesDir: {
        flag: {
            valueRequirement: FlagRequirement.Required,
        },
        description:
            "The folder review copies are kept in, instead of your user config's reviewCopiesDir. Outside a copy, commands only find its review when given the folder it was made in.",
    },
} as const satisfies ArgDefinitions;

type CommandContext = {
    manualReview: ManualReview;
    inputs: ReadonlyArray<string>;
    flags: Readonly<
        SelectFrom<
            ParsedArgs<typeof cliArgDefinitions>,
            {yes: true; fresh: true; allFiles: true; allowStrayEdits: true}
        >
    >;
    /** Any directory in the repo the CLI runs in, for `init`, which needs no config or forge. */
    repoDir: string;
    /** The config paths given with `--rules-config` and `--init-config`. */
    rulesConfigPath: string | undefined;
    initConfigPath: string | undefined;
};

/** Thrown when the reviewer declines a confirmation, to end the command without an error. */
/* c8 ignore start: only a declined confirmation constructs this, and asking needs a terminal. */
class DeclinedError extends Error {
    public override readonly name = 'DeclinedError';
}
/* c8 ignore stop */

function isInteractive() {
    return [
        process.stdin,
        process.stdout,
    ].every((stream) => stream.isTTY);
}

/** How many positional inputs each command takes. The verdict commands take a summary of any length. */
const maxInputCounts: Readonly<Record<ManualReviewCommand, number>> = {
    [ManualReviewCommand.Start]: 1,
    [ManualReviewCommand.Here]: 0,
    [ManualReviewCommand.Approve]: Infinity,
    [ManualReviewCommand.RequestChanges]: Infinity,
    [ManualReviewCommand.Comment]: Infinity,
    [ManualReviewCommand.Next]: Infinity,
    [ManualReviewCommand.Reset]: 0,
    [ManualReviewCommand.Abort]: 0,
    [ManualReviewCommand.State]: 0,
    [ManualReviewCommand.Init]: 0,
};

/** Shows `summary` and asks to go ahead, unless `-y` was passed. Throws when declined. */
async function confirmStep({
    flags,
    summary,
    question,
    isDefaultYes,
}: Readonly<{
    flags: CommandContext['flags'];
    summary: string;
    question: string;
    isDefaultYes: boolean;
}>) {
    if (flags.yes) {
        return;
    } else if (!isInteractive()) {
        throw new ManualReviewError({
            message: `${summary}\n${question} There's no terminal to ask in, so pass -y to go ahead.`,
            reason: ManualReviewErrorReason.Usage,
        });
    }
    /* c8 ignore start: asking needs a terminal. */
    log.info(summary);
    if (
        !(await confirm({
            message: question,
            default: isDefaultYes,
        }))
    ) {
        throw new DeclinedError('Cancelled.');
    }
    /* c8 ignore stop */
}

/** Previews the review, asks to post it, and posts it. */
async function submitWithConfirm({
    manualReview,
    flags,
    verdict,
    summaryWords,
}: Readonly<
    SelectFrom<CommandContext, {manualReview: true; flags: true}> & {
        verdict: ReviewVerdict;
        summaryWords: ReadonlyArray<string>;
    }
>) {
    const options: SubmitReviewOptions = {
        verdict,
        body: summaryWords.join(' ') || undefined,
        allowStrayEdits: flags.allowStrayEdits,
    };
    const submission = await manualReview.previewSubmission(options);
    await confirmStep({
        flags,
        summary: formatSubmission(submission),
        question: 'Post this review?',
        isDefaultYes: true,
    });
    return {
        submission,
        result: await manualReview.submit({
            ...options,
            previewed: submission,
        }),
    };
}

function createVerdictCommand(verdict: ReviewVerdict) {
    return async ({manualReview, flags, inputs}: Readonly<CommandContext>) => {
        const submitted = await submitWithConfirm({
            manualReview,
            flags,
            verdict,
            summaryWords: inputs,
        });
        return {
            success: formatSubmitResult(submitted.result),
            warnings: [],
        };
    };
}

/** Shows the checked-out review and asks before `reset` or `abort` throws its progress away. */
async function confirmDiscard({
    manualReview,
    flags,
    question,
}: Readonly<SelectFrom<CommandContext, {manualReview: true; flags: true}> & {question: string}>) {
    const state = await manualReview.getState();
    if (!state) {
        throw new ManualReviewError({
            message: 'No review is checked out here, so there is nothing to throw away.',
            reason: ManualReviewErrorReason.NotReviewBranch,
        });
    }
    await confirmStep({
        flags,
        summary: formatReviewState(state),
        question,
        isDefaultYes: false,
    });
}

const commandRunners: Readonly<
    Record<ManualReviewCommand, (context: Readonly<CommandContext>) => Promise<Readonly<CliOutput>>>
> = {
    async [ManualReviewCommand.Start]({manualReview, flags, inputs}) {
        const options = {
            isFresh: flags.fresh,
            includeAllFiles: flags.allFiles,
        };
        return formatStartResult(
            check.isString(inputs[0])
                ? await manualReview.start({
                      ...options,
                      pr: inputs[0],
                  })
                : await manualReview.startNext(options),
        );
    },
    async [ManualReviewCommand.Here]({manualReview, flags}) {
        return formatStartResult(
            await manualReview.startHere({
                isFresh: flags.fresh,
                includeAllFiles: flags.allFiles,
            }),
        );
    },
    [ManualReviewCommand.Approve]: createVerdictCommand(ReviewVerdict.Approve),
    [ManualReviewCommand.RequestChanges]: createVerdictCommand(ReviewVerdict.RequestChanges),
    [ManualReviewCommand.Comment]: createVerdictCommand(ReviewVerdict.Comment),
    async [ManualReviewCommand.Next]({manualReview, flags, inputs}) {
        const [
            verdict,
            ...summaryWords
        ] = inputs;
        if (!check.isEnumValue(verdict, ReviewVerdict)) {
            throw new ManualReviewError({
                message: `next needs a verdict first, one of: ${getEnumValues(ReviewVerdict).join(', ')}.`,
                reason: ManualReviewErrorReason.InvalidVerdict,
            });
        }
        const submitted = await submitWithConfirm({
            manualReview,
            flags,
            verdict,
            summaryWords,
        });
        /** Printed before starting, so a failed start never hides that the review posted. */
        log.success(formatSubmitResult(submitted.result));
        return formatStartResult(
            await manualReview.startNext({
                skipPullRequestNumber: submitted.submission.pullRequestNumber,
                isFresh: flags.fresh,
                includeAllFiles: flags.allFiles,
            }),
        );
    },
    async [ManualReviewCommand.Reset]({manualReview, flags}) {
        await confirmDiscard({
            manualReview,
            flags,
            question: 'Throw away what you read and start this review over?',
        });
        const result = await manualReview.reset();
        const started = formatStartResult(result);
        return {
            ...started,
            success: [
                formatDiscarded(result.discarded),
                started.success,
            ].join('\n'),
        };
    },
    async [ManualReviewCommand.Abort]({manualReview, flags}) {
        await confirmDiscard({
            manualReview,
            flags,
            question:
                'Walk away from this review, throwing away what you read and any uncommitted or untracked changes in it?',
        });
        const result = await manualReview.abort();
        return {
            warnings: [],
            success: [
                formatDiscarded(result),
                result.removedCopyPath
                    ? `Removed the review copy ${result.removedCopyPath}.`
                    : result.checkedOutBranch
                      ? `Checked out ${result.checkedOutBranch}.`
                      : 'HEAD is detached.',
            ].join('\n'),
        };
    },
    async [ManualReviewCommand.State]({manualReview}) {
        return {
            success: formatReviewState(await manualReview.getState()),
            warnings: [],
        };
    },
    async [ManualReviewCommand.Init]({repoDir, rulesConfigPath, initConfigPath}) {
        const rootDir = openRepoRoot(repoDir).repoDir;
        const usedInitConfigPath = resolve(
            rootDir,
            initConfigPath ||
                (await findCheckoutConfigPath({
                    repoDir: rootDir,
                    baseName: initConfigBaseName,
                })) ||
                join('configs', `${initConfigBaseName}.json`),
        );
        const writtenPath = await initRulesConfig({
            repoDir: rootDir,
            rulesConfigPath:
                rulesConfigPath ||
                (
                    await loadInitConfig({
                        repoDir: rootDir,
                        initConfigPath: usedInitConfigPath,
                        isMissingAllowed: true,
                    })
                ).rulesConfigPath,
        });
        return {
            success: [
                `Wrote ${writtenPath}. It imports manual-review, so add manual-review as a dev dependency.`,
                `In ${usedInitConfigPath}, set setupCommand to a command that installs it.`,
                ...(rulesConfigPath
                    ? [
                          `Also set rulesConfigPath to '${relative(dirname(usedInitConfigPath), writtenPath)}' there, so reviews find this config.`,
                      ]
                    : []),
            ].join('\n'),
            warnings: [],
        };
    },
};

/* c8 ignore next 11: asking needs a terminal. */
async function promptForVerdict() {
    return await select({
        message: 'Post with which verdict?',
        choices: getEnumValues(ReviewVerdict).map((verdict) => {
            return {
                name: verdict,
                value: verdict,
            };
        }),
    });
}

async function promptForCommand() {
    if (!isInteractive()) {
        throw new ManualReviewError({
            message: `Give a command, one of: ${getEnumValues(ManualReviewCommand).join(', ')}.`,
            reason: ManualReviewErrorReason.Usage,
        });
    }
    /* c8 ignore next 9: asking needs a terminal. */
    return await select({
        message: 'What do you want to do?',
        choices: getEnumValues(ManualReviewCommand).map((command) => {
            return {
                name: commandDescriptions[command],
                value: command,
            };
        }),
    });
}

/**
 * Runs the `manual-review` CLI: parses `rawArgs`, prompts for anything left out, runs the command
 * through {@link ManualReview}, and prints its result. Throws instead of exiting.
 *
 * @category Internal
 */
export async function runManualReviewCli({
    rawArgs,
    importMeta,
    options = {},
}: Readonly<{
    rawArgs: ReadonlyArray<string>;
    /** The entry script's `import.meta`, so its path can be stripped from `rawArgs`. */
    importMeta: Readonly<SelectFrom<ImportMeta, {filename: true}>>;
    /**
     * Passed to {@link ManualReview}. `--rules-config` overrides `rulesConfigPath`, `--init-config`
     * overrides `initConfigPath`, and `--copies-dir` overrides `reviewCopiesDir`.
     */
    options?: Readonly<ManualReviewOptions> | undefined;
}>) {
    const args = parseArgs(rawArgs, cliArgDefinitions, {
        binName: 'manual-review',
        packageJsonPath: resolve(import.meta.dirname, '..', '..', 'package.json'),
        importMeta,
        commandDescription:
            'Hand-review a pull request locally: commit away the changes you do not need to read, then post the comments you type into the code as a review.',
    });
    const command = args.command || (await promptForCommand());
    /* c8 ignore next 5: the verdict is only prompted for after prompting for the command. */
    const inputs =
        !args.command && command === ManualReviewCommand.Next
            ? [
                  await promptForVerdict(),
              ]
            : args.inputs;
    if (inputs.length > maxInputCounts[command]) {
        throw new ManualReviewError({
            message: `Too many arguments for ${command}: ${inputs.join(' ')}`,
            reason: ManualReviewErrorReason.Usage,
        });
    }
    const repoDir = options.repoDir || process.cwd();
    const rulesConfigPath = args.rulesConfig || options.rulesConfigPath;
    const initConfigPath = args.initConfig || options.initConfigPath;
    const output = await commandRunners[command]({
        manualReview: new ManualReview({
            ...options,
            repoDir,
            rulesConfigPath,
            initConfigPath,
            reviewCopiesDir: args.copiesDir
                ? resolve(repoDir, args.copiesDir)
                : options.reviewCopiesDir,
        }),
        inputs,
        flags: args,
        repoDir,
        rulesConfigPath,
        initConfigPath,
    }).catch((error: unknown) => {
        /* c8 ignore next 6: only a declined confirmation throws this. */
        if (error instanceof DeclinedError) {
            return {
                success: error.message,
                warnings: [],
            };
        }
        throw error;
    });
    log.success(output.success);
    if (output.warnings.length) {
        log.warning(output.warnings.join('\n'));
    }
}
