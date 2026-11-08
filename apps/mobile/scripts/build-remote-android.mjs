import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { spawnSync, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const mobile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const project = path.join(mobile, "remote-android");
const windows = process.platform === "win32";
const jdkTool = name => process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, "bin", windows ? `${name}.exe` : name) : name;
const java = jdkTool("java");
const javac = jdkTool("javac");
function run(command, args, extra = {}) {
  const result = spawnSync(command, args, { cwd: project, stdio: "inherit", windowsHide: true, ...extra });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${path.basename(command)} failed with exit code ${result.status}.`);
}

const classes = path.join(project, "build", "address-checks");
fs.mkdirSync(classes, { recursive: true });
run(javac, ["-encoding", "UTF-8", "--release", "11", "-d", classes,
  path.join(project, "src/main/java/com/mymate/remote/ConnectionAddress.java"),
  path.join(project, "test/com/mymate/remote/ConnectionAddressTest.java")]);
run(java, ["-ea", "-cp", classes, "com.mymate.remote.ConnectionAddressTest"]);
if (process.argv.includes("--check")) process.exit(0);

const properties = path.join(mobile, "android", "local.properties");
const legacySdk = fs.existsSync(properties) ? /^sdk\.dir=(.+)$/m.exec(fs.readFileSync(properties, "utf8"))?.[1]?.trim().replace(/\\:/g, ":").replace(/\\\\/g, "\\") : "";
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || legacySdk || (windows ? path.join(os.homedir(), "AppData/Local/Android/Sdk") : "");
if (!sdk || !fs.existsSync(path.join(sdk, "platforms", "android-35", "android.jar"))) throw new Error("Android SDK Platform 35 is required. Set ANDROID_HOME to the installed SDK.");

const buildTools = path.join(sdk, "build-tools/35.0.0");
const sdkTool = name => path.join(buildTools, windows ? `${name}.exe` : name);
const signer = path.join(buildTools, "lib/apksigner.jar");
const namespace = "com.mymate.remote";
const applicationId = `${namespace}.debug`;
const version = "0.1.0-preview.2-debug";
const minApi = 26;
const targetApi = 35;

// This dependency-free app can be packaged with the installed SDK when Google Maven is unavailable.
function buildWithSdk() {
  const androidJar = path.join(sdk, `platforms/android-${targetApi}/android.jar`);
  const work = fs.mkdtempSync(path.join(project, "build", "sdk-apk-"));
  const file = name => path.join(work, name);
  const main = path.join(project, "src/main");
  const javaSources = path.join(main, "java/com/mymate/remote");
  const manifest = fs.readFileSync(path.join(main, "AndroidManifest.xml"), "utf8")
    .replace("<manifest ", `<manifest package="${namespace}" `)
    .replaceAll('android:name=".', `android:name="${namespace}.`);
  fs.writeFileSync(file("AndroidManifest.xml"), manifest);
  fs.writeFileSync(file("BuildConfig.java"), `package ${namespace};\npublic final class BuildConfig {\n    public static final boolean DEBUG = true;\n    public static final String VERSION_NAME = "${version}";\n}\n`);
  fs.mkdirSync(file("classes"));
  fs.mkdirSync(file("generated"));
  fs.mkdirSync(file("dex"));
  fs.mkdirSync(file("assets"));
  const studio = path.resolve(mobile, "../studio/mobile");
  const assets = Object.fromEntries(["index.html", "mobile.js", "mobile.css", "link-mobile.js", "link-transport.js", "icon.svg"]
    .map(name => [name, path.join(studio, name)]));
  assets["phone-link-wire.js"] = path.resolve(mobile, "../desktop/electron/phone-link-wire.js");
  assets["jsqr.js"] = path.join(project, "node_modules/jsqr/dist/jsQR.js");
  assets["jsqr-LICENSE.txt"] = path.join(project, "node_modules/jsqr/LICENSE");
  if (!fs.existsSync(assets["jsqr.js"])) throw new Error("Install Android assets: npm ci --prefix apps/mobile/remote-android");
  for (const [name, source] of Object.entries(assets)) fs.copyFileSync(source, file(`assets/${name}`));

  run(sdkTool("aapt2"), ["compile", "--dir", path.join(main, "res"), "-o", file("main.zip")]);
  run(sdkTool("aapt2"), ["compile", "--dir", path.join(project, "src/debug/res"), "-o", file("debug.zip")]);
  run(sdkTool("aapt2"), ["link", "-I", androidJar, "--manifest", file("AndroidManifest.xml"),
    "--rename-manifest-package", applicationId, "--debug-mode", "--min-sdk-version", String(minApi),
    "--target-sdk-version", String(targetApi), "--version-code", "2", "--version-name", version,
    "--java", file("generated"), "-o", file("unsigned.apk"), "-A", file("assets"), "-R", file("main.zip"), "-R", file("debug.zip"), "--auto-add-overlay"]);
  const bootClasspath = [path.join(buildTools, "core-lambda-stubs.jar"), androidJar].join(path.delimiter);
  run(javac, ["-encoding", "UTF-8", "-source", "8", "-target", "8", "-bootclasspath", bootClasspath, "-d", file("classes"),
    file("BuildConfig.java"), file("generated/com/mymate/remote/R.java"),
    ...fs.readdirSync(javaSources).filter(name => name.endsWith(".java")).map(name => path.join(javaSources, name))]);
  run(jdkTool("jar"), ["cf", file("classes.jar"), "-C", file("classes"), "."]);
  run(java, ["-cp", path.join(buildTools, "lib/d8.jar"), "com.android.tools.r8.D8", "--lib", androidJar,
    "--min-api", String(minApi), "--output", file("dex"), file("classes.jar")]);
  run(jdkTool("jar"), ["uf", file("unsigned.apk"), "-C", file("dex"), "classes.dex"]);
  run(sdkTool("zipalign"), ["-f", "4", file("unsigned.apk"), file("aligned.apk")]);

  const keystore = path.join(os.homedir(), ".android", "debug.keystore");
  if (!fs.existsSync(keystore)) {
    fs.mkdirSync(path.dirname(keystore), { recursive: true });
    run(jdkTool("keytool"), ["-genkeypair", "-keystore", keystore, "-storepass", "android", "-keypass", "android",
      "-alias", "androiddebugkey", "-dname", "CN=Android Debug,O=Android,C=US", "-keyalg", "RSA", "-keysize", "2048", "-validity", "10000"]);
  }
  run(java, ["-jar", signer, "sign", "--ks", keystore, "--ks-key-alias", "androiddebugkey",
    "--ks-pass", "pass:android", "--key-pass", "pass:android", "--out", file("signed.apk"), file("aligned.apk")]);
  return file("signed.apk");
}

