/**
 * Maven classpath 解析测试。
 *
 * 背景（用户报的 bug）：托管启动用的是接管时从 jcmd 抓的 classpath，
 * 但 IDEA 那套 classpath 不完整，缺普通 compile 依赖（如 xxl-job-core），
 * 启动即 NoClassDefFoundError。修法是启动/重启前用 Maven 重新解析。
 *
 * 这里用假 mvn 脚本验证解析与拼装逻辑，不依赖本机装 Maven。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const load = (rel) => import(pathToFileURL(path.join(root, rel)).href);

const { resolveMavenClasspath, inferMavenModule } = await load('src/restart.js');

let passed = 0;
async function ok(name, fn) {
    try {
        await fn();
        passed += 1;
        console.log(`  ✓ ${name}`);
    } catch (error) {
        console.error(`  ✗ ${name}\n    ${error?.stack || error}`);
        process.exitCode = 1;
    }
}

const isWin = process.platform === 'win32';
const sep = isWin ? ';' : ':';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cp-test-'));

// ---- 造多层 Maven 项目（root / 两个聚合模块 / 三个叶子模块）----
const proj = path.join(tmp, 'invest');
const modulesAgg = path.join(proj, 'invest-modules');
const fund = path.join(modulesAgg, 'invest-modules-fund');
const creditor = path.join(modulesAgg, 'invest-modules-creditor');  // 无关模块
const apiAgg = path.join(proj, 'invest-api');
const api = path.join(apiAgg, 'invest-api-system');
for (const d of [proj, modulesAgg, fund, creditor, apiAgg, api]) fs.mkdirSync(d, { recursive: true });

const pom = (artifactId, modules = []) => `<project><artifactId>${artifactId}</artifactId><packaging>pom</packaging>`
    + (modules.length ? `<modules>${modules.map((m) => `<module>${m}</module>`).join('')}</modules>` : '')
    + '</project>';
fs.writeFileSync(path.join(proj, 'pom.xml'), pom('invest', ['invest-modules', 'invest-api']));
fs.writeFileSync(path.join(modulesAgg, 'pom.xml'), pom('invest-modules', ['invest-modules-fund', 'invest-modules-creditor']));
fs.writeFileSync(path.join(apiAgg, 'pom.xml'), pom('invest-api', ['invest-api-system']));
fs.writeFileSync(path.join(fund, 'pom.xml'), pom('invest-modules-fund'));
fs.writeFileSync(path.join(creditor, 'pom.xml'), pom('invest-modules-creditor'));
fs.writeFileSync(path.join(api, 'pom.xml'), pom('invest-api-system'));

// 编译产物：fund 自己 + 真依赖 api 要被前置；creditor 无关，不能被前置
fs.mkdirSync(path.join(fund, 'target', 'classes'), { recursive: true });
fs.mkdirSync(path.join(api, 'target', 'classes'), { recursive: true });
fs.mkdirSync(path.join(creditor, 'target', 'classes'), { recursive: true });

// Maven 会产出的依赖清单
const repoJar = path.join(tmp, 'repo', 'com', 'invest', 'invest-api-system', '3.6.5', 'invest-api-system-3.6.5.jar');
const xxlJar = path.join(tmp, 'repo', 'com', 'xuxueli', 'xxl-job-core', '2.4.2', 'xxl-job-core-2.4.2.jar');
for (const j of [repoJar, xxlJar]) {
    fs.mkdirSync(path.dirname(j), { recursive: true });
    fs.writeFileSync(j, 'fake');
}
const MAVEN_OUTPUT = [repoJar, xxlJar].join(sep);

// ---- 假 mvn ----
const fakeJs = path.join(tmp, 'fake-mvn.mjs');
fs.writeFileSync(fakeJs, `
import fs from 'node:fs';
const out = process.argv.find((a) => a.startsWith('-Dmdep.outputFile='));
if (!out) process.exit(1);
fs.writeFileSync(out.slice('-Dmdep.outputFile='.length), ${JSON.stringify(MAVEN_OUTPUT)});
`, 'utf8');
const fakeMvn = path.join(tmp, isWin ? 'mvn.cmd' : 'mvn');
fs.writeFileSync(fakeMvn, isWin
    ? `@echo off\r\n"${process.execPath}" "${fakeJs}" %*\r\n`
    : `#!/bin/sh\n"${process.execPath}" "${fakeJs}" "$@"\n`, 'utf8');
if (!isWin) fs.chmodSync(fakeMvn, 0o755);

console.log('模块推断:');
await ok('inferMavenModule 取最外层 reactor 根，selector 是相对根的路径', () => {
    const module = inferMavenModule(`${path.join(fund, 'target', 'classes')}${sep}${xxlJar}`);
    assert.ok(module, '应识别出模块');
    assert.equal(module.artifactId, 'invest-modules-fund');
    assert.equal(path.resolve(module.rootDir), path.resolve(proj), 'rootDir 应是最外层聚合 pom 所在目录');
    assert.equal(module.selector, 'invest-modules/invest-modules-fund', 'selector 不能是裸 artifactId');
});

console.log('\nclasspath 解析:');
await ok('用 Maven 解析出完整依赖，含之前缺失的 xxl-job-core', async () => {
    const module = inferMavenModule(`${path.join(fund, 'target', 'classes')}${sep}${xxlJar}`);
    const resolved = await resolveMavenClasspath({
        mvn: fakeMvn,
        rootDir: module.rootDir,
        selector: module.selector,
        moduleDir: fund,
        timeoutMs: 30_000,
    });
    assert.equal(resolved.ok, true, resolved.message);
    const entries = resolved.entries.map((e) => e.replace(/\\/g, '/'));
    assert.ok(entries.some((e) => e.includes('xxl-job-core')), `classpath 应含 xxl-job-core：${entries.join(' | ')}`);
});

await ok('工作区兄弟模块的 target/classes 被前置（覆盖仓库旧 jar）', async () => {
    const module = inferMavenModule(`${path.join(fund, 'target', 'classes')}${sep}${xxlJar}`);
    const resolved = await resolveMavenClasspath({
        mvn: fakeMvn,
        rootDir: module.rootDir,
        selector: module.selector,
        moduleDir: fund,
    });
    assert.equal(resolved.ok, true, resolved.message);
    const entries = resolved.entries.map((e) => e.replace(/\\/g, '/'));
    const fundIdx = entries.findIndex((e) => e.includes('invest-modules-fund/target/classes'));
    const apiIdx = entries.findIndex((e) => e.includes('invest-api-system/target/classes'));
    const repoIdx = entries.findIndex((e) => e.includes('invest-api-system-3.6.5.jar'));

    assert.ok(fundIdx >= 0, '当前模块 target/classes 应在');
    assert.ok(apiIdx >= 0, '兄弟模块 target/classes 应在');
    assert.ok(fundIdx < 2, '当前模块应排最前');
    assert.ok(repoIdx === -1 || apiIdx < repoIdx, '旧 jar 必须排在兄弟模块 target/classes 之后');
});

await ok('target/classes 是目录也能识别（曾用 isFile 判成不存在）', async () => {
    const module = inferMavenModule(`${path.join(fund, 'target', 'classes')}${sep}${xxlJar}`);
    const resolved = await resolveMavenClasspath({
        mvn: fakeMvn,
        rootDir: module.rootDir,
        selector: module.selector,
        moduleDir: fund,
    });
    assert.equal(resolved.extra.length, 2, `应识别出 2 个工作区模块的 target/classes，实际 ${resolved.extra.length}`);
});

await ok('无关模块的 target/classes 不能被前置（否则同名 Bean 冲突）', async () => {
    const module = inferMavenModule(`${path.join(fund, 'target', 'classes')}${sep}${xxlJar}`);
    const resolved = await resolveMavenClasspath({
        mvn: fakeMvn,
        rootDir: module.rootDir,
        selector: module.selector,
        moduleDir: fund,
    });
    assert.equal(resolved.ok, true, resolved.message);
    const entries = resolved.entries.map((e) => e.replace(/\\/g, '/'));
    /**
     * creditor 是 reactor 里的兄弟模块，但 fund 并不依赖它。
     * 无差别前置会让 fund 看到 creditor 里同名 Mapper，
     * 导致 ConflictingBeanDefinitionException（用户实测踩过）。
     */
    assert.equal(
        entries.some((e) => e.includes('invest-modules-creditor')),
        false,
        `creditor 不该出现在 classpath 里：${entries.join(' | ')}`,
    );
    // 但真依赖必须在
    assert.ok(entries.some((e) => e.includes('invest-api-system/target/classes')), '真依赖 api 应被前置');
    // extra 只含 fund 自己 + api
    assert.equal(resolved.extra.length, 2, `extra 应只有 2 项（自己+api），实际 ${resolved.extra.length}`);
});

