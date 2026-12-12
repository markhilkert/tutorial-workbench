export const MAX_CHECKPOINT_BYTES = 16 * 1024 * 1024;

export function isSafeCheckpointFilename(filename: string): boolean {
  if (
    filename === "" ||
    filename !== filename.trim() ||
    filename === "." ||
    filename === ".." ||
    /[\\/:*?"<>|\u0000-\u001f\u007f-\u009f]/.test(filename) ||
    filename.endsWith(".")
  ) {
    return false;
  }

  const stem = filename.split(".", 1)[0].toUpperCase();
  return !/^(?:CON|PRN|AUX|NUL|CLOCK\$|COM[1-9¹²³]|LPT[1-9¹²³])$/.test(stem);
}
