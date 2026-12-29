/* 单进程测试入口：依次导入全部 *.test.js。
   不依赖 node --test 的 --test-isolation=none（Node 22.15.0 还没有该参数），
   也不用子进程 worker（受限环境下会 EPERM）；在 Node >=22.15.0 上行为一致。 */
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const dir = dirname(fileURLToPath(import.meta.url));
const files = readdirSync(dir).filter((name) => name.endsWith(".test.js")).sort();
if (!files.length) {
  console.error("No test files found in " + dir);
  process.exit(1);
}
for (const name of files) {
  await import(pathToFileURL(join(dir, name)).href);
}
