// cspell:words gpgsign

import {
    getObjectTypedEntries,
    getObjectTypedKeys,
    typedObjectFromEntries,
    type MaybePromise,
} from '@augment-vir/common';
import {mkdirSync, mkdtempSync, rmSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RepoGit} from './repo-git.js';

/**
 * A throwaway git repo in the OS temp dir, for tests.
 *
 * @category Internal
 */
export type TestRepo = ReturnType<typeof createTestRepo>;

function splitOutputLines(output: string) {
    return output.split('\n').filter(Boolean);
}

/**
 * Creates an empty repo on branch `dev` whose own config sets the commit identity and turns off
 * signing and hooks, so tests don't depend on the git config of whoever runs them. Call `cleanup`
 * when done.
 *
 * @category Internal
 */
export function createTestRepo() {
    const git = new RepoGit(mkdtempSync(join(tmpdir(), 'manual-review-test-')));
    git.run([
        'init',
        '--quiet',
        '--initial-branch=dev',
    ]);
    getObjectTypedEntries({
        'user.name': 'Test',
        'user.email': 'test@example.com',
        'commit.gpgsign': 'false',
        'tag.gpgsign': 'false',
        'core.hooksPath': '/dev/null',
        'core.autocrlf': 'false',
    }).forEach(
        ([
            key,
            value,
        ]) => {
            git.run([
                'config',
                key,
                value,
            ]);
        },
    );

    return {
        git,
        dir: git.repoDir,
        /** Writes each file, keyed by repo-relative path. */
        write(files: Readonly<Record<string, string>>) {
            getObjectTypedEntries(files).forEach(
                ([
                    path,
                    contents,
                ]) => {
                    git.writeFile({
                        path,
                        contents,
                    });
                },
            );
        },
        remove(paths: ReadonlyArray<string>) {
            paths.forEach((path) => {
                rmSync(git.resolvePath(path), {
                    force: true,
                });
            });
        },
        /** Commits every change, tracked or not, and returns the new commit's hash. */
        commitAll(message: string) {
            git.run([
                'add',
                '--all',
            ]);
            git.run([
                'commit',
                '--quiet',
                '--allow-empty',
                '-m',
                message,
            ]);
            return git.headSha();
        },
        read(path: string) {
            return git.readFile(path);
        },
        /** Commit subjects, newest first. */
        log() {
            return splitOutputLines(
                git.run([
                    'log',
                    '--format=%s',
                ]),
            );
        },
        statusShort() {
            return splitOutputLines(
                git.run([
                    'status',
                    '--short',
                    '--untracked-files=all',
                ]),
            );
        },
        stagedFiles() {
            return splitOutputLines(
                git.run([
                    'diff',
                    '--cached',
                    '--name-only',
                ]),
            );
        },
        stashCount() {
            return splitOutputLines(
                git.run([
                    'stash',
                    'list',
                ]),
            ).length;
        },
        /** Lines a commit added and removed, without their `+`/`-`. */
        commitLines(ref: string, path?: string | undefined) {
            const lines = git
                .run([
                    'show',
                    '--format=',
                    '--no-color',
                    '--no-ext-diff',
                    ref,
                    ...(path
                        ? [
                              '--',
                              path,
                          ]
                        : []),
                ])
                .split('\n');
            return {
                added: lines.filter((line) => /^\+[^+]/.test(line)).map((line) => line.slice(1)),
                removed: lines.filter((line) => /^-[^-]/.test(line)).map((line) => line.slice(1)),
            };
        },
        /** Every tracked and untracked file's working-tree contents, keyed by path. */
        snapshotWorkingTree() {
            return typedObjectFromEntries(
                splitOutputLines(
                    git.run([
                        'ls-files',
                        '--cached',
                        '--others',
                        '--exclude-standard',
                    ]),
                ).flatMap((path) => {
                    const contents = git.readFile(path);
                    return contents == undefined
                        ? []
                        : [
                              [
                                  path,
                                  contents,
                              ] as const,
                          ];
                }),
            );
        },
        cleanup() {
            rmSync(git.repoDir, {
                recursive: true,
                force: true,
            });
        },
    };
}

/**
 * Git config under which a stand-in `ssh` serves the local repo at `repoDir` as
 * `<owner>/<name>.git` on every host, so an SSH remote URL reaches it with no network. The served
 * path is a symlink made inside `servedDir`.
 *
 * @category Internal
 */
export function createFakeSshConfig({
    repoDir,
    owner,
    name,
    servedDir,
}: Readonly<{repoDir: string; owner: string; name: string; servedDir: string}>) {
    mkdirSync(join(servedDir, owner), {
        recursive: true,
    });
    symlinkSync(repoDir, join(servedDir, owner, `${name}.git`));
    return {
        'core.sshCommand': `sh -c 'cd "$0" && eval "$2"' ${servedDir}`,
        'ssh.variant': 'simple',
    };
}

/**
 * Runs `callback` with `config` applied to every git process started meanwhile, in any repo. It is
 * set through the environment, which also reaches a `git clone` that has no repo config yet.
 *
 * @category Internal
 */
export async function withGitConfig<Result>(
    config: Readonly<Record<string, string>>,
    callback: () => MaybePromise<Result>,
) {
    const previousEnv = {
        ...process.env,
    };
    const entries = getObjectTypedEntries(config);
    const configEnv = {
        GIT_CONFIG_COUNT: `${entries.length}`,
        ...typedObjectFromEntries(
            entries.flatMap(
                (
                    [
                        key,
                        value,
                    ],
                    index,
                ) => {
                    return [
                        [
                            `GIT_CONFIG_KEY_${index}`,
                            key,
                        ] as const,
                        [
                            `GIT_CONFIG_VALUE_${index}`,
                            value,
                        ] as const,
                    ];
                },
            ),
        ),
    };
    Object.assign(process.env, configEnv);
    try {
        return await callback();
    } finally {
        getObjectTypedKeys(configEnv).forEach((key) => Reflect.deleteProperty(process.env, key));
        Object.assign(process.env, previousEnv);
    }
}
