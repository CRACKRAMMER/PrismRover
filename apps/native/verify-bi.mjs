// Run on the final, extracted desktop package. Only the reviewed pin file is
// trusted. Do not launch the executable or include the installation path.
import { readFileSync } from "node:fs";
import { verifiedBi } from "./bi-release.mjs";

const [target, directory, ...rest] = process.argv.slice(2);
if (!target || !directory || rest.length) {
  console.error(
    "Usage: npm run verify:bi -- <target-triple> <installed-bin-dir>",
  );
  process.exitCode = 2;
} else {
  try {
    const pins = JSON.parse(
      readFileSync(
        new URL("../../products/prism-rover/bi-pins.json", import.meta.url),
        "utf8",
      ),
    );
    const { service, version, bytes } = verifiedBi(
      directory,
      target,
      pins,
      true,
    );
    console.log(
      JSON.stringify({ target, version, ...service, bytes: bytes.length }),
    );
  } catch (error) {
    console.error(
      error?.code ||
        (error instanceof Error ? error.message : "BI verification failed"),
    );
    process.exitCode = 1;
  }
}
