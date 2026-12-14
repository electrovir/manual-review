import {type SelectFrom} from '@augment-vir/common';
import {type TestRepo} from '../../git/test-repo.mock.js';

/**
 * Whether the diff line is an added or removed line, as opposed to a header or a context line.
 *
 * @category Internal
 */
export function isChangedLine(line: string) {
    return /^[+-][^+-]/.test(line);
}

/**
 * The `+` and `-` lines of a diff.
 *
 * @category Internal
 */
export function toChangedLines(diff: string) {
    return diff.split('\n').filter(isChangedLine);
}

/**
 * The `+` and `-` lines of what a rule left staged and of what it left unstaged.
 *
 * @category Internal
 */
export function readStagedDiff(repo: SelectFrom<TestRepo, {git: true}>) {
    const diffArgs = [
        'diff',
        '-U0',
        '--no-color',
        '--no-ext-diff',
    ];
    return {
        staged: toChangedLines(
            repo.git.run([
                ...diffArgs,
                '--cached',
            ]),
        ),
        unstaged: toChangedLines(repo.git.run(diffArgs)),
    };
}