function buildWithGradle() {
  const wrapper = path.join(mobile, "android", "gradle/wrapper/gradle-wrapper.jar");
  const gradleArgs = ["-cp", wrapper, "org.gradle.wrapper.GradleWrapperMain", "--project-dir", project, "--no-daemon", "assembleDebug", "lintDebug"];
  if (process.argv.includes("--offline")) gradleArgs.push("--offline");
  run(java, gradleArgs, { env: { ...process.env, ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk } });
  return path.join(project, "build/outputs/apk/debug/MyMateRemote-debug.apk");
}

const sdkOnly = process.argv.includes("--sdk-only");
const built = sdkOnly ? buildWithSdk() : buildWithGradle();
const verify = execFileSync(java, ["-jar", signer, "verify", "--verbose", "--print-certs", built], { encoding: "utf8", windowsHide: true });
const badging = execFileSync(sdkTool("aapt2"), ["dump", "badging", built], { encoding: "utf8", windowsHide: true });
if (!verify.startsWith("Verifies")) throw new Error("APK signature verification failed.");
if (!badging.startsWith(`package: name='${applicationId}' `) || !badging.includes(`launchable-activity: name='${namespace}.PhoneLinkActivity'`)
    || !badging.includes(`versionName='${version}'`) || !new RegExp(`^(?:minSdkVersion|sdkVersion):'${minApi}'`, "m").test(badging)
    || !badging.includes(`targetSdkVersion:'${targetApi}'`)) throw new Error("Unexpected Android package metadata.");
const permissions = [...badging.matchAll(/^uses-permission: name='([^']+)'/gm)].map(match => match[1]);
if (permissions.length !== 3 || !permissions.includes("android.permission.INTERNET")
    || !permissions.includes("android.permission.ACCESS_NETWORK_STATE") || !permissions.includes("android.permission.CAMERA")) throw new Error("Unexpected APK permissions.");
const output = path.resolve(mobile, "../../output/android-remote");
fs.mkdirSync(output, { recursive: true });
const apk = path.join(output, `my-mate-remote-${version}.apk`);
fs.copyFileSync(built, apk);
const sha256 = createHash("sha256").update(fs.readFileSync(apk)).digest("hex");
fs.writeFileSync(path.join(output, "apk-verification.json"), JSON.stringify({
  apk: path.basename(apk), application_id: applicationId, version, min_android_api: minApi, target_android_api: targetApi,
  bytes: fs.statSync(apk).size, sha256, permissions, signing: "Android debug test certificate", signature_verified: true,
  build_method: sdkOnly ? "Android SDK tools" : "Gradle", gradle_lint_run: !sdkOnly,
}, null, 2) + "\n");
fs.writeFileSync(path.join(output, path.basename(apk) + ".sha256"), `${sha256}  ${path.basename(apk)}\n`);
console.log(`APK ready: ${apk}\nSHA-256: ${sha256}`);
