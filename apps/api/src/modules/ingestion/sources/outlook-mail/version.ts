/** **A message's version** `<changeKey>|<folder path>`  — compared for inequality only; the path is in it so a folder rename re-renders. */
export function outlookMessageVersion(changeKey: string, folderPath: string): string {
  return `${changeKey}|${folderPath}`;
}
