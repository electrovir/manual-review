import {convertByteSize, extractErrorMessage, type AnyByteSize} from '@augment-vir/common';
import {convertDuration, type AnyDuration} from 'date-vir';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {checkWrapValidShape, defineShape} from 'object-shape-tester';

const maxGitOutputSize = {
    megabytes: 256,
} as const satisfies AnyByteSize;

function sleepSync(milliseconds: number) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

const stderrErrorShape = defineShape({
    stderr: '',
});

function readStderr(error: unknown) {
    return checkWrapValidShape(error, stderrErrorShape)?.stderr || '';
}

/**
 * Git and file access for one repo checkout, run synchronously with argument arrays and no shell.
 * Every path it takes is relative to `repoDir` or absolute, the same as the paths git prints.
 *
 * @category Internal
 */
export class RepoGit {
    constructor(
        public readonly repoDir: string,
        /**
         * An index file to use instead of the repo's own, so staging through it leaves the real
         * index alone.
         */
        protected readonly indexFile?: string | undefined,
    ) {}

    /**
     * Runs git and returns its stdout. Retries briefly while another process (such as an editor's
     * background git) holds `index.lock`, and throws for any other failure.
     */
    public run(args: ReadonlyArray<string>, input?: string) {
        try {
            return this.runOnce(args, input);
        } catch (error) {
            return this.retryLockedIndex({
                args,
                input,
                error,
                attempt: 1,
            });
        }
    }

    /** Same as {@link RepoGit.run} but splits `-z` output into its entries. */
    public runNulSeparated(args: ReadonlyArray<string>) {
        return this.run(args)
            .split('\0')
            .filter((entry) => entry.length > 0);
    }

    /** Whether git exits 0, for commands like `git grep -q` that answer with their exit code. */
    public isSuccess(args: ReadonlyArray<string>) {
        try {
            this.run(args);
            return true;
        } catch {
            return false;
        }
    }

    /** The checked-out commit's full hash. */
    public headSha() {
        return this.run([
            'rev-parse',
            'HEAD',
        ]).trim();
    }

    /** The checked-out branch, or `undefined` while HEAD is detached. */
    public currentBranch() {
        return (
            this.run([
                'branch',
                '--show-current',
            ]).trim() || undefined
        );
    }

    /** Whether the index holds changes that aren't committed. */
    public hasStagedChanges() {
        return !this.isSuccess([
            'diff',
            '--cached',
            '--quiet',
        ]);
    }

    /** Whether the repo holds `object`, such as `<commit>^{commit}` or `<commit>:<path>`. */
    public objectExists(object: string) {
        return this.isSuccess([
            'cat-file',
            '-e',
            object,
        ]);
    }

    /** Stores `contents` as a blob and returns its hash. */
    public writeBlob(contents: string) {
        return this.run(
            [
                'hash-object',
                '-w',
                '--stdin',
            ],
            contents,
        ).trim();
    }

    /** Whether the working tree or index differs from HEAD, counting every untracked file. */
    public hasUncommittedChanges() {
        return (
            this.run([
                'status',
                '--porcelain',
                '--untracked-files=all',
            ]).trim() !== ''
        );
    }

    /** The absolute path of the repo's git dir, which differs from `.git` inside a worktree. */
    public gitDir() {
        return this.run([
            'rev-parse',
            '--absolute-git-dir',
        ]).trim();
    }

    /** The absolute path of a repo-relative path. An absolute path is returned as it is. */
    public resolvePath(path: string) {
        return resolve(this.repoDir, path);
    }

    /** The working-tree file's contents, or `undefined` when it doesn't exist. */
    public readFile(path: string) {
        try {
            return readFileSync(this.resolvePath(path), 'utf8');
        } catch {
            return undefined;
        }
    }

    /** Whether a working-tree file or directory exists. */
    public fileExists(path: string) {
        return existsSync(this.resolvePath(path));
    }

    /** Writes a working-tree file, creating its directories. */
    public writeFile({path, contents}: Readonly<{path: string; contents: string}>) {
        const fullPath = this.resolvePath(path);
        mkdirSync(dirname(fullPath), {
            recursive: true,
        });
        writeFileSync(fullPath, contents);
    }

    /** How many times a command is tried while the index is locked. */
    protected readonly indexLockRetryCount: number = 20;

    /** How long to wait between tries while the index is locked. */
    protected readonly indexLockRetryDelay: AnyDuration = {
        milliseconds: 250,
    };

    /** Runs git a single time, without the index-lock retry `run` adds. */
    protected runOnce(args: ReadonlyArray<string>, input: string | undefined) {
        return execFileSync(
            // eslint-disable-next-line sonarjs/no-os-command-from-path -- the reviewer's own git, the same one they run by hand
            'git',
            [
                /**
                 * A review copy has the pull request's files checked out, and a relative
                 * `core.hooksPath` (as husky sets) resolves inside it, so the repo's hooks could be
                 * the pull request's own scripts. `--no-verify` skips only some hooks, such as
                 * `pre-commit`; `post-commit`, `post-checkout`, and `post-rewrite` still run.
                 */
                '-c',
                'core.hooksPath=/dev/null',
                ...args,
            ],
            {
                cwd: this.repoDir,
                input,
                env: this.indexFile
                    ? {
                          ...process.env,
                          GIT_INDEX_FILE: this.indexFile,
                      }
                    : undefined,
                encoding: 'utf8',
                maxBuffer: convertByteSize(maxGitOutputSize, {
                    bytes: true,
                }).bytes,
                stdio: [
                    'pipe',
                    'pipe',
                    'pipe',
                ],
            },
        );
    }

    /** Retries a git command that failed because another git process held the index lock. */
    protected retryLockedIndex({
        args,
        input,
        error,
        attempt,
    }: Readonly<{
        args: ReadonlyArray<string>;
        input: string | undefined;
        error: unknown;
        attempt: number;
    }>): string {
        if (!readStderr(error).includes('index.lock') || attempt >= this.indexLockRetryCount) {
            throw new Error(
                `git ${args.join(' ')} failed: ${readStderr(error).trim() || extractErrorMessage(error)}`,
                {
                    cause: error,
                },
            );
        }
        sleepSync(
            convertDuration(this.indexLockRetryDelay, {
                milliseconds: true,
            }).milliseconds,
        );
        try {
            return this.runOnce(args, input);
        } catch (nextError) {
            return this.retryLockedIndex({
                args,
                input,
                error: nextError,
                attempt: attempt + 1,
            });
        }
    }
}

/**
 * A {@link RepoGit} for the root of the repo that contains `dir`.
 *
 * @category Internal
 * @throws Error when `dir` isn't inside a git repo.
 */
export function openRepoRoot(dir: string) {
    return new RepoGit(
        new RepoGit(dir)
            .run([
                'rev-parse',
                '--show-toplevel',
            ])
            .trim(),
    );
}
