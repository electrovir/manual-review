import {assertWrap} from '@augment-vir/assert';
import {getObjectTypedValues, typedObjectFromEntries, type SelectFrom} from '@augment-vir/common';
import {getNowInUtcTimezone} from 'date-vir';
import {
    createForgeLinks,
    ForgeCapability,
    forgeTerms,
    ForgeType,
    forgeUserShape,
    GitForge,
    issueCommentShape,
    pullRequestShape,
    reviewCommentShape,
    reviewShape,
    ReviewState,
    ReviewVerdict,
    type ChangedFile,
    type IssueComment,
    type PullRequest,
    type PullRequestWithAnyIncludes,
    type Review,
    type ReviewComment,
} from 'forge-adapter';

const repo = {
    host: 'forge.example.test',
    owner: 'example-owner',
    name: 'example-repo',
};
const serverUrl = {
    origin: 'https://forge.example.test',
    basePaths: [],
};

/** The user the fake forge is signed in as. */
export const fakeForgeUser = {
    ...forgeUserShape.default,
    username: 'reviewer-person',
};

/**
 * The forge writes that {@link FakeForge} can be told to fail after.
 *
 * @category Internal
 */
export enum FakeForgeWrite {
    CreateReview = 'createReview',
    AddPendingReviewComments = 'addPendingReviewComments',
    SubmitPendingReview = 'submitPendingReview',
    CreateIssueComment = 'createIssueComment',
}

const verdictStates: Readonly<Record<ReviewVerdict, ReviewState>> = {
    [ReviewVerdict.Approve]: ReviewState.Approved,
    [ReviewVerdict.RequestChanges]: ReviewState.ChangesRequested,
    [ReviewVerdict.Comment]: ReviewState.Commented,
};

/** Stands in for a forge method the review poster never calls. */
function unsupported(): never {
    throw new Error('The fake forge does not implement this.');
}

/**
 * An in-memory forge that holds reviews, review comments, and conversation comments, and can fail a
 * write with or without having made it, as a real forge does.
 *
 * @category Internal
 */
export class FakeForge extends GitForge {
    public readonly forgeType = ForgeType.Github;
    public readonly host = repo.host;
    public readonly repo = repo;
    public readonly terms = forgeTerms[ForgeType.Github];
    public readonly serverUrl = serverUrl;
    public readonly links = createForgeLinks({
        forgeType: ForgeType.Github,
        host: repo.host,
        serverUrl,
        repo,
    });

    /** Every write made, in order. */
    public readonly writes: FakeForgeWrite[] = [];
    public reviews: Review[] = [];
    public reviewComments: Record<string, ReviewComment[]> = {};
    public issueComments: IssueComment[] = [];
    public pullRequests: PullRequest[] = [];
    /** A listed write throws after running when `landed` is true and before running otherwise. */
    public writeFailures: Partial<Record<FakeForgeWrite, {landed: boolean}>> = {};

    constructor(
        protected readonly options: Readonly<{
            capabilities: ReadonlyArray<ForgeCapability>;
            changedFiles: ReadonlyArray<ChangedFile>;
        }>,
    ) {
        super();
    }

    public addReview({
        commitSha,
        verdict,
        body = '',
        comments = [],
    }: Readonly<{
        commitSha: string;
        /** The review stays pending without a verdict. */
        verdict?: ReviewVerdict | undefined;
        body?: string | undefined;
        comments?:
            | ReadonlyArray<
                  Readonly<SelectFrom<ReviewComment, {path: true; line: true; body: true}>>
              >
            | undefined;
    }>) {
        const review = {
            ...reviewShape.default,
            id: `review-${this.reviews.length + 1}`,
            author: fakeForgeUser,
            state: verdict ? verdictStates[verdict] : ReviewState.Pending,
            commitSha,
            body,
            url: `${serverUrl.origin}/reviews/${this.reviews.length + 1}`,
        };
        this.reviews.push(review);
        this.reviewComments[review.id] = comments.map((comment) => {
            return this.createReviewComment(comment);
        });
        return review;
    }

    protected createReviewComment(
        comment: Readonly<SelectFrom<ReviewComment, {path: true; line: true; body: true}>>,
    ): ReviewComment {
        return {
            ...reviewCommentShape.default,
            ...comment,
            id: `comment-${getObjectTypedValues(this.reviewComments).flat().length + 1}`,
        };
    }

    /** Throws like a failed request, after the write ran when the failure is a landed one. */
    protected async write<Result>(write: FakeForgeWrite, run: () => Result) {
        this.writes.push(write);
        const failure = this.writeFailures[write];
        const error = new Error(`${write} failed with a 502.`);
        if (failure && !failure.landed) {
            throw error;
        }
        const result = run();
        if (failure) {
            throw error;
        }
        return await Promise.resolve(result);
    }

