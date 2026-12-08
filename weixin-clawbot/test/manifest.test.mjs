import { strict as assert } from "node:assert";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const PLUGIN_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

function walkNoSymlinks(dir) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = lstatSync(full);
    assert.equal(stat.isSymbolicLink(), false, `symlink not allowed: ${full}`);
    if (stat.isDirectory()) walkNoSymlinks(full);
  }
}

test("plugin.json 与 mcp.json 符合 Hob 插件规范", () => {
  walkNoSymlinks(PLUGIN_DIR);

  const manifest = JSON.parse(readFileSync(join(PLUGIN_DIR, "plugin.json"), "utf8"));
  const mcp = JSON.parse(readFileSync(join(PLUGIN_DIR, "mcp.json"), "utf8"));

  assert.equal(manifest.name, "weixin-clawbot");
  assert.match(manifest.version, /^\d+\.\d+\.\d+/);

  const hobExt = manifest.extensions?.["com.hob.plugins"];
  assert.ok(hobExt);
  assert.equal(hobExt.keepAlive, true);
  assert.equal(hobExt.unofficial, true);
  assert.deepEqual(hobExt.permissions, ["network"]);
  assert.ok(hobExt.summary?.zh && hobExt.summary?.en);
  assert.ok(hobExt.description?.zh && hobExt.description?.en);
  assert.ok(hobExt.risk?.zh && hobExt.risk?.en);

  const allowedFields = new Set([
    "type",
    "title",
    "description",
    "required",
    "default",
    "options",
    "multiple",
    "sensitive",
    "min",
    "max",
  ]);
  for (const [key, field] of Object.entries(manifest.userConfig)) {
    for (const prop of Object.keys(field)) {
      assert.ok(allowedFields.has(prop), `unexpected userConfig.${key}.${prop}`);
    }
    assert.equal(typeof field.title, "string");
  }
  assert.equal(manifest.userConfig.HOB_PASSWORD.sensitive, true);
  assert.equal(manifest.userConfig.HOB_PASSWORD.required, true);
  assert.equal(manifest.userConfig.BOT_TOKEN.sensitive, true);

  const server = mcp.mcpServers["weixin-clawbot"];
  assert.equal(server.command, "node");
  assert.deepEqual(server.args, ["${hob.plugin_root}/server.mjs"]);
  assert.equal(server.singleConnection, true);
  assert.equal(server.timeout, 60);

  for (const val of Object.values(server.env)) {
    for (const match of String(val).matchAll(/\$\{user_config\.([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
      assert.ok(Object.hasOwn(manifest.userConfig, match[1]), `undeclared user_config.${match[1]}`);
    }
  }
});
