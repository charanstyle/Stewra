export function requireNode24(version) {
  if (typeof version !== 'string' || !/^24\.\d+\.\d+$/.test(version)) {
    throw new Error(`Runner packaging requires Node 24, found ${version}`);
  }
}
