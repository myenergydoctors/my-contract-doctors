// Customer files live at "<user id>/<single sanitized filename>". Routes that
// download with the service-role client must accept nothing else: a prefix
// check alone lets "<me>/../<victim>/file.pdf" (or %2e%2e, backslashes, double
// slashes) resolve to another customer's file once the storage URL is built.
const FILE_SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,254}$/;

export function isOwnStoragePath(userId: string, path: unknown): path is string {
  if (typeof path !== "string" || typeof userId !== "string" || !userId) return false;
  const prefix = `${userId}/`;
  if (!path.startsWith(prefix)) return false;
  const fileName = path.slice(prefix.length);
  return FILE_SEGMENT.test(fileName) && !fileName.includes("..");
}
