const LOCAL_BINDING_DEFAULT = "allow_local_binding = false";

/**
 * Splices the review permission profile into an existing Codex config.
 *
 * On Linux, the bubblewrap sandbox never reads `allow_local_binding`; Codex's
 * proxy uses it only to decide whether an allowlisted hostname may resolve to
 * a loopback or private address. GitHub-hosted runners with the Actions egress
 * proxy resolve api.github.com to a loopback forwarder (127.0.0.2), so the
 * portable `false` default denies every GitHub read there. Loopback and private
 * IP literals and unlisted hostnames stay denied either way; the smoke proves it.
 * macOS Seatbelt also uses the flag to open local sockets, so it keeps `false`.
 */
export function renderReviewNetworkConfig(existing, profile, platform) {
  if (!profile.includes(LOCAL_BINDING_DEFAULT)) {
    throw new Error("Review permission profile must declare allow_local_binding = false.");
  }
  const resolved =
    platform === "linux"
      ? profile.replace(LOCAL_BINDING_DEFAULT, "allow_local_binding = true")
      : profile;
  // Root settings must precede the existing provider tables. Duplicate permission
  // settings fail config parsing rather than silently weakening the profile.
  const tables = resolved.indexOf("[features]");
  return `${resolved.slice(0, tables)}\n${existing}\n${resolved.slice(tables)}`;
}
