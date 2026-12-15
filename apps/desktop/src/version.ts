/**
 * A version of the app as the app names it to people. Until the app's full release, 1.0.0, each version is
 * a beta and says so, as "0.1.0 beta", while its number stays plain, since its feed, latest-mac.yml, offers
 * every copy only versions like 1.2.3 (README.md#publishing-the-mac-app).
 */
export function shownVersion(version: string): string {
  return version.startsWith("0.") ? `${version} beta` : version;
}
