
export function normalizeTitle(title: string): string {
  return title
    .replace(/[\uff01-\uff5e]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .toLowerCase()
    .replace(/[\s·•:;,.!?'"“”‘’()\[\]【】《》<>\-—_～~、。，：；！？（）]/g, "");
}

export function sameTitle(candidate: { name: string; year?: string | null }, title: string, year?: string | null): boolean {
  if (normalizeTitle(candidate.name) !== normalizeTitle(title)) return false;
  return !year || !candidate.year || candidate.year === year;
}