await ok('artifactId 前缀相近的模块不会误匹配（invest-api ≠ invest-api-system）', async () => {
    /**
     * 聚合模块 invest-api 的 artifactId 是 invest-api，
     * 而依赖 jar 叫 invest-api-system-3.6.5.jar。
     * 若只按「artifactId-」前缀匹配，invest-api 会误判成依赖，
     * 把它的 target/classes 也加进来。这里验证不会发生。
     */
    const module = inferMavenModule(`${path.join(fund, 'target', 'classes')}${sep}${xxlJar}`);
    const resolved = await resolveMavenClasspath({
        mvn: fakeMvn,
        rootDir: module.rootDir,
        selector: module.selector,
        moduleDir: fund,
    });
    const entries = resolved.entries.map((e) => e.replace(/\\/g, '/'));
    // 聚合模块 invest-api 自己没有 target/classes（只有子模块有），
    // 这里断言 extra 里没有聚合模块的路径
    const apiAggPath = path.join(apiAgg, 'target', 'classes').replace(/\\/g, '/');
    assert.equal(entries.includes(apiAggPath), false, '聚合模块 invest-api 不该被前置');
});

console.log('\n失败路径:');
await ok('找不到 mvn 时返回明确错误，不崩', async () => {
    const r = await resolveMavenClasspath({ mvn: '', rootDir: proj, selector: '.' });
    assert.equal(r.ok, false);
    assert.match(r.message, /找不到 mvn/);
});

await ok('mvn 执行失败时带出它的错误输出', async () => {
    const failMvn = path.join(tmp, isWin ? 'fail.cmd' : 'fail-mvn');
    fs.writeFileSync(failMvn, isWin
        ? '@echo off\r\necho build failed 1>&2\r\nexit /b 1\r\n'
        : '#!/bin/sh\necho build failed >&2\nexit 1\n', 'utf8');
    if (!isWin) fs.chmodSync(failMvn, 0o755);
    const r = await resolveMavenClasspath({ mvn: failMvn, rootDir: proj, selector: '.', timeoutMs: 15_000 });
    assert.equal(r.ok, false);
    assert.match(String(r.message), /build failed/);
});

await ok('没有 rootDir 时明确拒绝', async () => {
    const r = await resolveMavenClasspath({ mvn: fakeMvn, rootDir: '' });
    assert.equal(r.ok, false);
    assert.match(r.message, /reactor 根/);
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${process.exitCode ? 'FAILED' : 'PASSED'}: ${passed} checks`);
