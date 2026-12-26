/**
 * Whether `page`, the app's HTML as the server has it, asks for files that the
 * open page (`has`) wasn't made of. Their names change with what is in them.
 */
export function isAnotherBuild(page: string, has: (file: string) => boolean): boolean {
  const files = [...page.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]!);
  return files.length === 0 || !files.every(has);
}
