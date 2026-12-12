import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";

const originalWriteFile = fs.promises.writeFile;
fs.promises.writeFile = (...arguments_) => {
  if (basename(String(arguments_[0])) === "README.md") {
    return Promise.reject(new Error("synthetic README write failure"));
  }
  return originalWriteFile(...arguments_);
};
syncBuiltinESMExports();
