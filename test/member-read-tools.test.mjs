import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerReadOnlyTools } from "../lib/member-read-tools.js";

/* 成员只读工具的真实行为：用假 ctx 收集注册出来的 definition，直接调 execute。 */

function buildTools(sessionCwd) {
  const definitions = new Map();
  const ctx = {
    get(name) {
      if (name === "tools") {
        return { register: (definition) => definitions.set(definition.name, definition) };
      }
      // 会话当前目录：成员会话里由 ctx.workingDirectory.ensure(agent) 提供
      if (name === "workingDirectory" && sessionCwd) {
        return { ensure: async () => sessionCwd };
      }
      return null;
    },
  };
  const result = registerReadOnlyTools(ctx);
  return { definitions, result };
}

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "muse-read-"));
  writeFileSync(join(dir, "a.md"), ["第一行", "第二行", "第三行"].join("\n"), "utf8");
  writeFileSync(join(dir, "b.ts"), "export const x = 1;\n", "utf8");
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src", "c.ts"), "export function readMe() {}\n", "utf8");
  return dir;
}

test("注册了 read / glob / grep 三个工具", () => {
  const { definitions, result } = buildTools();
  assert.deepEqual(result.registered.sort(), ["glob", "grep", "read"]);
  for (const name of ["read", "glob", "grep"]) {
    const definition = definitions.get(name);
    assert.ok(definition, `${name} 要注册出来`);
    assert.equal(typeof definition.execute, "function");
    assert.equal(typeof definition.output.render, "function");
  }
});

test("read：带行号返回，支持 offset/limit", async () => {
  const dir = sandbox();
  const { definitions } = buildTools();
  const read = definitions.get("read");

  const all = await read.execute({ file_path: join(dir, "a.md") }, {});
  assert.equal(all.totalLines, 3);
  assert.match(all.text, /1\| 第一行/);
  assert.match(all.text, /3\| 第三行/);

  const part = await read.execute({ file_path: join(dir, "a.md"), offset: 2, limit: 1 }, {});
  assert.equal(part.offset, 2);
  assert.match(part.text, /2\| 第二行/);
  assert.ok(!part.text.includes("第三行"), "limit 之后的行不该出现");
});

test("read：不存在的文件要报错，而不是返回空", async () => {
  const { definitions } = buildTools();
  await assert.rejects(
    () => definitions.get("read").execute({ file_path: "/definitely/not/here.md" }, {}),
    /ENOENT|no such file/i,
  );
});

test("glob：按模式找文件，返回相对路径", async () => {
  const dir = sandbox();
  const { definitions } = buildTools();
  const glob = definitions.get("glob");

  const ts = await glob.execute({ pattern: "*.ts", path: dir }, {});
  assert.deepEqual(ts.matches.sort(), ["b.ts", "src/c.ts"], "无斜杠按 basename 任意深度匹配");

  const anchored = await glob.execute({ pattern: "src/*.ts", path: dir }, {});
  assert.deepEqual(anchored.matches, ["src/c.ts"]);
});

test("grep：按正则找内容，带文件与行号", async () => {
  const dir = sandbox();
  const { definitions } = buildTools();
  const grep = definitions.get("grep");

  // 带上会话 cwd，路径才会显示成相对形式（成员会话里的真实情况）
  const scoped = buildTools(dir);
  const scopedGrep = scoped.definitions.get("grep");
  const hit = await scopedGrep.execute({ pattern: "readMe", path: dir }, { agent: {} });
  assert.equal(hit.matches.length, 1);
  assert.equal(hit.matches[0].file, "src/c.ts");
  const absolute = await grep.execute({ pattern: "readMe", path: dir }, {});
  assert.ok(absolute.matches[0].file.endsWith("src/c.ts"), "没有会话 cwd 时退回绝对路径，但不该崩");
  assert.equal(hit.matches[0].line, 1);
  assert.match(hit.matches[0].text, /readMe/);

  const none = await grep.execute({ pattern: "不存在的内容xyz", path: dir }, {});
  assert.deepEqual(none.matches, []);
});

test("grep：include 只搜指定后缀", async () => {
  const dir = sandbox();
  const { definitions } = buildTools();
  const grep = definitions.get("grep");
  const onlyMd = await grep.execute({ pattern: "行", path: dir, include: "*.md" }, {});
  assert.ok(onlyMd.matches.every((item) => item.file.endsWith(".md")));
  assert.equal(onlyMd.matches.length, 3);
});

test("渲染结果是纯文本（模型读得懂）", () => {
  const { definitions } = buildTools();
  const rendered = definitions.get("read").output.render({}, { text: "hello" });
  assert.deepEqual(rendered, [{ type: "text", text: "hello" }]);
});
