import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";

const compress = promisify(gzip);
const brotli = promisify(brotliCompress);

/** @returns {import("vite").Plugin} */
export function compressAssets() {
  return {
    name: "compress-build-assets",
    apply: "build",
    async writeBundle({ dir }, bundle) {
      if (!dir) return;
      await Promise.all(
        Object.keys(bundle)
          .filter((name) => /^assets\/[^/]+-[\w-]{8}\.(?:js|css)$/.test(name))
          .map(async (name) => {
            const file = resolve(dir, name);
            const source = await readFile(file);
            const gzipFile = compress(source).then((bytes) =>
              writeFile(file + ".gz", bytes),
            );
            if (source.length < 32768) return gzipFile;
            const brotliFile = brotli(source, {
              params: { [constants.BROTLI_PARAM_QUALITY]: 10 },
            }).then((bytes) => writeFile(file + ".br", bytes));
            await Promise.all([gzipFile, brotliFile]);
          }),
      );
    },
  };
}
