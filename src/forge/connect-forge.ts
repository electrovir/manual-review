import {
    AuthType,
    createForge,
    detectRepo,
    type ForgeType,
    type GitForge,
    type HostGitForge,
} from 'forge-adapter';
import {ManualReviewError, ManualReviewErrorReason} from '../errors/manual-review.error.js';

/**
 * The forge for the repo at `repoDir`, bound to that repo, with its current user. Uses the given
 * `forge` when there is one (rebound to this repo), and otherwise creates one that borrows the
 * forge CLI's login. Fetching the current user doubles as the auth check.
 *
 * @category Internal
 * @throws ManualReviewError when no forge type is known for the repo's host.
 * @throws ForgeAuthError from `forge-adapter` when the forge login doesn't work.
 */
export async function connectForge({
    repoDir,
    forge,
    loadConfigForgeType,
}: Readonly<{
    repoDir: string;
    forge: Readonly<GitForge | HostGitForge> | undefined;
    /** The rules config's `forge`. Only called for a host forge-adapter doesn't recognize. */
    loadConfigForgeType: () => Promise<ForgeType | undefined>;
}>) {
    const detectedRepo = await detectRepo({
        cwd: repoDir,
    });
    const forgeType = forge ? undefined : detectedRepo.forgeType || (await loadConfigForgeType());
    const repoForge = forge
        ? forge.forRepo(detectedRepo)
        : forgeType
          ? createForge({
                forgeType,
                repo: detectedRepo,
                serverUrl: detectedRepo.serverUrl,
                auth: {
                    type: AuthType.Cli,
                },
            })
          : undefined;
    if (!repoForge) {
        throw new ManualReviewError({
            message: `Can't tell which forge hosts '${detectedRepo.host}'. Set 'forge' in the rules config.`,
            reason: ManualReviewErrorReason.Usage,
        });
    }
    return {
        forge: repoForge,
        currentUser: await repoForge.getCurrentUser(),
    };
}
