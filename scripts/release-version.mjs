export function versionParts(value) {
  const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?$/.exec(value);
  if (!match) return;
  return [BigInt(match[1]), BigInt(match[2]), BigInt(match[3] ?? '0')];
}

export function compareVersions(a, b) {
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  return 0;
}

export function packageVersion(value) {
  return versionParts(value)?.join('.');
}

export function tagForPackageVersion(version) {
  const [major, minor, patch] = versionParts(version);
  return major >= 1n && patch === 0n ? 'v' + major + '.' + minor : 'v' + version;
}

export function latestReleaseTag(current, tags) {
  let latestParts = versionParts(current);
  let latestTag;
  for (const value of tags) {
    const parts = versionParts(value);
    if (!parts) continue;
    const tag = value.startsWith('v') ? value : 'v' + value;
    const order = compareVersions(parts, latestParts);
    if (order > 0 || (order === 0 && (!latestTag || tag.length < latestTag.length))) {
      latestParts = parts;
      latestTag = tag;
    }
  }
  return latestTag ?? tagForPackageVersion(current);
}

export function nextReleaseTag(current, tags) {
  const [major, minor] = versionParts(latestReleaseTag(current, tags));
  if (major < 1n) return 'v1.0';
  if (minor >= 10n) return 'v' + (major + 1n) + '.0';
  return 'v' + major + '.' + (minor + 1n);
}
