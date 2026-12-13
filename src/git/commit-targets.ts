import ts from 'typescript';
import {type FileState} from './file-state.js';
import {type RepoGit} from './repo-git.js';

/**
 * A file's rebuilt index version, from `buildTarget`.
 *
 * @category Internal
 */
export type CommitTarget = {
    state: Readonly<FileState>;
    target: ReadonlyArray<string>;
};

function hasSyntaxError({code, path}: Readonly<{code: string; path: string}>) {
    const result = ts.transpileModule(code, {
        fileName: path,
        reportDiagnostics: true,
        compilerOptions: {
            noEmit: true,
        },
    });
    return !!result.diagnostics?.length;
}

/**
 * TypeScript files whose rebuilt version doesn't parse although the PR's version does. A rebuild is
 * pieced together from the base and the PR, so a mistake there can produce code neither side
 * wrote.
 */
function findUnparseableTargets(targets: ReadonlyArray<CommitTarget>) {
    return targets
        .filter(({state}) => /\.[mc]?tsx?$/.test(state.path))
        .filter(({state, target}) => {
            return (
                hasSyntaxError({
                    code: target.join(''),
                    path: state.path,
                }) &&
                !hasSyntaxError({
                    code: state.newLines.join(''),
                    path: state.path,
                })
            );
        })
        .map(({state}) => state.path);
}

function stashTrackedChanges(git: RepoGit, tag: string) {
    git.run([
        'stash',
        'push',
        '--quiet',
        '-m',
        tag,
    ]);
    return git
        .run([
            'stash',
            'list',
            '--format=%H %gs',
        ])
        .split('\n')
        .find((line) => line.endsWith(tag))
        ?.split(' ')[0];
}

/**
 * The stash commit's tree is the exact working tree from before the commit. So hard-reset onto it
 * (working tree restored), soft-reset back to the new commit (HEAD restored, working tree kept),
 * unstage everything, and drop the stash. A three-way `stash pop` would conflict with the commit.
 */
function restoreStash({
    git,
    stashSha,
    commitSha,
}: Readonly<{git: RepoGit; stashSha: string; commitSha: string}>) {
    git.run([
        'reset',
        '--quiet',
        '--hard',
        stashSha,
    ]);
    git.run([
        'reset',
        '--quiet',
        '--soft',
        commitSha,
    ]);
    git.run([
        'reset',
        '--quiet',
    ]);
    const stashRef = git
        .run([
            'stash',
            'list',
            '--format=%H %gd',
        ])
        .split('\n')
        .find((line) => line.startsWith(stashSha))
        ?.split(' ')[1];
    if (stashRef) {
        git.run([
            'stash',
            'drop',
            '--quiet',
            stashRef,
        ]);
    }
}

/**
 * Commits rebuilt file versions as one commit and leaves the working tree exactly as it was. A
 * TypeScript file whose rebuilt version doesn't parse (while the PR's does) is left out.
 *
 * @category Internal
 * @returns The new commit's hash and the paths left out, or no hash when nothing was committed.
 */
export function commitTargets({
    git,
    targets,
    message,
}: Readonly<{
    git: RepoGit;
    targets: ReadonlyArray<CommitTarget>;
    message: string;
}>) {
    const unparseablePaths = findUnparseableTargets(targets);
    const applicable = targets.filter(({state}) => !unparseablePaths.includes(state.path));
    if (!applicable.length) {
        return {
            commitSha: undefined,
            unparseablePaths,
        };
    }

    const untrackedSnapshots = applicable
        .filter(({state}) => state.blobHash == undefined)
        .map(({state}) => {
            return {
                path: state.path,
                contents: state.newLines.join(''),
            };
        });

    const stashSha = stashTrackedChanges(
        git,
        `manual-review commit-targets ${process.pid} ${Date.now()}`,
    );
    try {
        applicable.forEach(({state, target}) => {
            git.writeFile({
                path: state.path,
                contents: target.join(''),
            });
        });
        git.run([
            'add',
            '--',
            ...applicable.map(({state}) => state.path),
        ]);
        git.run([
            'commit',
            '--quiet',
            '--no-verify',
            '-m',
            message,
        ]);
        return {
            commitSha: git.headSha(),
            unparseablePaths,
        };
    } finally {
        if (stashSha) {
            restoreStash({
                git,
                stashSha,
                commitSha: git.headSha(),
            });
        } else {
            /** Nothing tracked was stashed; only clear whatever a failed commit left staged. */
            git.run([
                'reset',
                '--quiet',
            ]);
        }
        untrackedSnapshots.forEach(({path, contents}) => {
            git.writeFile({
                path,
                contents,
            });
        });
    }
}
