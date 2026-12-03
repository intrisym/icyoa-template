const fs = require("node:fs");
const path = require("node:path");
const { parseEnv } = require("node:util");

// Read only: do not copy local secrets or CI control variables into process.env.
function readLocalEnv(root = __dirname) {
    let raw;
    try { raw = fs.readFileSync(path.join(root, ".env"), "utf8"); }
    catch (error) { if (error.code !== "ENOENT") throw error; raw = ""; }
    return { raw, values: parseEnv(raw) };
}

function envValue(name, fallback, { root = __dirname, env = process.env } = {}) {
    if (Object.hasOwn(env, name)) return env[name];
    return readLocalEnv(root).values[name] ?? fallback;
}

module.exports = { readLocalEnv, envValue };