    protected resolveCapabilities() {
        return typedObjectFromEntries(
            getObjectTypedValues(ForgeCapability).map((capability) => {
                return [
                    capability,
                    this.options.capabilities.includes(capability),
                ];
            }),
        );
    }

    /** Every repo is this one, so a session rebinding it still sees the same reviews. */
    protected createForRepo() {
        return this;
    }

    public getCurrentUser() {
        return Promise.resolve(fakeForgeUser);
    }

    public listChangedFiles() {
        return Promise.resolve({
            items: [...this.options.changedFiles],
            isTruncated: false,
        });
    }

    protected implementListReviews() {
        return Promise.resolve({
            items: [...this.reviews],
            isTruncated: false,
        });
    }

    protected implementGetReview({reviewId}: Readonly<{reviewId: string}>) {
        return Promise.resolve(this.reviews.find((review) => review.id === reviewId));
    }

    protected implementListReviewComments({reviewId}: Readonly<{reviewId: string}>) {
        return Promise.resolve({
            items: [...assertWrap.isDefined(this.reviewComments[reviewId])],
            isTruncated: false,
        });
    }

    protected implementListIssueComments() {
        return Promise.resolve({
            items: [...this.issueComments],
            isTruncated: false,
        });
    }

    protected implementCreateReview(params: Parameters<GitForge['createReview']>[0]) {
        return this.write(FakeForgeWrite.CreateReview, () => {
            return this.addReview({
                ...params,
                comments: params.comments,
            });
        });
    }

    protected override implementAddPendingReviewComments(
        params: Parameters<GitForge['addPendingReviewComments']>[0],
    ) {
        return this.write(FakeForgeWrite.AddPendingReviewComments, () => {
            const added = params.comments.map((comment) => this.createReviewComment(comment));
            this.reviewComments[params.reviewId] = [
                ...assertWrap.isDefined(this.reviewComments[params.reviewId]),
                ...added,
            ];
            return added;
        });
    }

    public submitPendingReview(params: Parameters<GitForge['submitPendingReview']>[0]) {
        return this.write(FakeForgeWrite.SubmitPendingReview, () => {
            const review = assertWrap.isDefined(
                this.reviews.find((candidate) => candidate.id === params.reviewId),
            );
            review.state = verdictStates[params.verdict];
            review.body = params.body || review.body;
            return review;
        });
    }

    public createIssueComment({body}: Parameters<GitForge['createIssueComment']>[0]) {
        return this.write(FakeForgeWrite.CreateIssueComment, () => {
            const comment = {
                ...issueCommentShape.default,
                id: `issue-comment-${this.issueComments.length + 1}`,
                author: fakeForgeUser,
                body,
                createdAt: getNowInUtcTimezone(),
            };
            this.issueComments.push(comment);
            return comment;
        });
    }

    protected getPullRequestByNumber(pullRequestNumber: number) {
        return Promise.resolve(
            this.pullRequests.find((pullRequest) => pullRequest.number === pullRequestNumber),
        );
    }

    protected implementListPullRequests({
        headBranch,
        state,
    }: Parameters<GitForge['listPullRequests']>[0] = {}) {
        return Promise.resolve({
            items: this.pullRequests.filter((pullRequest) => {
                return (
                    (!headBranch || pullRequest.headBranch === headBranch) &&
                    (!state || pullRequest.state === state)
                );
            }),
            isTruncated: false,
        });
    }

    /** What every pull request search returns, whatever its filters. */
    public searchResults: PullRequestWithAnyIncludes[] = [];

    protected implementSearchPullRequests() {
        return Promise.resolve({
            items: [...this.searchResults],
            isTruncated: false,
            rateLimit: undefined,
        });
    }

    public getRateLimit = unsupported;
    public getRepo = unsupported;
    public updatePullRequest = unsupported;
    public addAssignees = unsupported;
    public findPullRequestForCommit = unsupported;
    public getReleaseByTag = unsupported;
    public createPullRequest = unsupported;
    public renderMarkdown = unsupported;
    protected implementListReviewThreads = unsupported;
    protected implementGetPullRequestDetails = unsupported;
    protected implementMergePullRequest = unsupported;
    protected implementGetFileContents = unsupported;
    protected implementRequestReviewers = unsupported;
    protected implementCreateRelease = unsupported;
    protected implementUpdateRelease = unsupported;
}

/**
 * A pull request with only the fields the review poster reads.
 *
 * @category Internal
 */
export function createPullRequestFixture({
    number,
    headRef,
    baseBranch,
    headSha,
}: Readonly<
    SelectFrom<PullRequest, {number: true; headRef: true; baseBranch: true; headSha: true}>
>): PullRequest {
    return {
        ...pullRequestShape.default,
        number,
        headRef,
        baseBranch,
        headSha,
    };
}
