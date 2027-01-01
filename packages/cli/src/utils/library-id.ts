/**
 * Recover a library ID that Git Bash mangled on Windows.
 *
 * Git Bash rewrites a leading-slash argument like "/facebook/react" into a
 * Windows path under the Git install dir, e.g. "C:/Program Files/Git/facebook/react".
 * We undo that so the "/owner/repo" format still works.
 */
export function recoverLibraryId(input: string): string {
  // "//owner/repo" is the Git Bash escape that skips conversion; collapse it.
  if (input.startsWith("//")) return input.replace(/^\/+/, "/");

  // Normal library ID, nothing to recover.
  if (input.startsWith("/")) return input;

  // Only a drive-letter path (e.g. "C:/...") can be a mangled ID.
  if (!/^[A-Za-z]:[\\/]/.test(input)) return input;

  // Strip the Git install dir, keeping the "/owner/repo[/version]" tail.
  const normalized = input.replace(/\\/g, "/");

  // Scoop installs Git under apps/git/<version> with a "current" junction.
  // Discard either form before recovering the library ID.
  const scoopMatch = normalized.match(
    /^[A-Za-z]:.*\/apps\/git\/(?:v?\d+(?:\.\d+)+[^/]*|current)\/(.+)$/i
  );
  if (scoopMatch) return `/${scoopMatch[1]}`;

  const gitPath = /\/(?:Git|PortableGit|git-bash)\/(.+)$/i;
  const match = normalized.match(gitPath);
  if (!match) return input;

  // C:/Git may itself contain a portable install. Keep the nested match when
  // the first folder leaves more than an owner, repo and optional version.
  if (match.index === 2 && match[1].split("/", 4).length > 3) {
    const nested = normalized.slice(3).match(gitPath);
    if (nested) return `/${nested[1]}`;
  }
  return `/${match[1]}`;
}
