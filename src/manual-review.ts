import {abortReview} from './review-actions/abort-review.js';
import {findCheckedOutReviewState} from './review-actions/find-checked-out-review-state.js';
import {isPullRequestUrl, type PullRequestId} from './review-actions/pull-request-lookup.js';
import {
    resetReview,
    startNextReview,
    startReview,
    startReviewHere,
    type StartNextReviewOptions,
    type StartReviewOptions,
} from './review-actions/start-review.js';
import {
    previewReviewSubmission,
    submitReview,
    type SubmitReviewOptions,
    type SubmitReviewWithPreviewOptions,
} from './review-actions/submit-review.js';
import {
    loadForgeSession,
    loadSession,
    type ManualReviewForgeSession,
    type ManualReviewOptions,
    type ManualReviewSession,
} from './session/load-session.js';

/** Caches a load, but forgets a failed one so the next call retries it. */
function cacheLoad<Value>({
    cached,
    load,
    store,
}: Readonly<{
    cached: Promise<Value> | undefined;
    load: () => Promise<Value>;
    store: (promise: Promise<Value> | undefined) => void;
}>) {
    if (cached) {
        return cached;
    }
    const promise = load().catch((error: unknown) => {
        store(undefined);
        throw error;
    });
    store(promise);
    return promise;
}

/**
 * Hand-review pull requests locally. Each method is one step of a review: `start` checks a pull
 * request out on a review branch and commits away the changes the reviewer doesn't need to read,
 * and `submit` posts the comments typed into the code as a review.
 *
 * Constructing one does nothing. The first method call loads the user config, connects to the
 * forge, and checks its login, so a bad user config or a missing login rejects that call.
 *
 * A JavaScript or TypeScript rules config, and everything it imports, is only loaded once per
 * process and path. To have a later `start` or `reset` of the same review see changes to it, make
 * each call in a new process or worker thread.
 *
 * @category Main
 */
export class ManualReview {
    protected sessionPromise: Promise<ManualReviewSession> | undefined;
    protected forgeSessionPromise: Promise<ManualReviewForgeSession> | undefined;

    constructor(protected readonly options: Readonly<ManualReviewOptions> = {}) {}

    /**
     * Loads the repo and user config on the first call and shares them with every later or
     * concurrent call. A failed load is retried on the next call.
     */
    protected loadSession() {
        return cacheLoad({
            cached: this.sessionPromise,
            load: () => loadSession(this.options),
            store: (promise) => {
                this.sessionPromise = promise;
            },
        });
    }

    /** Same as {@link ManualReview.loadSession}, plus connecting to the forge and checking its login. */
    protected loadForgeSession() {
        return cacheLoad({
            cached: this.forgeSessionPromise,
            load: async () => {
                return await loadForgeSession({
                    session: await this.loadSession(),
                    forge: this.options.forge,
                });
            },
            store: (promise) => {
                this.forgeSessionPromise = promise;
            },
        });
    }

    /**
     * Checks `pr` out on a review branch in that pull request's review copy, leaving this checkout
     * alone, and commits away the changes that needn't be read.
     *
     * A `pr` URL may be in any repo. When `repoDir` isn't a checkout of it, that repo is cloned
     * into the review copies folder the first time.
     *
     * Both config files are read from the review copy, as the pull request has them, unless the
     * options give others. First the init config's `setupCommand` runs in the copy, so the rules
     * config can import the packages it installs.
     */
    public async start({pr, ...options}: Readonly<StartReviewOptions & {pr: PullRequestId}>) {
        return await startReview({
            ...options,
            /** A URL names its own repo, which needn't be the one this was constructed in. */
            session: isPullRequestUrl(pr)
                ? await loadForgeSession({
                      session: await loadSession({
                          ...this.options,
                          pullRequestUrl: pr,
                      }),
                      forge: this.options.forge,
                  })
                : await this.loadForgeSession(),
            pr,
        });
    }

    /** Same as {@link ManualReview.start} for the next pull request waiting on the reviewer. */
    public async startNext(options: Readonly<StartNextReviewOptions> = {}) {
        return await startNextReview({
            ...options,
            session: await this.loadForgeSession(),
        });
    }

    /** Same as {@link ManualReview.start} for the checked-out branch's pull request. */
    public async startHere(options: Readonly<StartReviewOptions> = {}) {
        return await startReviewHere({
            ...options,
            session: await this.loadForgeSession(),
        });
    }

    /** The review {@link ManualReview.submit} would post. Posts nothing and changes no file. */
    public async previewSubmission(options: Readonly<SubmitReviewOptions>) {
        return await previewReviewSubmission({
            ...options,
            session: await this.loadForgeSession(),
        });
    }

    /**
     * Posts the review comments typed into the checked-out review as a review with the given
     * verdict, removes them from the code, and commits everything the reviewer read.
     */
    public async submit(options: Readonly<SubmitReviewWithPreviewOptions>) {
        return await submitReview({
            ...options,
            session: await this.loadForgeSession(),
        });
    }

    /** Where the checked-out review stands, or `undefined` when none is checked out. */
    public async getState() {
        return await findCheckedOutReviewState({
            session: await this.loadForgeSession(),
        });
    }

    /** Starts the checked-out review over, discarding what was read and any unposted comments. */
    public async reset() {
        return await resetReview({
            session: await this.loadForgeSession(),
        });
    }

    /** Walks away from the checked-out review without posting anything. */
    public async abort() {
        return await abortReview({
            session: await this.loadForgeSession(),
        });
    }
}
