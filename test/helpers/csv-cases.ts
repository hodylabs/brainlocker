/** The two writers of a CSV file, csvCell in public/utils.js and `cell` in src/siem/routes.ts, have to keep each of these as text. */
export const CSV_CASES = [
  "=1+1", "+1", "-1", "@x", " =1", "\uFF1D1", "\t=1", "\r=1", "\n=1", "\r\n=1", ";=1", '"=1',
  "Anna;=1+1;x", "Anna; @x", "Anna;\uFF1D1", 'Anna;"=1', "Anna\n-1", "Anna\r\n=1", "Anna\n\n=1", "Anna;\n=1", "x\t\t@y",
];

/** The cells as the quotes hold them together, for a spreadsheet that splits at commas. */
const quotedCells = (file: string) => [...file.matchAll(/"((?:[^"]|"")*)"|[^",\r\n]+/g)].map((m) => (m[1] ?? m[0]).replaceAll('""', '"'));

/** What starts with a formula sign, in those cells and when a file is split at every other character a spreadsheet may take for the end of one. */
export const cellsThatRun = (file: string): string[] => [...quotedCells(file), ...file.split(/[;\t\r\n]/)].filter((c) => /^[\s"]*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20]/.test(c));
