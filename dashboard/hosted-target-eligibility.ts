import targetRegistry from "../config/target-repositories.json" with { type: "json" };
import {
  resolveHostedTargetEligibility,
  type HostedTargetEligibility,
} from "../src/hosted-target-admission.ts";

export function hostedTargetEligibility(
  env: Record<string, unknown>,
  targetRepo: string,
): Promise<HostedTargetEligibility> {
  const configuredRepositories = Array.isArray(env.hostedTargetConfiguredRepositories)
    ? env.hostedTargetConfiguredRepositories.filter(
        (value): value is string => typeof value === "string",
      )
    : undefined;
  return resolveHostedTargetEligibility(targetRepo, targetRegistry, {
    ...(configuredRepositories ? { configuredRepositories } : {}),
    ...(typeof env.hostedTargetPredicate === "function"
      ? {
          predicate: env.hostedTargetPredicate as (
            targetRepo: string,
          ) => boolean | Promise<boolean>,
        }
      : {}),
  });
}
