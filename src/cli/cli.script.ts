#!/usr/bin/env node

/** The `manual-review` bin: runs the CLI and turns its failure into a message and an exit code. */

import {assertWrap, check} from '@augment-vir/assert';
import {type AbstractConstructor, log} from '@augment-vir/common';
import {InvalidArgError} from 'cli-vir';
import {ForgeAuthError} from 'forge-adapter';
import {
    ManualReviewError,
    ManualReviewErrorReason,
    manualReviewExitCodes,
} from '../errors/manual-review.error.js';
import {runManualReviewCli} from './cli.js';

/**
 * Makes an exit code finder that answers only for errors of `errorClass`, so the table below
 * declares each known error once.
 */
function createExitCodeFinder<SpecificError extends Error>(
    errorClass: AbstractConstructor<SpecificError>,
    getExitCode: (error: SpecificError) => number,
) {
    return (error: unknown) => {
        return error instanceof errorClass ? getExitCode(error) : undefined;
    };
}

/** Errors whose message says everything, mapped to the exit code they end the run with. */
const exitCodeFinders = [
    createExitCodeFinder(ManualReviewError, (error) => manualReviewExitCodes[error.reason]),
    createExitCodeFinder(
        InvalidArgError,
        () => manualReviewExitCodes[ManualReviewErrorReason.Usage],
    ),
    createExitCodeFinder(ForgeAuthError, () => 1),
];

try {
    await runManualReviewCli({
        rawArgs: process.argv,
        importMeta: import.meta,
    });
    process.exit(0);
} catch (error) {
    const knownExitCode = exitCodeFinders
        .map((findExitCode) => findExitCode(error))
        .find(check.isDefined);
    if (knownExitCode != undefined) {
        log.error(assertWrap.instanceOf(error, Error).message);
        process.exit(knownExitCode);
    }
    /* c8 ignore start: only Ctrl+C at a prompt gets here, and prompts need a terminal. */
    if (error instanceof Error && error.name === 'ExitPromptError') {
        /** Ctrl+C at an `@inquirer/prompts` prompt. */
        process.exit(130);
    }
    /* c8 ignore stop */
    log.error(error);
    process.exit(1);
}
