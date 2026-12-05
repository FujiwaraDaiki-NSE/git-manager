export function pullRequestFilePatch(
  patch: string,
  file: { path: string; old_path?: string },
  truncated: boolean,
): { patch: string | null; truncated: boolean };
