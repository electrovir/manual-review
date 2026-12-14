// cspell:word cacheinfo
import {removeDuplicates, type SelectFrom} from '@augment-vir/common';
import {findIndexEntry} from '../git/file-state.js';
import {type RepoGit} from '../git/repo-git.js';
import {type ReviewMessage} from './collect-messages.js';

/**
 * What becomes of one line of a review marker: dropped outright, or cut back to the code the marker
 * was typed after.
 *
 * @category Internal
 */
export type MarkerLineEdit = {
    path: string;
    /** 1-based line of the working tree. */
    line: number;
    text: string;
    replacement: string | undefined;
};

/**
 * Every line of every marker, as the edit that removes it.
 *
 * @category Internal
 */
export function createMarkerLineEdits(
    messages: ReadonlyArray<
        Readonly<
            SelectFrom<ReviewMessage, {path: true; startLine: true; codeBefore: true; lines: true}>
        >
    >,
) {
    return messages.flatMap((message) => {
        return message.lines.map((line) => {
            return {
                path: message.path,
                line: line.lineNumber,
                text: line.text,
                replacement:
                    line.lineNumber === message.startLine && message.codeBefore
                        ? message.codeBefore
                        : undefined,
            };
        });
    });
}

/**
 * Takes the marker lines out of the index too. A hunk the reviewer staged while reading can carry
 * his marker along, and the index is committed right after posting, so a marker left staged would
 * land in that commit and come back as a phantom pull request change. Matching is by line text, not
 * line number, since the staged copy of the file is a different snapshot from the working tree.
 */
function deleteStagedMarkerLines({
    git,
    path,
    edits,
}: Readonly<{
    git: RepoGit;
    path: string;
    edits: ReadonlyArray<Readonly<MarkerLineEdit>>;
}>) {
    const entry = findIndexEntry(git, path);
    if (!entry) {
        return;
    }

    const staged = git
        .run([
            'cat-file',
            'blob',
            entry.blobHash,
        ])
        .split('\n');
    /** Each marker line is edited once, so an identical ordinary line elsewhere in the file stays. */
    const {kept} = staged.reduce<{
        kept: string[];
        unmatched: ReadonlyArray<Readonly<MarkerLineEdit>>;
    }>(
        (accumulator, line) => {
            const index = accumulator.unmatched.findIndex((edit) => edit.text === line);
            const replacement = accumulator.unmatched[index]?.replacement;
            return index === -1
                ? {
                      ...accumulator,
                      kept: [
                          ...accumulator.kept,
                          line,
                      ],
                  }
                : {
                      kept:
                          replacement == undefined
                              ? accumulator.kept
                              : [
                                    ...accumulator.kept,
                                    replacement,
                                ],
                      unmatched: accumulator.unmatched.toSpliced(index, 1),
                  };
        },
        {
            kept: [],
            unmatched: edits,
        },
    );
    if (kept.join('\n') === staged.join('\n')) {
        return;
    }

    const blobHash = git.writeBlob(kept.join('\n'));
    git.run([
        'update-index',
        '--cacheinfo',
        `${entry.mode},${blobHash},${path}`,
    ]);
}

/**
 * Removes the posted markers from the working tree and from the index, leaving the code a trailing
 * marker was typed after.
 *
 * @category Internal
 */
export function deleteMarkerLines({
    git,
    submission,
}: Readonly<{
    git: RepoGit;
    submission: Readonly<{markerLineEdits: ReadonlyArray<Readonly<MarkerLineEdit>>}>;
}>) {
    removeDuplicates(submission.markerLineEdits.map((edit) => edit.path)).forEach((path) => {
        const edits = submission.markerLineEdits.filter((edit) => edit.path === path);
        const content = git.readFile(path);

        if (content != undefined) {
            git.writeFile({
                path,
                contents: content
                    .split('\n')
                    .flatMap((text, index) => {
                        const edit = edits.find((candidate) => {
                            return candidate.line === index + 1 && candidate.text === text;
                        });
                        return edit
                            ? edit.replacement == undefined
                                ? []
                                : [edit.replacement]
                            : [text];
                    })
                    .join('\n'),
            });
        }
        deleteStagedMarkerLines({
            git,
            path,
            edits,
        });
    });
}
