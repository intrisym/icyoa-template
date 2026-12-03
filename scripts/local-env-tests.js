const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { readLocalEnv, envValue } = require("../localEnv");
const { productionURL } = require("../imageVerification");

test("local configuration uses .env without mutating process or injected environments", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cyoa-env-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.writeFile(path.join(root, ".env"), 'PORT=4567\nIMAGE_CHECK_PRODUCTION_URL=https://example.test/player/\nIMGCHEST_API_TOKEN="fake-secret"\nGITHUB_ACTIONS=false\n');
    const env = {};
    const original = process.env.IMGCHEST_API_TOKEN;
    assert.equal(envValue("PORT", 3000, { root, env }), "4567");
    assert.equal(envValue("IMAGE_CHECK_PRODUCTION_URL", "default", { root, env }), "https://example.test/player/");
    assert.equal(readLocalEnv(root).values.IMGCHEST_API_TOKEN, "fake-secret");
    assert.deepEqual(env, {});
    assert.equal(process.env.IMGCHEST_API_TOKEN, original);
});

test("explicit environment variables, including empty values, override .env; missing files use defaults", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cyoa-env-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    assert.equal(envValue("PORT", 3000, { root, env: {} }), 3000);
    await fs.writeFile(path.join(root, ".env"), "PORT=4567\nIMAGE_TEST_URL=https://images.test/example.png\n");
    assert.equal(envValue("PORT", 3000, { root, env: { PORT: "9000" } }), "9000");
    assert.equal(envValue("IMAGE_TEST_URL", "default", { root, env: { IMAGE_TEST_URL: "" } }), "");
    assert.equal(envValue("IMAGE_TEST_URL", "default", { root, env: {} }), "https://images.test/example.png");
});

test("production URL requires explicit configuration and validates it without a repository-specific fallback", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cyoa-production-config-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    assert.throws(() => productionURL({ root, env: {} }), /GitHub Actions repository variable/);
    await fs.writeFile(path.join(root, ".env"), "IMAGE_CHECK_PRODUCTION_URL=https://local.example/player/\n");
    assert.equal(productionURL({ root, env: {} }), "https://local.example/player/");
    assert.equal(productionURL({ root, env: { IMAGE_CHECK_PRODUCTION_URL: "https://ci.example/project/" } }), "https://ci.example/project/");
    for (const value of ["", "http://example.test/", "https://example.test/player", "https://example.test/?query=1", "https://user:pass@example.test/", "invalid"]) {
        assert.throws(() => productionURL({ root, env: { IMAGE_CHECK_PRODUCTION_URL: value } }), /IMAGE_CHECK_PRODUCTION_URL/);
    }
});
