import { readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { createServer } from "vite";

async function findTests(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(entries.map(async (entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return findTests(path);
    return entry.isFile() && /\.test\.(ts|tsx)$/.test(entry.name) ? [path] : [];
  }));
  return files.flat();
}

const tests = (await findTests("src")).sort();
if (tests.length === 0) throw new Error("No frontend tests found");
const server = await createServer({ server: { middlewareMode: true }, appType: "custom", logLevel: "error" });
let failures = 0;
try {
  for (const test of tests) {
    try {
      await server.ssrLoadModule(`/${relative(process.cwd(), join(process.cwd(), test)).replaceAll("\\", "/")}`);
    } catch (error) {
      failures++;
      console.error(`FAILED: ${test}`, error);
    }
  }
} finally {
  await server.close();
}
console.log(`${tests.length - failures}/${tests.length} frontend test files passed`);
if (failures) process.exitCode = 1;
