import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import {
  effectiveModelRole,
  hasHostedModelCredits,
  isAutoReviewCheckerConfigured,
  mainProviderReviewModel,
  validateCreditOfferingChoice,
} from "@rakazo/adapters";
import type { Actor, SettingsScope } from "@rakazo/contracts";
import { approvalModeFromPreference } from "@rakazo/core";
import {
  findAutoReviewPreference,
  findModelCredential,
  findModelCredentialById,
  personalModelIn,
} from "@rakazo/db";
import type { RouterDeps } from "../router.js";

export const defaultAutoReviewPreference = {
  enabled: true,
  skipApprovals: false,
  spokenApprovals: false,
};

export async function loadAutoReviewSettings(
  deps: RouterDeps,
  actor: Actor,
  scope?: SettingsScope,
) {
  const [role, preference] = await Promise.all([
    // The account page judges the account's approval model; a Space, the one that applies there.
    effectiveModelRole(
      deps.prisma,
      actor,
      "approval",
      { env: process.env, includedApproval: deps.billing?.modelCreditsEnabled === true },
      scope === "account" ? "account" : undefined,
    ),
    findAutoReviewPreference(deps.prisma, actor, scope),
  ]);
  const stored = preference ?? defaultAutoReviewPreference;
  const settings = {
    ...stored,
    mode: approvalModeFromPreference(stored),
    // Offered only where calls are.
    spokenApprovals: deps.env?.phoneCallsEnabled ? stored.spokenApprovals : undefined,
  };
  const deploymentChecker = role.primarySource === "deployment" ? role.primary : null;
  const memberChoices = [
    ...(deploymentChecker || !role.primary ? [] : [role.primary]),
    ...role.backups,
  ];
  const environmentAvailable = isAutoReviewCheckerConfigured({
    env: process.env,
    checker: deploymentChecker
      ? { provider: deploymentChecker.provider, model: deploymentChecker.modelId }
      : undefined,
  });
  // Without a member's own reviewer, runs check with the small model of their main provider.
  const mainProviderReviewerAvailable = async () =>
    role.primarySource !== "member" &&
    Boolean(
      await mainProviderReviewModel(
        { prisma: deps.prisma, secretStore: deps.secrets },
        actor,
        scope === "account" ? "account" : undefined,
      ).catch((error: unknown) => {
        if (error instanceof SecretStoreUnavailableError) return null;
        throw error;
      }),
    );
  if (memberChoices.length === 0) {
    // The deployment's checker runs on its own configuration or on the member's key for it.
    const requiredUserProvider =
      environmentAvailable || deploymentChecker?.provider === "scripted"
        ? null
        : deploymentChecker?.provider;
    const credential = requiredUserProvider
      ? await deps.prisma.userModelCredential.findFirst({
          where: { ...personalModelIn(actor), provider: requiredUserProvider },
          select: { id: true },
        })
      : null;
    return {
      ...settings,
      checkerAvailable:
        environmentAvailable || Boolean(credential) || (await mainProviderReviewerAvailable()),
    };
  }
  const connections = await Promise.all(
    memberChoices.map((choice) =>
      choice.credentialId
        ? findModelCredentialById(deps.prisma, actor, choice.credentialId)
        : findModelCredential(deps.prisma, actor, choice.provider, choice.modelId),
    ),
  );
  const checkerAvailable =
    connections.some(Boolean) ||
    (
      await Promise.all(
        memberChoices.map((choice) =>
          choice.creditOfferingId
            ? validateCreditOfferingChoice(
                deps.prisma,
                deps.secrets,
                actor,
                choice.provider,
                choice.modelId,
                choice.creditOfferingId,
              )
            : false,
        ),
      )
    ).some(Boolean) ||
    (deploymentChecker !== null && environmentAvailable) ||
    (
      await Promise.all(
        [...new Set(memberChoices.map((choice) => choice.provider))].map((provider) =>
          hasHostedModelCredits(deps.prisma, actor, provider),
        ),
      )
    ).some(Boolean) ||
    (await mainProviderReviewerAvailable());
  return { ...settings, checkerAvailable };
}
