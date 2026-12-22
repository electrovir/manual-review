import {type SelectFrom} from '@augment-vir/common';
import {type MarkerLocation} from '../markers/unposted-markers.js';
import {type findCheckedOutReviewState} from '../review-actions/find-checked-out-review-state.js';
import {type readReviewProgress} from '../review-actions/review-progress.js';
import {type StartReviewResult} from '../review-actions/start-review.js';
import {type submitReview} from '../review-actions/submit-review.js';
import {type ReviewSubmission} from '../review-posting/build-review-submission.js';

function indent(lines: ReadonlyArray<string>) {
    return lines.map((line) => `    ${line}`);
}

function formatMarkers(markers: ReadonlyArray<Readonly<MarkerLocation>>) {
    return markers.map((marker) => `${marker.path}:${marker.line}`);
}

function formatUnknownMarkers(areMarkerTriggersUnknown: boolean) {
    return areMarkerTriggersUnknown
        ? [
              "There is no record of this review's comment markers, so only comments that use the default ones are found.",
          ]
        : [];
}

type RulesRun = SelectFrom<
    StartReviewResult,
    {
        ruleCommits: true;
        isFullStageUndone: true;
        codeOwnership: true;
    }
>;

/** An undone full stage keeps only the commit of files owned by others, when it keeps any. */
function isWholeDiffUnstaged({ruleCommits, isFullStageUndone}: Readonly<RulesRun>) {
    return isFullStageUndone && !ruleCommits.length;
}

function formatRuleCommits(rulesRun: Readonly<RulesRun>) {
    if (isWholeDiffUnstaged(rulesRun)) {
        return [
            rulesRun.codeOwnership
                ? 'Nothing was left to review in the files you own, so the staging was undone and the whole diff is unstaged.'
                : 'Every change was mechanical, so the staging was undone and the whole diff is unstaged.',
        ];
    } else if (rulesRun.isFullStageUndone) {
        return [
            'Every change in the files you own was mechanical, so their staging was undone and they are fully unstaged.',
        ];
    } else {
        return rulesRun.ruleCommits.length
            ? [
                  'Committed away:',
                  ...indent(
                      rulesRun.ruleCommits.map((ruleCommit) => {
                          return `${ruleCommit.ruleName} (${ruleCommit.commitShas.length})`;
                      }),
                  ),
              ]
            : ['No rule committed anything.'];
    }
}

/**
 * What a CLI command prints: `success` normally, then each of `warnings` as a warning.
 *
 * @category Internal
 */
export type CliOutput = {
    success: string;
    warnings: string[];
};

/**
 * The CLI output for `start`, `here`, and `reset`. A failed lookup of earlier reviews is a warning,
 * since the review itself is set up.
 *
 * @category Internal
 */
export function formatStartResult(result: Readonly<StartReviewResult>): CliOutput {
    const success = [
        `Reviewing #${result.pullRequest.number} ${result.pullRequest.url} on ${result.reviewBranch}.`,
        ...(result.copyPath
            ? [
                  `Review copy: ${result.copyPath}`,
              ]
            : []),
        ...(result.branchSetup.stashMessage
            ? [
                  `Stashed this checkout's uncommitted changes as '${result.branchSetup.stashMessage}'.`,
              ]
            : []),
        ...(result.branchSetup.conflictedFiles.length
            ? [
                  'A rebase conflict put these files fully back up for review:',
                  ...indent(result.branchSetup.conflictedFiles),
              ]
            : []),
        ...formatRuleCommits(result),
        ...(result.ruleNotes.length
            ? [
                  'Rules left these for review:',
                  ...result.ruleNotes.flatMap((ruleNotes) => {
                      return [
                          ...indent([ruleNotes.ruleName]),
                          ...indent(indent(ruleNotes.notes)),
                      ];
                  }),
              ]
            : []),
        ...(result.codeOwnership?.hiddenFileCount && !isWholeDiffUnstaged(result)
            ? [
                  `Hid ${result.codeOwnership.hiddenFileCount} file(s) you don't own. Pass --all-files to see them.`,
              ]
            : []),
        ...(result.previousChangeRequests.reviewUrls?.length
            ? [
                  'You requested changes before:',
                  ...indent(result.previousChangeRequests.reviewUrls),
              ]
            : []),
    ].join('\n');
    return {
        success,
        warnings: [
            ...(result.previousChangeRequests.lookupError
                ? [
                      `Couldn't look up your earlier reviews: ${result.previousChangeRequests.lookupError}`,
                  ]
                : []),
        ],
    };
}

/**
 * The review a verdict command is about to post, shown before asking to post it.
 *
 * @category Internal
 */
export function formatSubmission(submission: Readonly<ReviewSubmission>) {
    const comments = [
        ...submission.comments,
        ...submission.issueComments,
    ];
    return [
        `Review of #${submission.pullRequestNumber}: ${submission.verdict}`,
        ...(submission.body
            ? [
                  ...indent(submission.body.split('\n')),
              ]
            : []),
        ...(submission.isHeadMoved
            ? [
                  "Commits pushed since you started, which you haven't read:",
                  ...indent(submission.unreadCommits),
              ]
            : []),
        ...(comments.length
            ? comments.flatMap((comment) => {
                  return [
                      comment.origin.line == undefined
                          ? comment.origin.path
                          : `${comment.origin.path}:${comment.origin.line}`,
                      ...indent(comment.body.split('\n')),
                  ];
              })
            : ['No comments.']),
    ].join('\n');
}

/**
 * The CLI output for a posted review.
 *
 * @category Internal
 */
export function formatSubmitResult(result: Readonly<Awaited<ReturnType<typeof submitReview>>>) {
    return [
        `Posted ${result.postedReview.url}`,
        result.reviewCommit
            ? `Committed what you read as ${result.reviewCommit}.`
            : 'Nothing was left to commit.',
        ...result.removedCopies.map((copy) => `Removed the review copy for merged ${copy.prUrl}.`),
    ].join('\n');
}

/**
 * The CLI output for `state`, also shown before `reset` and `abort` ask to go ahead.
 *
 * @category Internal
 */
export function formatReviewState(
    state: Readonly<Awaited<ReturnType<typeof findCheckedOutReviewState>>>,
) {
    if (!state) {
        return 'No review is checked out.';
    }
    return [
        state.pullRequest
            ? `Reviewing #${state.pullRequest.number} ${state.pullRequest.url} on ${state.reviewBranch}.`
            : `Reviewing '${state.headBranch}' on ${state.reviewBranch}, which no longer has a pull request.`,
        ...(state.copyPath
            ? [
                  `Review copy: ${state.copyPath}`,
              ]
            : []),
        `${state.unreviewedFiles.length} file(s) left to read.`,
        ...formatUnknownMarkers(state.areMarkerTriggersUnknown),
        ...(state.unpostedMarkers.length
            ? [
                  'Unposted review comments:',
                  ...indent(formatMarkers(state.unpostedMarkers)),
              ]
            : []),
    ].join('\n');
}

/**
 * What `reset` or `abort` threw away.
 *
 * @category Internal
 */
export function formatDiscarded(
    discarded: Readonly<Awaited<ReturnType<typeof readReviewProgress>>>,
) {
    return [
        `Discarded ${discarded.commits.length} reviewed commit(s).`,
        ...formatUnknownMarkers(discarded.areMarkerTriggersUnknown),
        ...(discarded.unpostedMarkers.length
            ? [
                  'Discarded unposted review comments:',
                  ...indent(formatMarkers(discarded.unpostedMarkers)),
              ]
            : []),
    ].join('\n');
}
