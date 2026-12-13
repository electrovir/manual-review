import {ManualReview, ReviewVerdict} from '../index.js';

const manualReview = new ManualReview({
    repoDir: '/path/to/repo',
});

const review = await manualReview.start({
    pr: 'https://github.com/owner/repo/pull/123',
});

await new ManualReview({
    repoDir: review.copyPath,
}).submit({
    verdict: ReviewVerdict.Approve,
});
